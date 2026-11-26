// Electron preload script: exposes `window.comm` to the renderer.
//
// NOTE: sandboxed preloads (Electron's default) cannot require() npm packages.
// Either bundle this file (webpack/vite/esbuild - electron-forge and
// electron-vite do this for you), set `sandbox: false` on the window, or use
// the dependency-free version shown in docs/electron.md.
const { contextBridge, ipcRenderer } = require('electron');
const { exposeCommBridge } = require('communication-driver/electron/preload');

exposeCommBridge({ contextBridge, ipcRenderer });
