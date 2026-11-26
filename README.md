# CommunicationDriver

One small communication layer for **Electron, React, plain JavaScript/Node and C++** that talks to
[Supabase](https://supabase.com). You describe what you need once as named **routes**, then fetch by name
from any of those platforms:

| You want                                   | Route type | Example                                    |
| ------------------------------------------ | ---------- | ------------------------------------------ |
| Data from the website's database           | `table`    | `comm.get('products', { category: 'x' })`  |
| A JSON file stored in Supabase             | `json`     | `comm.get('appConfig')`                    |
| A signed-in user's JSON file at some path  | `userJson` | `comm.get('userSave', { slot: 'slot1' })`  |
| The result of a Postgres function          | `rpc`      | `comm.get('addNumbers', { a: 1, b: 2 })`   |

Plus a **heartbeat** for long-running programs (especially C++): it keeps fetching the routes you watch,
optionally tells the backend "I'm alive", and has a `stop()` after which nothing more is sent.

## How it fits together

```
routes.json  ──┬──>  JavaScript client ──> Node scripts, React (hooks), Electron main
(shared)       │                           └─ IPC bridge ──> Electron renderer (window.comm)
               └──>  C++ client (single header) ──> your native program + heartbeat thread

                         both speak plain HTTPS to Supabase (database, Storage, Auth)
```

The same `routes.json` file works on both sides, so the website, the desktop app and the C++ program
all agree on what `"commands"` or `"userSettings"` means.

## 60-second tour

**1. Describe routes** (`routes.json`, or inline objects):

```json
{
  "routes": {
    "products":     { "type": "table", "table": "products", "filters": { "category": "eq.{category?}" } },
    "appConfig":    { "type": "json", "bucket": "config", "path": "app/config.json", "public": true },
    "userSettings": { "type": "userJson", "bucket": "user-data", "path": "{userId}/settings.json" },
    "commands":     { "type": "table", "table": "commands", "filters": { "device_id": "eq.{deviceId}" } }
  }
}
```

**2. JavaScript** (Node, React, Electron):

```js
import { createClient } from 'communication-driver';
import routes from './routes.json';

const comm = createClient({ url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY, routes });

const products = await comm.get('products', { category: 'hardware' });
const config   = await comm.get('appConfig');
await comm.signIn(email, password);
const settings = await comm.get('userSettings');   // {userId} is filled in for you
```

**3. C++** (one header, no libraries to install on Windows):

```cpp
#include <commdriver/commdriver.hpp>

commdriver::Client comm("https://YOUR-PROJECT.supabase.co", "YOUR-ANON-KEY");
comm.loadRoutesFile("routes.json");

auto& heartbeat = comm.heartbeat();
heartbeat.setInterval(std::chrono::seconds(5));
heartbeat.setPresence({"device-1"});
heartbeat.watch("commands", {{"deviceId", "device-1"}}, [](const commdriver::json& commands) {
    // called whenever the data changes while your program runs
});
heartbeat.start();
// ... your program ...
heartbeat.stop();   // nothing is sent after this returns
```

## Documentation

Start with **[Getting started](docs/getting-started.md)** - it gets you from zero to a working fetch on
your platform, with or without a Supabase project.

| Guide                                          | What it covers                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)     | Install, first fetch, trying it against the bundled mock server   |
| [Supabase setup](docs/supabase-setup.md)       | Keys, tables, buckets, security policies, the heartbeat table     |
| [Routes](docs/routes.md)                       | Every route type and option; how to add a route                   |
| [JavaScript API](docs/javascript.md)           | `createClient`, auth, errors, TypeScript                          |
| [React](docs/react.md)                         | `<CommProvider>`, `useRoute`, `useComm`                           |
| [Electron](docs/electron.md)                   | Main-process client, preload bridge, pushing live data to windows |
| [C++](docs/cpp.md)                             | Adding the header to a project, full API, threading               |
| [Heartbeat](docs/heartbeat.md)                 | Receiving data while running, presence, `stop()` guarantees       |
| [Troubleshooting](docs/troubleshooting.md)     | Error codes and the usual causes                                  |

## Repository layout

```
js/                     JavaScript/TypeScript package "communication-driver"
  src/                  source (client, routes, heartbeat, react, electron bridge)
  dist/                 built output that apps import (ESM + CommonJS + type definitions)
  test/                 tests (node --test)
cpp/
  include/commdriver/   commdriver.hpp - the whole C++ client
  third_party/nlohmann/ bundled JSON library (MIT)
  examples/  tests/     example program and integration test
  CMakeLists.txt
supabase/schema.sql     SQL to create the heartbeat table, example tables, buckets and policies
routes.example.json     example routes shared by every example and test
tools/                  mock Supabase server (for tests and for trying things offline)
examples/               Node, React and Electron examples
docs/                   the guides listed above
```

## Status and testing

- JavaScript: `cd js && npm install && npm test` (20 tests: client, heartbeat, React hook, Electron bridge).
- C++: built with MSVC 2022 and run through `node tools/run-cpp-test.mjs <integration_test.exe>` (52 checks).

Both suites run against the mock server in `tools/mock-supabase.mjs`, which imitates the Supabase REST,
Storage and Auth endpoints the driver uses. See [Getting started](docs/getting-started.md#what-has-and-has-not-been-verified)
for exactly what that does and does not prove.

## License

MIT. Bundles [nlohmann/json](https://github.com/nlohmann/json) (MIT) for the C++ client.
