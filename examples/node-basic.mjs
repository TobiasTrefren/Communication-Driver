// Plain Node / JavaScript usage, runnable against the mock server:
//
//   node tools/mock-supabase.mjs 54321      (in one terminal)
//   node examples/node-basic.mjs            (in another)
//
// For a real project set SUPABASE_URL and SUPABASE_ANON_KEY instead.

import { readFileSync } from 'node:fs';

// In your own project: import { createClient } from 'communication-driver';
import { createClient } from '../js/dist/index.js';

const routes = JSON.parse(readFileSync(new URL('../routes.example.json', import.meta.url), 'utf8'));

const comm = createClient({
  url: process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321',
  anonKey: process.env.SUPABASE_ANON_KEY ?? 'mock-anon-key',
  routes,
});

// 1. Data from the website's database
console.log('hardware:', await comm.get('products', { category: 'hardware' }));
console.log('one product:', await comm.get('product', { id: 2 }));

// 2. A JSON file from Storage
console.log('app config:', await comm.get('appConfig'));

// 3. A user's JSON files
await comm.signIn('test@example.com', 'password123');
console.log('my settings:', await comm.get('userSettings'));
console.log('my save files:', (await comm.list('userSaves')).map((f) => f.name));
console.log('slot1:', await comm.get('userSave', { slot: 'slot1' }));

// Heartbeat: receive data while running, then stop.
const heartbeat = comm.heartbeat({
  intervalMs: 1000,
  presence: { clientId: 'node-example' },
  onError: (err) => console.error('heartbeat error', err.code, err.message),
});
heartbeat.watch('commands', { deviceId: 'device-1' }, (commands) => console.log('commands:', commands));
heartbeat.start();

setTimeout(async () => {
  await heartbeat.stop(); // nothing is sent after this resolves
  await comm.signOut();
  console.log('stopped');
}, 3500);
