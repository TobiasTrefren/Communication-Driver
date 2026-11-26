import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';

import { CommError, createClient, resolveRoute } from '../dist/index.js';
import { MOCK_USER, startMockSupabase } from '../../tools/mock-supabase.mjs';

const routes = JSON.parse(readFileSync(new URL('../../routes.example.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mock;
let comm;

before(async () => {
  mock = await startMockSupabase();
});
after(() => mock.close());
beforeEach(() => {
  mock.reset();
  comm = createClient({ url: mock.url, anonKey: mock.anonKey, routes });
});

const codeIs = (code) => (err) => err instanceof CommError && err.code === code;

test('table route returns rows, with optional filter dropped when the param is missing', async () => {
  const all = await comm.get('products');
  assert.equal(all.length, 4);
  assert.deepEqual(Object.keys(all[0]), ['id', 'name', 'category', 'price']);
  assert.deepEqual(all.map((p) => p.name), ['Cable & Adapter, 2m', 'Editor Pro', 'Keyboard', 'Mouse']);

  const software = await comm.get('products', { category: 'software' });
  assert.deepEqual(software.map((p) => p.name), ['Editor Pro']);
});

test('single returns one row or null; pick returns one column', async () => {
  assert.equal((await comm.get('product', { id: 2 })).name, 'Mouse');
  assert.equal(await comm.get('product', { id: 999 }), null);
  assert.deepEqual(await comm.get('document', { slug: 'welcome' }), { title: 'Hello', body: 'Welcome aboard' });
});

test('filter values with special characters survive URL encoding', async () => {
  comm.addRoute('byName', { type: 'table', table: 'products', filters: { name: 'eq.{name}' } });
  const rows = await comm.get('byName', { name: 'Cable & Adapter, 2m' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 4);
});

test('multiple filters on one column', async () => {
  comm.addRoute('priced', { type: 'table', table: 'products', filters: { price: ['gte.{min}', 'lte.{max}'] } });
  const rows = await comm.get('priced', { min: 20, max: 60 });
  assert.deepEqual(rows.map((r) => r.id).sort(), [1, 2]);
});

test('public json file from storage', async () => {
  assert.deepEqual(await comm.get('appConfig'), { theme: 'dark', version: 3 });
});

test('user json requires sign-in, then fills {userId} automatically', async () => {
  await assert.rejects(comm.get('userSettings'), codeIs('NOT_AUTHENTICATED'));

  const session = await comm.signIn(MOCK_USER.email, MOCK_USER.password);
  assert.equal(session.userId, MOCK_USER.id);
  assert.equal(comm.getUserId(), MOCK_USER.id);
  assert.deepEqual(await comm.get('userSettings'), { volume: 0.8, language: 'en' });
  assert.deepEqual(await comm.get('userSave', { slot: 'slot2' }), { level: 9 });

  // Another user's file is refused by the server and surfaces as NOT_FOUND.
  await assert.rejects(comm.get('userSettings', { userId: 'other-user' }), codeIs('NOT_FOUND'));
});

test('list returns the files in a user folder', async () => {
  await comm.signIn(MOCK_USER.email, MOCK_USER.password);
  const files = await comm.list('userSaves');
  assert.deepEqual(files.map((f) => f.name), ['slot1.json', 'slot2.json']);
});

test('rpc keeps param types and drops optional args', async () => {
  assert.deepEqual(await comm.get('addNumbers', { a: 2, b: 3 }), { sum: 5, tags: null });
  assert.deepEqual(await comm.get('addNumbers', { a: 2, b: 3, tags: ['x'] }), { sum: 5, tags: ['x'] });
});

test('helpful errors', async () => {
  await assert.rejects(comm.get('nope'), codeIs('ROUTE_NOT_FOUND'));
  await assert.rejects(comm.get('product'), codeIs('MISSING_PARAM'));
  await assert.rejects(comm.signIn(MOCK_USER.email, 'wrong'), codeIs('AUTH_FAILED'));
  assert.throws(() => comm.addRoute('bad', { type: 'table' }), codeIs('INVALID_ROUTE'));
  assert.throws(() => comm.addRoute('bad', { type: 'wat', table: 'x' }), codeIs('INVALID_ROUTE'));

  comm.addRoute('missingTable', { type: 'table', table: 'does_not_exist' });
  await assert.rejects(comm.get('missingTable'), (err) => err.code === 'NOT_FOUND' && err.status === 404);

  const dead = createClient({ url: 'http://127.0.0.1:1', anonKey: 'x', routes });
  await assert.rejects(dead.get('products'), codeIs('NETWORK_ERROR'));

  const wrongKey = createClient({ url: mock.url, anonKey: 'wrong', routes });
  await assert.rejects(wrongKey.get('products'), (err) => err.code === 'HTTP_ERROR' && err.status === 401);
});

test('path traversal through params is rejected before any request', async () => {
  await comm.signIn(MOCK_USER.email, MOCK_USER.password);
  const before = mock.state.requests.length;
  await assert.rejects(comm.get('userSave', { slot: '../../other-user/settings' }), codeIs('INVALID_PARAM'));
  assert.equal(mock.state.requests.length, before);
});

test('abort signal and timeout', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(comm.get('products', {}, { signal: controller.signal }), codeIs('ABORTED'));

  const slow = createClient({
    url: mock.url,
    anonKey: mock.anonKey,
    routes,
    timeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  await assert.rejects(slow.get('products'), codeIs('TIMEOUT'));
});

test('expired session is refreshed automatically and listeners are told', async () => {
  await fetch(`${mock.url}/__test/expires-in`, { method: 'POST', body: JSON.stringify({ value: 30 }) });
  const seen = [];
  comm.onSessionChange((s) => seen.push(s));
  await comm.signIn(MOCK_USER.email, MOCK_USER.password); // expires in 30s => inside the 60s refresh window
  await fetch(`${mock.url}/__test/expires-in`, { method: 'POST', body: JSON.stringify({ value: 3600 }) });

  await Promise.all([comm.get('userSettings'), comm.get('userSettings')]);
  assert.equal(mock.state.refreshCount, 1, 'concurrent requests share one refresh');
  assert.equal(seen.length, 2);

  await comm.signOut();
  assert.equal(comm.getSession(), null);
  assert.equal(seen.at(-1), null);
});

test('saved session can be restored; getAccessToken integrates an external auth client', async () => {
  const session = await comm.signIn(MOCK_USER.email, MOCK_USER.password);

  const restored = createClient({ url: mock.url, anonKey: mock.anonKey, routes, session: { accessToken: session.accessToken } });
  assert.equal(restored.getUserId(), MOCK_USER.id, 'user id is read from the token');
  assert.deepEqual(await restored.get('userSettings'), { volume: 0.8, language: 'en' });

  const external = createClient({ url: mock.url, anonKey: mock.anonKey, routes, getAccessToken: async () => session.accessToken });
  assert.deepEqual(await external.get('userSettings'), { volume: 0.8, language: 'en' });
});

test('resolveRoute builds the documented URLs', () => {
  const r = resolveRoute('x', { type: 'table', table: 'items', select: 'id', filters: { a: 'eq.{a}', n: 5 }, limit: 10 }, { a: 'b c' });
  assert.equal(r.path, '/rest/v1/items?select=id&a=eq.b%20c&n=eq.5&limit=10');
  const s = resolveRoute('y', { type: 'userJson', bucket: 'user-data', path: '{userId}/my file.json' }, {}, { userId: 'u1' });
  assert.equal(s.path, '/storage/v1/object/user-data/u1/my%20file.json');
});

test('heartbeat pings, delivers watched data on change, and is silent after stop()', async () => {
  const received = [];
  const errors = [];
  const hb = comm.heartbeat({
    intervalMs: 30,
    presence: { clientId: 'device-1', payload: () => ({ version: '1.0' }) },
    onError: (e) => errors.push(e),
  });
  hb.watch('commands', { deviceId: 'device-1' }, (rows) => received.push(rows));
  hb.start();
  assert.equal(hb.isRunning, true);

  await sleep(120);
  assert.equal(received.length, 1, 'unchanged data is delivered once');
  assert.equal(mock.state.heartbeats['device-1'].status, 'online');
  assert.deepEqual(mock.state.heartbeats['device-1'].payload, { version: '1.0' });

  await fetch(`${mock.url}/__test/commands`, {
    method: 'POST',
    body: JSON.stringify({ id: 2, device_id: 'device-1', action: 'shutdown' }),
  });
  await sleep(120);
  assert.equal(received.length, 2);
  assert.equal(received[1][1].action, 'shutdown');

  await hb.stop();
  assert.equal(hb.isRunning, false);
  assert.equal(mock.state.heartbeats['device-1'].status, 'offline');
  const countAtStop = mock.state.requests.length;
  await sleep(150);
  assert.equal(mock.state.requests.length, countAtStop, 'no requests after stop()');
  assert.deepEqual(errors, []);
});

test('stop() aborts a request in flight instead of waiting for it', async () => {
  const errors = [];
  comm.addRoute('slow', { type: 'table', table: 'slow' });
  const hb = comm.heartbeat({ intervalMs: 50, onError: (e) => errors.push(e) });
  hb.watch('slow', {}, () => {});
  hb.start();
  await sleep(100);
  const begin = Date.now();
  await hb.stop();
  assert.ok(Date.now() - begin < 1000);
  assert.deepEqual(errors, []);
});

test('heartbeat reports errors and keeps going', async () => {
  const errors = [];
  const hb = comm.heartbeat({ intervalMs: 20, onError: (e) => errors.push(e.code) });
  hb.watch('nope', {}, () => {});
  hb.start();
  await sleep(80);
  await hb.stop();
  assert.ok(errors.length >= 2);
  assert.equal(errors[0], 'ROUTE_NOT_FOUND');
});

test('CommonJS build loads', () => {
  const require = createRequire(import.meta.url);
  const cjs = require('../dist/index.cjs');
  assert.equal(typeof cjs.createClient, 'function');
  assert.equal(typeof require('../dist/electron-main.cjs').registerCommIpc, 'function');
  assert.equal(typeof require('../dist/electron-preload.cjs').exposeCommBridge, 'function');
});
