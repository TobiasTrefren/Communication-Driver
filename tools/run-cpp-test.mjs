// Starts the mock Supabase server, runs a C++ test executable against it,
// and exits with the executable's exit code.
//
//   node tools/run-cpp-test.mjs cpp/build/integration_test.exe

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startMockSupabase } from './mock-supabase.mjs';

const exe = process.argv[2];
if (!exe) {
  console.error('usage: node tools/run-cpp-test.mjs <test-executable>');
  process.exit(2);
}

const routesFile = fileURLToPath(new URL('../routes.example.json', import.meta.url));
const mock = await startMockSupabase();
const child = spawn(exe, [mock.url, routesFile], { stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`Could not start ${exe}: ${err.message}`);
  mock.close().then(() => process.exit(2));
});
child.on('exit', (code) => mock.close().then(() => process.exit(code ?? 1)));
