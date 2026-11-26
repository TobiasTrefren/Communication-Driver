/** The parts of Electron's `ipcRenderer` this module uses. */
export interface IpcRendererLike {
  invoke(channel: string, ...args: any[]): Promise<any>;
  on(channel: string, listener: (event: any, ...args: any[]) => void): unknown;
}

export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}

/** What the renderer sees on `window.comm`. */
export interface RendererCommApi {
  get<T = unknown>(route: string, params?: Record<string, unknown>): Promise<T>;
  list(route: string, params?: Record<string, unknown>, options?: { limit?: number; offset?: number }): Promise<any[]>;
  signIn(email: string, password: string): Promise<{ userId: string | null }>;
  signOut(): Promise<void>;
  getUser(): Promise<{ userId: string | null }>;
  /** Listens for data pushed from the main process for `route`. Returns an unsubscribe function. */
  on<T = unknown>(route: string, callback: (data: T) => void): () => void;
}

/** Builds the renderer-side API on top of `ipcRenderer`. */
export function createRendererApi(ipcRenderer: IpcRendererLike, channel = 'comm-driver'): RendererCommApi {
  const listeners = new Map<string, Set<(data: any) => void>>();

  ipcRenderer.on(`${channel}:data`, (_event, message: { route: string; data: unknown }) => {
    for (const callback of [...(listeners.get(message?.route) ?? [])]) callback(message.data);
  });

  const call = async (method: string, ...args: unknown[]) => {
    const reply = await ipcRenderer.invoke(`${channel}:invoke`, { method, args });
    if (reply?.ok) return reply.data;
    const info = reply?.error ?? {};
    // contextBridge only carries an error's message, so the code is also put in the text.
    const error = new Error(`[${info.code ?? 'NETWORK_ERROR'}] ${info.message ?? 'Request failed'}`);
    throw Object.assign(error, { name: 'CommError', code: info.code, status: info.status, route: info.route });
  };

  return {
    get: (route, params) => call('get', route, params),
    list: (route, params, options) => call('list', route, params, options),
    signIn: (email, password) => call('signIn', email, password),
    signOut: () => call('signOut'),
    getUser: () => call('getUser'),
    on: (route, callback) => {
      let set = listeners.get(route);
      if (!set) listeners.set(route, (set = new Set()));
      set.add(callback);
      return () => {
        set.delete(callback);
      };
    },
  };
}

export interface ExposeCommBridgeOptions {
  /** `contextBridge` from `electron`. */
  contextBridge: ContextBridgeLike;
  /** `ipcRenderer` from `electron`. */
  ipcRenderer: IpcRendererLike;
  /** Channel prefix. Must match the main side. Default `comm-driver`. */
  channel?: string;
  /** Name on `window`. Default `comm`. */
  apiName?: string;
}

/** Call in the preload script to expose `window.comm` to the renderer. */
export function exposeCommBridge(options: ExposeCommBridgeOptions): void {
  const api = createRendererApi(options.ipcRenderer, options.channel);
  options.contextBridge.exposeInMainWorld(options.apiName ?? 'comm', api);
}
