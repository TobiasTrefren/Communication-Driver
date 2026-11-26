import type { CommClient } from './client';
import type { Heartbeat } from './heartbeat';

/** The parts of Electron's `ipcMain` this module uses. */
export interface IpcMainLike {
  handle(channel: string, listener: (event: any, ...args: any[]) => any): void;
  removeHandler(channel: string): void;
}

export interface WebContentsLike {
  send(channel: string, ...args: any[]): void;
  isDestroyed?(): boolean;
}

export interface RegisterCommIpcOptions {
  /** `ipcMain` from `electron`. */
  ipcMain: IpcMainLike;
  client: CommClient;
  /** Channel prefix. Must match the preload side. Default `comm-driver`. */
  channel?: string;
  /** When set, renderers may only fetch these routes. */
  allowedRoutes?: string[];
  /** Let renderers call signIn / signOut. Default true. */
  allowAuth?: boolean;
  /** `webContents` from `electron`; needed for `push()` / `forward()` without an explicit target. */
  webContents?: { getAllWebContents(): WebContentsLike[] };
}

export interface CommIpcBridge {
  /** Sends data for `route` to renderer listeners (`window.comm.on(route, cb)`). */
  push(route: string, data: unknown, target?: WebContentsLike): void;
  /** Watches a route on a heartbeat and pushes every update to all windows. Returns an unwatch function. */
  forward(heartbeat: Heartbeat, route: string, params?: Record<string, unknown>): () => void;
  /** Removes the IPC handler. */
  dispose(): void;
}

type Reply = { ok: true; data: unknown } | { ok: false; error: Record<string, unknown> };

/** Call once in the main process so renderers can use the client through IPC. */
export function registerCommIpc(options: RegisterCommIpcOptions): CommIpcBridge {
  const { ipcMain, client } = options;
  const channel = options.channel ?? 'comm-driver';
  const allowAuth = options.allowAuth ?? true;
  const allowed = options.allowedRoutes ? new Set(options.allowedRoutes) : null;

  const checkRoute = (route: unknown): string => {
    if (typeof route !== 'string' || (allowed && !allowed.has(route))) {
      throw Object.assign(new Error(`Route "${String(route)}" is not available to renderers`), {
        code: 'ROUTE_NOT_FOUND',
      });
    }
    return route;
  };

  const methods: Record<string, (...args: any[]) => Promise<unknown>> = {
    get: (route, params) => client.get(checkRoute(route), params ?? {}),
    list: (route, params, opts) => client.list(checkRoute(route), params ?? {}, opts ?? {}),
    getUser: async () => ({ userId: client.getUserId() }),
  };
  if (allowAuth) {
    // Tokens stay in the main process; the renderer only learns the user id.
    methods.signIn = async (email, password) => ({ userId: (await client.signIn(email, password)).userId ?? null });
    methods.signOut = () => client.signOut();
  }

  ipcMain.handle(`${channel}:invoke`, async (_event, message: { method?: string; args?: unknown[] }): Promise<Reply> => {
    try {
      const method = typeof message?.method === 'string' ? methods[message.method] : undefined;
      if (!method) throw new Error(`Unknown method "${String(message?.method)}"`);
      const data = await method(...(Array.isArray(message.args) ? message.args : []));
      return { ok: true, data: data ?? null };
    } catch (err) {
      const e = err as { message?: string; code?: string; status?: number; route?: string };
      return {
        ok: false,
        error: { message: e?.message ?? String(err), code: e?.code ?? 'NETWORK_ERROR', status: e?.status, route: e?.route },
      };
    }
  });

  const push = (route: string, data: unknown, target?: WebContentsLike) => {
    const targets = target ? [target] : (options.webContents?.getAllWebContents() ?? []);
    for (const wc of targets) {
      if (!wc.isDestroyed?.()) wc.send(`${channel}:data`, { route, data });
    }
  };

  return {
    push,
    forward: (heartbeat, route, params) => heartbeat.watch(route, params, (data) => push(route, data)),
    dispose: () => ipcMain.removeHandler(`${channel}:invoke`),
  };
}
