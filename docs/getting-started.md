# Getting started

This page takes you from nothing to a working fetch. Pick your platform below; each section stands alone.

- [Before you start](#before-you-start)
- [Try it without a Supabase project](#try-it-without-a-supabase-project)
- [JavaScript / Node](#javascript--node)
- [React](#react)
- [Electron](#electron)
- [C++](#c)
- [What has and has not been verified](#what-has-and-has-not-been-verified)

## Before you start

You need two values from your Supabase project (Dashboard -> Project Settings -> API):

| Value            | Looks like                                 | Notes                                           |
| ---------------- | ------------------------------------------ | ----------------------------------------------- |
| **Project URL**  | `https://abcd1234.supabase.co`             |                                                 |
| **Anon key**     | `eyJhbGci...` or `sb_publishable_...`      | Public by design. Safe to ship inside an app.   |

> **Never** put the `service_role` (secret) key in a desktop app, website or C++ program. It bypasses every
> security rule, and anything shipped to a user's machine can be extracted.

What a client is allowed to read is decided in Supabase by Row Level Security policies, not by this
library. [Supabase setup](supabase-setup.md) has ready-to-run SQL for that.

## Try it without a Supabase project

The repository includes a small mock server that imitates the Supabase endpoints the driver uses. It needs
only Node.js 18+:

```bash
node tools/mock-supabase.mjs 54321
```

It prints its URL (`http://127.0.0.1:54321`), anon key (`mock-anon-key`) and a test login
(`test@example.com` / `password123`). It serves the data that `routes.example.json` points at, so every
example in this repository works against it:

```bash
node examples/node-basic.mjs
```

## JavaScript / Node

**Requirements:** Node.js 18 or newer (or any browser).

### 1. Build the package once

```bash
cd js
npm install
npm run build      # writes js/dist
npm pack           # writes communication-driver-1.0.0.tgz
```

### 2. Install it into your project

```bash
cd /path/to/your-app
npm install /path/to/CommunicationDriver/js/communication-driver-1.0.0.tgz
```

Installing the `.tgz` (rather than the folder) is recommended: installing a folder creates a symlink, and
a symlinked package brings its own copy of React along, which breaks hooks with "Invalid hook call".

### 3. Fetch something

```js
import { createClient } from 'communication-driver';        // or: const { createClient } = require('communication-driver');

const comm = createClient({
  url: 'https://YOUR-PROJECT.supabase.co',
  anonKey: 'YOUR-ANON-KEY',
  routes: {
    products: { type: 'table', table: 'products' },
  },
});

console.log(await comm.get('products'));
```

Next: [Routes](routes.md) for everything a route can do, [JavaScript API](javascript.md) for the rest of
the client.

## React

Install the package as above, then:

```jsx
import { createClient } from 'communication-driver';
import { CommProvider, useRoute } from 'communication-driver/react';

const comm = createClient({ url, anonKey, routes });

export default function App() {
  return (
    <CommProvider client={comm}>
      <Products />
    </CommProvider>
  );
}

function Products() {
  const { data, error, loading } = useRoute('products', { category: 'hardware' });
  if (loading) return <p>Loading...</p>;
  if (error) return <p>{error.message}</p>;
  return <ul>{data.map((p) => <li key={p.id}>{p.name}</li>)}</ul>;
}
```

Next: [React guide](react.md).

## Electron

The client lives in the **main** process; renderer code calls it through a small bridge.

```js
// main.js
const { app, ipcMain, webContents } = require('electron');
const { createClient } = require('communication-driver');
const { registerCommIpc } = require('communication-driver/electron/main');

const comm = createClient({ url, anonKey, routes: require('./routes.json') });
app.whenReady().then(() => {
  registerCommIpc({ ipcMain, webContents, client: comm });
  // ...create your BrowserWindow with the preload script below
});
```

```js
// preload.js
const { contextBridge, ipcRenderer } = require('electron');
const { exposeCommBridge } = require('communication-driver/electron/preload');
exposeCommBridge({ contextBridge, ipcRenderer });
```

```js
// renderer
const products = await window.comm.get('products', { category: 'hardware' });
```

Read the [Electron guide](electron.md) before shipping - it covers sandboxed preloads, restricting which
routes a renderer may call, and pushing live data to windows.

## C++

**Requirements:** a C++17 compiler. On Windows nothing else (HTTP goes through WinHTTP, which is part of
Windows). On Linux/macOS you need libcurl.

### 1. Add the headers

Copy these two folders into your project (or add them as include directories):

```
cpp/include/commdriver/      -> provides <commdriver/commdriver.hpp>
cpp/third_party/nlohmann/    -> provides <nlohmann/json.hpp>
```

- **Visual Studio:** Project -> Properties -> C/C++ -> General -> *Additional Include Directories*: add
  `...\cpp\include` and `...\cpp\third_party`. Set C/C++ -> Language -> *C++ Language Standard* to C++17
  or later.
- **CMake:** `add_subdirectory(path/to/CommunicationDriver/cpp)` then
  `target_link_libraries(your_target PRIVATE commdriver::commdriver)`.
- **Command line (MSVC):** `cl /std:c++17 /EHsc /I cpp\include /I cpp\third_party your_program.cpp`

### 2. Fetch something

```cpp
#include <commdriver/commdriver.hpp>
#include <iostream>

int main() {
    try {
        commdriver::Client comm("https://YOUR-PROJECT.supabase.co", "YOUR-ANON-KEY");
        comm.addRoute("products", commdriver::Route::table("products"));

        commdriver::json products = comm.get("products");
        std::cout << products.dump(2) << "\n";
    } catch (const commdriver::Error& e) {
        std::cerr << e.codeName() << ": " << e.what() << "\n";
        return 1;
    }
}
```

### 3. Receive data while running

See [Heartbeat](heartbeat.md) - that is the part built for long-running C++ programs.
The complete, runnable version is [cpp/examples/heartbeat_example.cpp](../cpp/examples/heartbeat_example.cpp).

Next: [C++ guide](cpp.md).

## What has and has not been verified

So you know how much to trust each part on day one:

| Part                                             | How it was checked                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| JS client, routes, auth, heartbeat               | Automated tests against the mock server                                            |
| React `useRoute` / `CommProvider`                | Automated test with `react-test-renderer` (React 18)                               |
| Electron bridge (`registerCommIpc`, preload API) | Automated test with stand-in `ipcMain` / `ipcRenderer` objects, not a real Electron app |
| C++ client + heartbeat (Windows, WinHTTP)        | Integration test built with MSVC 2022, against the mock server; HTTPS checked against a public site |
| C++ libcurl backend (Linux/macOS)                | **Written but never compiled or run** - treat as untested                         |
| C++ with MinGW / GCC on Windows                  | **Not built** (only MSVC, plus a Clang syntax check)                              |
| `cpp/CMakeLists.txt`                             | **Not run** (CMake was not available on the machine it was written on)            |
| `supabase/schema.sql`                            | **Not run against a real Supabase project**                                        |
| Anything against a real Supabase project         | **Not done.** The mock imitates Supabase's URL shapes and responses as documented; a real project is the final check |

The quickest real-world check: run `supabase/schema.sql`, add a row to `products`, then run
`examples/node-basic.mjs` with `SUPABASE_URL` and `SUPABASE_ANON_KEY` set.
