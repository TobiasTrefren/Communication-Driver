import type { CommClient } from './client';
import { CommError } from './errors';
import type { Params } from './routes';

export interface PresenceOptions {
  /** Unique id for this running app / device. */
  clientId: string;
  /** Table that receives the pings. Default `client_heartbeats`. */
  table?: string;
  /** Extra data stored with each ping. A function is re-evaluated every tick. */
  payload?: Record<string, unknown> | (() => Record<string, unknown>);
  /** Unique column used to update the existing row. Default `client_id`. */
  onConflict?: string;
}

export interface HeartbeatOptions {
  /** Time between ticks. Default 5000. */
  intervalMs?: number;
  /** When set, every tick upserts an "online" row so the backend knows this client is alive. */
  presence?: PresenceOptions;
  /** Send one final "offline" ping inside `stop()`. Default true. */
  announceStop?: boolean;
  /** Called for every failed ping or fetch. The heartbeat keeps running. */
  onError?: (error: CommError) => void;
}

export interface WatchOptions {
  /** Only call back when the data differs from the previous tick. Default true. */
  onlyOnChange?: boolean;
}

interface Watch {
  route: string;
  params: Params;
  callback: (data: any) => void;
  onlyOnChange: boolean;
  last?: string;
}

/**
 * Periodically pings Supabase and re-fetches watched routes.
 * Nothing is sent before `start()` or after the promise from `stop()` resolves.
 */
export class Heartbeat {
  private readonly watches = new Set<Watch>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private currentTick: Promise<void> | null = null;
  private running = false;

  constructor(
    private readonly client: CommClient,
    private readonly options: HeartbeatOptions = {},
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Re-fetches `route` every tick and hands the data to `callback`. Returns an unwatch function. */
  watch<T = unknown>(
    route: string,
    params: Params | undefined,
    callback: (data: T) => void,
    options: WatchOptions = {},
  ): () => void {
    const watch: Watch = {
      route,
      params: params ?? {},
      callback,
      onlyOnChange: options.onlyOnChange ?? true,
    };
    this.watches.add(watch);
    return () => this.watches.delete(watch);
  }

  /** Starts ticking. The first tick runs immediately. No-op when already running. */
  start(): this {
    if (this.running) return this;
    this.running = true;
    this.controller = new AbortController();
    for (const watch of this.watches) watch.last = undefined; // a fresh run delivers current data again
    void this.loop();
    return this;
  }

  /**
   * Stops ticking, aborts any request in flight, and (when presence is on)
   * sends a final "offline" ping. After the returned promise resolves the
   * heartbeat sends nothing more.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    await this.currentTick;
    if (this.options.presence && (this.options.announceStop ?? true)) {
      try {
        await this.ping('offline', undefined, 3000);
      } catch (err) {
        this.report(err);
      }
    }
  }

  private async loop(): Promise<void> {
    if (!this.running) return;
    this.currentTick = this.tick();
    await this.currentTick;
    this.currentTick = null;
    if (!this.running) return;
    this.timer = setTimeout(() => void this.loop(), this.options.intervalMs ?? 5000);
  }

  private async tick(): Promise<void> {
    const signal = this.controller!.signal;
    const jobs: Promise<void>[] = [];
    if (this.options.presence) {
      jobs.push(this.ping('online', signal).catch((err) => this.report(err)));
    }
    for (const watch of [...this.watches]) {
      jobs.push(
        this.client
          .get(watch.route, watch.params, { signal })
          .then((data) => {
            if (!this.running || !this.watches.has(watch)) return;
            const serialized = JSON.stringify(data);
            if (watch.onlyOnChange && serialized === watch.last) return;
            watch.last = serialized;
            watch.callback(data);
          })
          .catch((err) => this.report(err)),
      );
    }
    await Promise.all(jobs);
  }

  private ping(status: 'online' | 'offline', signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    const presence = this.options.presence!;
    const payload = typeof presence.payload === 'function' ? presence.payload() : presence.payload;
    return this.client.upsertRow(
      presence.table ?? 'client_heartbeats',
      { client_id: presence.clientId, status, payload: payload ?? {} },
      presence.onConflict ?? 'client_id',
      { signal, timeoutMs },
    );
  }

  private report(err: unknown): void {
    const error =
      err instanceof CommError
        ? err
        : new CommError('NETWORK_ERROR', (err as Error)?.message ?? String(err), { details: err });
    // Requests cancelled by stop() are expected, not failures.
    if (error.code === 'ABORTED' && !this.running) return;
    try {
      this.options.onError?.(error);
    } catch {
      // An error handler must never break the loop.
    }
  }
}
