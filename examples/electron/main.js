// Electron main process. The client lives here; renderers reach it over IPC.
const path = require('node:path');
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const { createClient } = require('communication-driver');
const { registerCommIpc } = require('communication-driver/electron/main');

const routes = require('../../routes.example.json');

const comm = createClient({
  url: process.env.SUPABASE_URL,
  anonKey: process.env.SUPABASE_ANON_KEY,
  routes,
});

let heartbeat;

app.whenReady().then(() => {
  const bridge = registerCommIpc({
    ipcMain,
    webContents,
    client: comm,
    // Optional: only these routes are reachable from renderer code.
    allowedRoutes: ['products', 'product', 'appConfig', 'userSettings', 'commands'],
  });

  // Push live data to every window: renderers listen with window.comm.on('commands', cb).
  heartbeat = comm.heartbeat({ intervalMs: 5000, presence: { clientId: 'desktop-app' } });
  bridge.forward(heartbeat, 'commands', { deviceId: 'device-1' });
  heartbeat.start();

  const win = new BrowserWindow({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
});

// Stop the heartbeat (and mark the client offline) before the app exits.
let stopped = false;
app.on('before-quit', async (event) => {
  if (stopped || !heartbeat) return;
  event.preventDefault();
  await heartbeat.stop();
  stopped = true;
  app.quit();
});
