import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import { createClient } from '../dist/index.js';
import { registerCommIpc } from '../dist/electron-main.js';
import { createRendererApi } from '../dist/electron-preload.js';
import { CommProvider, useRoute } from '../dist/react.js';
import { MOCK_USER, startMockSupabase } from '../../tools/mock-supabase.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const routes = JSON.parse(readFileSync(new URL('../../routes.example.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mock;
before(async () => {
  mock = await startMockSupabase();
});
after(() => mock.close());

/** Wires a fake ipcMain / ipcRenderer pair together the way Electron would. */
function fakeIpc() {
  const handlers = new Map();
  const rendererListeners = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel),
    },
    ipcRenderer: {
      invoke: async (channel, ...args) => clone(await handlers.get(channel)({}, ...clone(args))),
      on: (channel, fn) => rendererListeners.set(channel, fn),
    },
    webContents: {
      getAllWebContents: () => [
        { isDestroyed: () => false, send: (channel, msg) => rendererListeners.get(channel)?.({}, clone(msg)) },
        { isDestroyed: () => true, send: () => assert.fail('destroyed window must be skipped') },
      ],
    },
  };
}

test('electron bridge: renderer calls reach the client and errors keep their code', async () => {
  mock.reset();
  const client = createClient({ url: mock.url, anonKey: mock.anonKey, routes });
  const ipc = fakeIpc();
  const bridge = registerCommIpc({ ...ipc, client, allowedRoutes: ['products', 'userSettings', 'commands'] });
  const comm = createRendererApi(ipc.ipcRenderer);

  assert.equal((await comm.get('products', { category: 'software' })).length, 1);
  assert.deepEqual(await comm.getUser(), { userId: null });
  await assert.rejects(comm.get('userSettings'), (e) => e.code === 'NOT_AUTHENTICATED' && /NOT_AUTHENTICATED/.test(e.message));
  await assert.rejects(comm.get('appConfig'), (e) => e.code === 'ROUTE_NOT_FOUND', 'routes outside the allow-list are hidden');

  const signedIn = await comm.signIn(MOCK_USER.email, MOCK_USER.password);
  assert.deepEqual(signedIn, { userId: MOCK_USER.id }, 'no tokens cross the bridge');
  assert.deepEqual(await comm.get('userSettings'), { volume: 0.8, language: 'en' });

  // Heartbeat data forwarded from main to renderer listeners.
  const pushed = [];
  const off = comm.on('commands', (rows) => pushed.push(rows));
  const hb = client.heartbeat({ intervalMs: 20 });
  bridge.forward(hb, 'commands', { deviceId: 'device-1' });
  hb.start();
  await sleep(80);
  await hb.stop();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0][0].action, 'start');
  off();
  bridge.push('commands', []);
  assert.equal(pushed.length, 1, 'unsubscribed listener is not called');

  await comm.signOut();
  assert.deepEqual(await comm.getUser(), { userId: null });
  bridge.dispose();
});

test('react: useRoute loads data, reacts to param changes and reports errors', async () => {
  mock.reset();
  const client = createClient({ url: mock.url, anonKey: mock.anonKey, routes });
  const renders = [];
  function Products({ category, route = 'products' }) {
    const result = useRoute(route, { category });
    renders.push(result);
    return null;
  }
  const tree = (props) => React.createElement(CommProvider, { client }, React.createElement(Products, props));

  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(tree({ category: 'software' }));
  });
  assert.equal(renders[0].loading, true);
  await act(() => sleep(60));
  assert.equal(renders.at(-1).loading, false);
  assert.deepEqual(renders.at(-1).data.map((p) => p.name), ['Editor Pro']);

  await act(async () => {
    renderer.update(tree({ category: 'hardware' }));
  });
  await act(() => sleep(60));
  assert.equal(renders.at(-1).data.length, 3);

  await act(async () => {
    renderer.update(tree({ category: 'hardware', route: 'nope' }));
  });
  await act(() => sleep(60));
  assert.equal(renders.at(-1).error.code, 'ROUTE_NOT_FOUND');
  assert.equal(renders.at(-1).loading, false);

  await act(async () => renderer.unmount());
});
