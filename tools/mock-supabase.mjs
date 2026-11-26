// A tiny in-memory stand-in for the parts of Supabase the driver talks to
// (PostgREST, Storage, Auth). Used by the JS and C++ tests, and handy for
// trying the examples without a real project:
//
//   node tools/mock-supabase.mjs 54321
//
// Sign-in for the mock: test@example.com / password123 (user id "user-123").

import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const MOCK_ANON_KEY = 'mock-anon-key';
export const MOCK_USER = { id: 'user-123', email: 'test@example.com', password: 'password123' };

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function makeToken(sub, expiresIn) {
  const exp = Math.floor(Date.now() / 1000) + expiresIn;
  return `${b64url({ alg: 'none' })}.${b64url({ sub, exp, role: 'authenticated' })}.mock`;
}

function userFromBearer(req) {
  const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof claims.sub === 'string' && claims.exp > Date.now() / 1000 ? claims.sub : null;
  } catch {
    return null;
  }
}

function freshState() {
  return {
    expiresIn: 3600,
    refreshCount: 0,
    requests: [],
    heartbeats: {},
    heartbeatLog: [],
    tables: {
      products: [
        { id: 1, name: 'Keyboard', category: 'hardware', price: 50 },
        { id: 2, name: 'Mouse', category: 'hardware', price: 20 },
        { id: 3, name: 'Editor Pro', category: 'software', price: 99 },
        { id: 4, name: 'Cable & Adapter, 2m', category: 'hardware', price: 5 },
      ],
      commands: [{ id: 1, device_id: 'device-1', action: 'start' }],
      documents: [{ slug: 'welcome', content: { title: 'Hello', body: 'Welcome aboard' } }],
    },
    storage: {
      'config/app/config.json': { theme: 'dark', version: 3 },
      'user-data/user-123/settings.json': { volume: 0.8, language: 'en' },
      'user-data/user-123/saves/slot1.json': { level: 4 },
      'user-data/user-123/saves/slot2.json': { level: 9 },
      'user-data/other-user/settings.json': { volume: 0.1 },
    },
    publicBuckets: ['config'],
  };
}

function applyFilter(rows, column, expression) {
  const dot = expression.indexOf('.');
  const op = expression.slice(0, dot);
  const value = expression.slice(dot + 1);
  const num = Number(value);
  switch (op) {
    case 'eq': return rows.filter((r) => String(r[column]) === value);
    case 'neq': return rows.filter((r) => String(r[column]) !== value);
    case 'gt': return rows.filter((r) => r[column] > num);
    case 'gte': return rows.filter((r) => r[column] >= num);
    case 'lt': return rows.filter((r) => r[column] < num);
    case 'lte': return rows.filter((r) => r[column] <= num);
    case 'in': {
      const set = value.replace(/^\(|\)$/g, '').split(',');
      return rows.filter((r) => set.includes(String(r[column])));
    }
    default: return rows;
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Starts the mock. Resolves with `{ url, anonKey, state, reset(), close() }`. */
export function startMockSupabase(port = 0) {
  let state = freshState();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    const body = req.method === 'POST' ? await readBody(req) : null;
    const send = (status, data) => {
      const text = data === undefined ? '' : JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(text);
    };

    // ---- test controls (not part of Supabase) ----
    if (path === '/__test/state') return send(200, state);
    if (path === '/__test/reset') { state = freshState(); return send(200, { ok: true }); }
    if (path === '/__test/commands') { state.tables.commands.push(body); return send(200, { ok: true }); }
    if (path === '/__test/expires-in') { state.expiresIn = body.value; return send(200, { ok: true }); }

    state.requests.push({ method: req.method, url: req.url, at: Date.now() });

    if (req.headers.apikey !== MOCK_ANON_KEY) {
      return send(401, { message: 'No API key found in request' });
    }
    const userId = userFromBearer(req);

    // ---- auth ----
    if (path === '/auth/v1/token' && req.method === 'POST') {
      const grant = url.searchParams.get('grant_type');
      const ok =
        (grant === 'password' && body?.email === MOCK_USER.email && body?.password === MOCK_USER.password) ||
        (grant === 'refresh_token' && body?.refresh_token === 'mock-refresh-token');
      if (!ok) return send(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
      if (grant === 'refresh_token') state.refreshCount++;
      return send(200, {
        access_token: makeToken(MOCK_USER.id, state.expiresIn),
        refresh_token: 'mock-refresh-token',
        expires_in: state.expiresIn,
        token_type: 'bearer',
        user: { id: MOCK_USER.id, email: MOCK_USER.email },
      });
    }
    if (path === '/auth/v1/logout') return send(204);

    // ---- rpc ----
    if (path === '/rest/v1/rpc/add_numbers' && req.method === 'POST') {
      return send(200, { sum: Number(body?.a) + Number(body?.b), tags: body?.tags ?? null });
    }

    // ---- tables ----
    if (path.startsWith('/rest/v1/')) {
      const table = path.slice('/rest/v1/'.length);
      if (table === 'client_heartbeats' && req.method === 'POST') {
        if (!body?.client_id) return send(400, { message: 'client_id is required' });
        const row = { ...body, last_seen: new Date().toISOString() };
        state.heartbeats[body.client_id] = row;
        state.heartbeatLog.push(row);
        return send(201);
      }
      if (table === 'slow') {
        // Responds after 2 s (or ?ms=eq.N): lets tests check timeouts and that stop() aborts a request in flight.
        const delay = Number((url.searchParams.get('ms') ?? '').replace('eq.', '')) || 2000;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return res.destroyed ? undefined : send(200, []);
      }
      let rows = state.tables[table];
      if (!rows || req.method !== 'GET') {
        return send(404, { code: '42P01', message: `relation "public.${table}" does not exist` });
      }
      for (const [key, value] of url.searchParams) {
        if (!['select', 'order', 'limit', 'offset'].includes(key)) rows = applyFilter(rows, key, value);
      }
      const order = url.searchParams.get('order');
      if (order) {
        const [column, direction] = order.split('.');
        rows = [...rows].sort((a, b) => (a[column] > b[column] ? 1 : a[column] < b[column] ? -1 : 0));
        if (direction === 'desc') rows.reverse();
      }
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : rows.length;
      rows = rows.slice(offset, offset + limit);
      const select = url.searchParams.get('select');
      if (select && select !== '*') {
        const columns = select.split(',');
        rows = rows.map((r) => Object.fromEntries(columns.map((c) => [c, r[c]])));
      }
      return send(200, rows);
    }

    // ---- storage ----
    const notFound = () => send(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    if (path.startsWith('/storage/v1/object/list/') && req.method === 'POST') {
      const bucket = path.slice('/storage/v1/object/list/'.length);
      const prefix = `${bucket}/${body?.prefix ? body.prefix + '/' : ''}`;
      if (!state.publicBuckets.includes(bucket) && !prefix.startsWith(`${bucket}/${userId}/`)) return send(200, []);
      const names = Object.keys(state.storage)
        .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map((key) => ({ name: key.slice(prefix.length), id: key, updated_at: null, created_at: null, metadata: {} }));
      return send(200, names);
    }
    if (path.startsWith('/storage/v1/object/public/') && req.method === 'GET') {
      const key = path.slice('/storage/v1/object/public/'.length);
      const bucket = key.split('/')[0];
      if (!state.publicBuckets.includes(bucket) || !(key in state.storage)) return notFound();
      return send(200, state.storage[key]);
    }
    if (path.startsWith('/storage/v1/object/') && req.method === 'GET') {
      const key = path.slice('/storage/v1/object/'.length);
      const [bucket, owner] = key.split('/');
      const allowed = state.publicBuckets.includes(bucket) || (userId !== null && owner === userId);
      if (!allowed || !(key in state.storage)) return notFound();
      return send(200, state.storage[key]);
    }

    send(404, { message: 'Not found' });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        anonKey: MOCK_ANON_KEY,
        get state() { return state; },
        reset() { state = freshState(); },
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await startMockSupabase(Number(process.argv[2] ?? 54321));
  console.log(`Mock Supabase listening on ${mock.url}`);
  console.log(`  anon key: ${MOCK_ANON_KEY}`);
  console.log(`  sign in : ${MOCK_USER.email} / ${MOCK_USER.password}`);
}
