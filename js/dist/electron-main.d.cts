import { Heartbeat, CommClient } from './index.cjs';

/** The parts of Electron's `ipcMain` this module uses. */
interface IpcMainLike {
    handle(channel: string, listener: (event: any, ...args: any[]) => any): void;
    removeHandler(channel: string): void;
}
interface WebContentsLike {
    send(channel: string, ...args: any[]): void;
    isDestroyed?(): boolean;
}
interface RegisterCommIpcOptions {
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
    webContents?: {
        getAllWebContents(): WebContentsLike[];
    };
}
interface CommIpcBridge {
    /** Sends data for `route` to renderer listeners (`window.comm.on(route, cb)`). */
    push(route: string, data: unknown, target?: WebContentsLike): void;
    /** Watches a route on a heartbeat and pushes every update to all windows. Returns an unwatch function. */
    forward(heartbeat: Heartbeat, route: string, params?: Record<string, unknown>): () => void;
    /** Removes the IPC handler. */
    dispose(): void;
}
/** Call once in the main process so renderers can use the client through IPC. */
declare function registerCommIpc(options: RegisterCommIpcOptions): CommIpcBridge;

export { type CommIpcBridge, type IpcMainLike, type RegisterCommIpcOptions, type WebContentsLike, registerCommIpc };
