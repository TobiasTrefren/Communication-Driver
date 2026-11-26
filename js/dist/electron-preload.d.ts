/** The parts of Electron's `ipcRenderer` this module uses. */
interface IpcRendererLike {
    invoke(channel: string, ...args: any[]): Promise<any>;
    on(channel: string, listener: (event: any, ...args: any[]) => void): unknown;
}
interface ContextBridgeLike {
    exposeInMainWorld(apiKey: string, api: unknown): void;
}
/** What the renderer sees on `window.comm`. */
interface RendererCommApi {
    get<T = unknown>(route: string, params?: Record<string, unknown>): Promise<T>;
    list(route: string, params?: Record<string, unknown>, options?: {
        limit?: number;
        offset?: number;
    }): Promise<any[]>;
    signIn(email: string, password: string): Promise<{
        userId: string | null;
    }>;
    signOut(): Promise<void>;
    getUser(): Promise<{
        userId: string | null;
    }>;
    /** Listens for data pushed from the main process for `route`. Returns an unsubscribe function. */
    on<T = unknown>(route: string, callback: (data: T) => void): () => void;
}
/** Builds the renderer-side API on top of `ipcRenderer`. */
declare function createRendererApi(ipcRenderer: IpcRendererLike, channel?: string): RendererCommApi;
interface ExposeCommBridgeOptions {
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
declare function exposeCommBridge(options: ExposeCommBridgeOptions): void;

export { type ContextBridgeLike, type ExposeCommBridgeOptions, type IpcRendererLike, type RendererCommApi, createRendererApi, exposeCommBridge };
