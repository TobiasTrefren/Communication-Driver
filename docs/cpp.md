# C++

The C++ client is one header: [`cpp/include/commdriver/commdriver.hpp`](../cpp/include/commdriver/commdriver.hpp).
It needs C++17 and [nlohmann/json](https://github.com/nlohmann/json) (bundled in `cpp/third_party`).

- [Adding it to a project](#adding-it-to-a-project)
- [Creating a client](#creating-a-client)
- [Routes](#routes)
- [Fetching](#fetching)
- [Working with the JSON you get back](#working-with-the-json-you-get-back)
- [Signing in](#signing-in)
- [Errors](#errors)
- [Heartbeat](#heartbeat)
- [Threading](#threading)
- [HTTP backends](#http-backends)
- [API summary](#api-summary)

## Adding it to a project

**Visual Studio**

1. Project -> Properties -> C/C++ -> General -> *Additional Include Directories*: add
   `<repo>\cpp\include` and `<repo>\cpp\third_party` (or copy those two folders into your project).
2. C/C++ -> Language -> *C++ Language Standard*: C++17 or later.
3. `#include <commdriver/commdriver.hpp>`

Nothing to link: on Windows the header uses WinHTTP and pulls in `winhttp.lib` itself.

**CMake**

```cmake
add_subdirectory(path/to/CommunicationDriver/cpp)
target_link_libraries(your_target PRIVATE commdriver::commdriver)
```

**Command line**

```bat
:: MSVC
cl /std:c++17 /EHsc /I cpp\include /I cpp\third_party main.cpp

:: MinGW
g++ -std=c++17 -I cpp/include -I cpp/third_party main.cpp -lwinhttp
```

```bash
# Linux / macOS (libcurl)
g++ -std=c++17 -I cpp/include -I cpp/third_party main.cpp -lcurl -pthread
```

> On Windows the header includes `<windows.h>` (with `WIN32_LEAN_AND_MEAN` and `NOMINMAX` defined, unless
> you defined them yourself). If that clashes with your code, include `commdriver.hpp` in a single `.cpp`
> file and keep it out of your own headers.

## Creating a client

```cpp
#include <commdriver/commdriver.hpp>

commdriver::Client comm("https://YOUR-PROJECT.supabase.co", "YOUR-ANON-KEY");
```

or with options:

```cpp
commdriver::Config config;
config.url = "https://YOUR-PROJECT.supabase.co";
config.anonKey = "YOUR-ANON-KEY";
config.timeoutMs = 10000;            // default 15000; a deadline for the whole request
commdriver::Client comm(config);
```

Create one client and keep it for the life of the program. It cannot be copied or moved, so store it
where it will stay (a member, a `std::unique_ptr`, or a local in `main`).

## Routes

Load the file shared with the JavaScript side:

```cpp
comm.loadRoutesFile("routes.json");
```

or define routes in code:

```cpp
using commdriver::Route;

comm.addRoute("products",     Route::table("products").select("id,name,price").filter("category", "eq.{category?}").order("name.asc"));
comm.addRoute("product",      Route::table("products").filter("id", "eq.{id}").single());
comm.addRoute("appConfig",    Route::jsonFile("config", "app/config.json").isPublic());
comm.addRoute("userSettings", Route::userJson("user-data", "{userId}/settings.json"));
comm.addRoute("commands",     Route::table("commands").filter("device_id", "eq.{deviceId}"));
```

Builder methods: `select`, `filter` (call repeatedly for several), `order`, `limit`, `offset`, `single`,
`pick`, `schema`, `isPublic`, `arg` (for `Route::rpc`). What each means is in [Routes](routes.md).

## Fetching

```cpp
commdriver::json products = comm.get("products", {{"category", "hardware"}});
commdriver::json product  = comm.get("product", {{"id", 2}});
commdriver::json config   = comm.get("appConfig");
commdriver::json files    = comm.list("userSaves");
```

Params are written as `{{"name", value}, {"other", value}}`.

`get` blocks until the response arrives (or the timeout passes) and throws `commdriver::Error` on failure.
If you prefer not to use exceptions for expected failures, use `tryGet`:

```cpp
commdriver::Result result = comm.tryGet("appConfig");
if (result.ok) {
    use(result.data);
} else {
    log(commdriver::toString(result.code), result.message, result.status);
}
```

## Working with the JSON you get back

`commdriver::json` is `nlohmann::json`. The essentials:

```cpp
commdriver::json products = comm.get("products");

for (const auto& product : products) {                       // iterate an array
    std::string name = product["name"].get<std::string>();   // typed access (throws if wrong type)
    double price     = product.value("price", 0.0);          // with a default if missing
    if (product.contains("discount") && !product["discount"].is_null()) { /* ... */ }
}

std::cout << products.dump(2) << "\n";                       // pretty-print
```

Convert straight into your own structs:

```cpp
struct Product { int id; std::string name; double price; };
NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE(Product, id, name, price)

auto products = comm.get("products").get<std::vector<Product>>();
```

With `single()` routes, check for "no such row": `if (product.is_null()) ...`.

## Signing in

Needed for `userJson` routes and for tables whose policy targets signed-in users.

```cpp
commdriver::Session session = comm.signIn("user@example.com", "password");
std::string id = comm.userId();

commdriver::json settings = comm.get("userSettings");   // {userId} filled in automatically

comm.signOut();
```

The access token is refreshed automatically shortly before it expires, including while the heartbeat is
running.

**Staying signed in across restarts** - save the session when it changes, restore it at start-up:

```cpp
comm.onSessionChange([](const commdriver::Session& s) {
    // called on sign-in, on every refresh, and with an empty session on sign-out
    saveToSecureStorage(s.accessToken, s.refreshToken, s.expiresAt, s.userId);
});

commdriver::Session saved = loadFromSecureStorage();
if (saved.signedIn()) comm.setSession(saved);
```

The tokens act as the user, so store them somewhere protected (on Windows: DPAPI / Credential Manager),
not a plain text file. Do not hard-code a real user's password in a program you distribute.

## Errors

```cpp
try {
    comm.get("userSettings");
} catch (const commdriver::Error& e) {
    e.code();       // commdriver::ErrorCode::NotAuthenticated
    e.codeName();   // "NOT_AUTHENTICATED"
    e.what();       // human-readable message
    e.status();     // HTTP status, or 0
    e.body();       // raw response body, if any
}
```

| `ErrorCode`        | Name                | Meaning                                                           |
| ------------------ | ------------------- | ----------------------------------------------------------------- |
| `RouteNotFound`    | `ROUTE_NOT_FOUND`   | No route with that name.                                          |
| `MissingParam`     | `MISSING_PARAM`     | A required `{placeholder}` had no value.                          |
| `InvalidParam`     | `INVALID_PARAM`     | Wrong param type, or an unsafe file path.                         |
| `InvalidRoute`     | `INVALID_ROUTE`     | Malformed route definition / unreadable routes file.              |
| `InvalidConfig`    | `INVALID_CONFIG`    | Bad URL or missing key.                                           |
| `NotAuthenticated` | `NOT_AUTHENTICATED` | The route needs a signed-in user.                                 |
| `AuthFailed`       | `AUTH_FAILED`       | Sign-in or refresh rejected.                                      |
| `NotFound`         | `NOT_FOUND`         | Table/file missing, or not readable by this client.               |
| `HttpError`        | `HTTP_ERROR`        | Another error status from Supabase (see `status()`).              |
| `NetworkError`     | `NETWORK_ERROR`     | No response (offline, DNS, TLS...).                               |
| `Timeout`          | `TIMEOUT`           | No response in time.                                              |
| `Aborted`          | `ABORTED`           | Cancelled through a `CancelToken`.                                |
| `InvalidJson`      | `INVALID_JSON`      | The response was not valid JSON.                                  |

`commdriver::Error` derives from `std::runtime_error`, so an existing `catch (const std::exception&)` also
catches it.

## Heartbeat

```cpp
auto& heartbeat = comm.heartbeat();
heartbeat.setInterval(std::chrono::seconds(5));
heartbeat.watch("commands", {{"deviceId", "device-1"}}, [](const commdriver::json& commands) { /* ... */ });
heartbeat.start();
// ...
heartbeat.stop();
```

It has its own page: **[Heartbeat](heartbeat.md)**.

## Threading

- `Client` is thread-safe: `get`, `list`, `signIn`, `addRoute`... may be called from any thread, at the
  same time.
- Each `get` is a blocking call. Do not call it on a thread that must stay responsive (UI thread, render
  loop) - use the heartbeat, or your own worker thread.
- Heartbeat callbacks run on the heartbeat's thread unless you turn on deferred callbacks
  ([details](heartbeat.md#which-thread-runs-my-callback)).
- Cancelling a blocking call from another thread:

  ```cpp
  commdriver::CancelToken cancel;
  std::thread worker([&] {
      try { comm.get("bigReport", {}, &cancel); }
      catch (const commdriver::Error& e) { /* e.code() == ErrorCode::Aborted */ }
  });
  cancel.cancel();
  worker.join();
  ```

- Destroying the `Client` stops its heartbeat first, so it is safe to let it go out of scope while the
  heartbeat is running.

## HTTP backends

| Platform                 | Backend  | Setup                                                        |
| ------------------------ | -------- | ------------------------------------------------------------ |
| Windows (default)        | WinHTTP  | None. Uses the system proxy settings and certificate store.  |
| Linux / macOS            | libcurl  | Install libcurl's development package and link `-lcurl`.     |
| Windows, forcing libcurl | libcurl  | Define `COMMDRIVER_USE_CURL` before including the header.    |
| Anything else            | your own | See below.                                                   |

> The WinHTTP backend is the tested one. The libcurl backend was written alongside it but has not been
> compiled or run yet - expect to shake out small issues the first time you build on Linux/macOS.

**Your own HTTP stack** (a game engine's HTTP module, a proxy layer, a test double): define
`COMMDRIVER_NO_DEFAULT_TRANSPORT` before including the header and supply a function:

```cpp
#define COMMDRIVER_NO_DEFAULT_TRANSPORT
#include <commdriver/commdriver.hpp>

commdriver::Config config;
config.url = "...";
config.anonKey = "...";
config.transport = [](const commdriver::HttpRequest& request, commdriver::CancelToken* cancel) {
    commdriver::HttpResponse response;
    // perform request.method on request.url with request.headers and request.body,
    // honouring request.timeoutMs; check cancel->cancelled() if you can (cancel may be null).
    // On failure: throw commdriver::Error(commdriver::ErrorCode::NetworkError, "...");
    response.status = 200;
    response.body = "...";
    return response;
};
```

## API summary

**`commdriver::Client`**

| Member                                                        | Notes                                           |
| ------------------------------------------------------------- | ----------------------------------------------- |
| `Client(url, anonKey)` / `Client(Config)`                     |                                                 |
| `addRoute(name, Route \| json)` / `addRoutes(json)`           | Chainable.                                      |
| `loadRoutesFile(path)`                                        | Reads a `routes.json`.                          |
| `hasRoute(name)` / `removeRoute(name)`                        |                                                 |
| `json get(route, params = {}, CancelToken* = nullptr)`        | Throws `Error`.                                 |
| `Result tryGet(route, params = {}, CancelToken* = nullptr)`   | Never throws.                                   |
| `json list(route, params = {}, limit = 100, offset = 0, CancelToken* = nullptr)` | Files in a storage folder.   |
| `Session signIn(email, password)` / `signOut()`               |                                                 |
| `refreshSession()`                                            | Automatic; rarely needed.                       |
| `setSession(Session)` / `session()` / `userId()`              |                                                 |
| `onSessionChange(callback)`                                   | One listener; setting again replaces it.        |
| `Heartbeat& heartbeat()`                                      | The client's heartbeat (created on first use).  |
| `upsertRow(table, row, onConflict = "")`                      | Insert-or-update one row.                       |

**`commdriver::Heartbeat`** - see [Heartbeat](heartbeat.md#c-reference).

### Building the example and the test

```bat
cl /std:c++17 /EHsc /I cpp\include /I cpp\third_party cpp\examples\heartbeat_example.cpp
cl /std:c++17 /EHsc /I cpp\include /I cpp\third_party cpp\tests\integration_test.cpp
node tools\run-cpp-test.mjs integration_test.exe
```

`run-cpp-test.mjs` starts the mock server, runs the executable against it and reports
`N/N checks passed`.
