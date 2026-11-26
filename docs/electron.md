# Electron

In Electron the client belongs in the **main process**. Renderer windows reach it through a small IPC
bridge exposed as `window.comm`.

```
renderer (window.comm.get) ──IPC──> main process (CommClient) ──HTTPS──> Supabase
renderer (window.comm.on)  <──IPC── main process (Heartbeat pushes updates)
```

Why this shape:

- **Session tokens never enter the renderer.** A renderer only learns the user's id.
- **One session, one heartbeat** for the whole app, however many windows are open.
- **No CORS issues**, since requests leave from Node rather than from a web page.
- You can **limit which routes** renderer code may call.

- [1. Main process](#1-main-process)
- [2. Preload script](#2-preload-script)
- [3. Renderer](#3-renderer)
- [Pushing live data to windows](#pushing-live-data-to-windows)
- [Stopping on quit](#stopping-on-quit)
- [Options](#options)
- [Using it with React](#using-it-with-react)
- [TypeScript: typing `window.comm`](#typescript-typing-windowcomm)

A complete example is in [examples/electron](../examples/electron).

## 1. Main process

```js
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const { createClient } = require('communication-driver');
const { registerCommIpc } = require('communication-driver/electron/main');

const comm = createClient({
  url: process.env.SUPABASE_URL,
  anonKey: process.env.SUPABASE_ANON_KEY,
  routes: require('./routes.json'),
});

app.whenReady().then(() => {
  const bridge = registerCommIpc({ ipcMain, webContents, client: comm });
  // create windows...
});
```

Call `registerCommIpc` **once**, before any window loads. Main-process code can of course also use `comm`
directly (`await comm.get(...)`).

## 2. Preload script

```js
const { contextBridge, ipcRenderer } = require('electron');
const { exposeCommBridge } = require('communication-driver/electron/preload');

exposeCommBridge({ contextBridge, ipcRenderer });
```

```js
new BrowserWindow({
  webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
});
```

### Sandboxed preloads

Electron sandboxes preload scripts by default, and a sandboxed preload **cannot `require()` npm
packages** - the snippet above then fails with *"module not found: communication-driver/electron/preload"*.
Pick one:

1. **Bundle the preload** (recommended). Electron Forge with its Vite/webpack plugins and electron-vite
   already do this; nothing more to do.
2. **Use the dependency-free preload below**, which only needs `electron`. It is equivalent to
   `exposeCommBridge` with default options:

   ```js
   const { contextBridge, ipcRenderer } = require('electron');

   const listeners = new Map();
   ipcRenderer.on('comm-driver:data', (_event, { route, data }) => {
     for (const callback of [...(listeners.get(route) ?? [])]) callback(data);
   });

   async function call(method, ...args) {
     const reply = await ipcRenderer.invoke('comm-driver:invoke', { method, args });
     if (reply.ok) return reply.data;
     throw new Error(`[${reply.error.code}] ${reply.error.message}`);
   }

   contextBridge.exposeInMainWorld('comm', {
     get: (route, params) => call('get', route, params),
     list: (route, params, options) => call('list', route, params, options),
     signIn: (email, password) => call('signIn', email, password),
     signOut: () => call('signOut'),
     getUser: () => call('getUser'),
     on: (route, callback) => {
       if (!listeners.has(route)) listeners.set(route, new Set());
       listeners.get(route).add(callback);
       return () => listeners.get(route).delete(callback);
     },
   });
   ```

3. Set `sandbox: false` in `webPreferences`. This weakens renderer isolation; only do it if you load no
   remote content.

## 3. Renderer

```js
const products = await window.comm.get('products', { category: 'hardware' });

await window.comm.signIn(email, password);       // -> { userId }
const settings = await window.comm.get('userSettings');
const saves    = await window.comm.list('userSaves');
const { userId } = await window.comm.getUser();  // null when signed out
await window.comm.signOut();
```

| `window.comm` method          | Returns                          |
| ----------------------------- | -------------------------------- |
| `get(route, params?)`         | `Promise<data>`                  |
| `list(route, params?, opts?)` | `Promise<file[]>`                |
| `signIn(email, password)`     | `Promise<{ userId }>`            |
| `signOut()`                   | `Promise<void>`                  |
| `getUser()`                   | `Promise<{ userId \| null }>`    |
| `on(route, callback)`         | unsubscribe function             |

**Errors** thrown in the renderer have `code` and start their `message` with the code in brackets, e.g.
`[NOT_AUTHENTICATED] Route "userSettings" reads a user file...`. Electron's context bridge only carries an
error's message across, so if `err.code` is missing in your setup, read the code from the message.
`err instanceof CommError` does not work in the renderer - check `err.code` instead.

## Pushing live data to windows

Run a heartbeat in the main process and forward the routes you care about. Every window receives updates
through `window.comm.on`:

```js
// main
const heartbeat = comm.heartbeat({ intervalMs: 5000, presence: { clientId: 'desktop-app' } });
bridge.forward(heartbeat, 'commands', { deviceId: 'device-1' });
heartbeat.start();
```

```js
// renderer
const unsubscribe = window.comm.on('commands', (commands) => render(commands));
```

`forward` delivers only when the data changed. A window opened later receives nothing until the next
change, so have new windows do one `window.comm.get('commands', ...)` on load as well.

To send something yourself (any data, any name): `bridge.push('status', { busy: true })`, optionally with a
single window's `webContents` as third argument.

`forward` and `push` need `webContents` to have been passed to `registerCommIpc`.

## Stopping on quit

Stop the heartbeat before the app exits so the client is marked offline and no timers keep the process
alive:

```js
let stopped = false;
app.on('before-quit', async (event) => {
  if (stopped) return;
  event.preventDefault();
  await heartbeat.stop();
  stopped = true;
  app.quit();
});
```

## Options

`registerCommIpc({ ... })`:

| Option          | Default        | Meaning                                                                      |
| --------------- | -------------- | ---------------------------------------------------------------------------- |
| `ipcMain`       | required       | From `electron`.                                                             |
| `client`        | required       | The `CommClient`.                                                            |
| `webContents`   | none           | From `electron`. Needed for `forward` / `push`.                              |
| `allowedRoutes` | all routes     | If set, renderers can call **only** these routes; others look like `ROUTE_NOT_FOUND`. |
| `allowAuth`     | `true`         | `false` removes `signIn` / `signOut` from the bridge (main signs in itself). |
| `channel`       | `comm-driver`  | IPC channel prefix. Change it on both sides if you run two bridges.          |

Returns `{ push, forward, dispose }`.

`exposeCommBridge({ contextBridge, ipcRenderer, channel?, apiName? })` - `apiName` (default `comm`) is the
name on `window`.

**Recommendation:** set `allowedRoutes` if any window can ever display remote or user-supplied HTML. It
limits what a compromised page can ask for.

## Using it with React

`window.comm` has the `get` method the hooks need, so pass it straight to the provider:

```jsx
import { CommProvider, useRoute } from 'communication-driver/react';

root.render(
  <CommProvider client={window.comm}>
    <App />
  </CommProvider>,
);
```

See the [React guide](react.md).

## TypeScript: typing `window.comm`

```ts
// renderer.d.ts
import type { RendererCommApi } from 'communication-driver/electron/preload';

declare global {
  interface Window {
    comm: RendererCommApi;
  }
}
```
