# Heartbeat

The heartbeat is for programs that keep running and need to **receive data while they run** - most of all
a C++ program. Every interval ("tick") it does two things:

1. **Presence ping** (optional): upserts one row saying "this client is online", so your website or
   backend can see which programs are alive.
2. **Watches**: re-fetches each route you asked it to watch and calls you back with the data - by default
   only when the data changed.

And it has a **`stop()`**: once it returns, the heartbeat sends nothing more.

```
start() ──> tick ── wait ── tick ── wait ── tick ── ... ── stop()
             │               │               │               │
             ├ ping "online" ├ ping          ├ ping          ├ abort request in flight
             └ fetch watches └ fetch watches └ fetch watches ├ ping "offline" (once)
                  │                                          └ silence
                  └─> your callback (when data changed)
```

- [C++ quick start](#c-quick-start)
- [JavaScript quick start](#javascript-quick-start)
- [Receiving data: watches](#receiving-data-watches)
- [Presence: letting the backend know you are alive](#presence-letting-the-backend-know-you-are-alive)
- [Stopping](#stopping)
- [Which thread runs my callback?](#which-thread-runs-my-callback)
- [When things go wrong](#when-things-go-wrong)
- [Choosing an interval](#choosing-an-interval)
- [Sending commands to a running program](#sending-commands-to-a-running-program)
- [C++ reference](#c-reference)
- [JavaScript reference](#javascript-reference)

## C++ quick start

```cpp
#include <commdriver/commdriver.hpp>

commdriver::Client comm("https://YOUR-PROJECT.supabase.co", "YOUR-ANON-KEY");
comm.loadRoutesFile("routes.json");
comm.signIn(email, password);                       // if your policies need a user

auto& heartbeat = comm.heartbeat();
heartbeat.setInterval(std::chrono::seconds(5));
heartbeat.setPresence({"device-1"});                // optional: "I'm alive" row
heartbeat.onError([](const commdriver::Error& e) {
    std::cerr << "heartbeat: " << e.codeName() << " " << e.what() << "\n";
});
heartbeat.watch("commands", {{"deviceId", "device-1"}}, [](const commdriver::json& commands) {
    // new data arrived while the program is running
});

heartbeat.start();      // returns immediately; work happens on a background thread

runProgram();           // your program

heartbeat.stop();       // returns when the thread has ended; nothing is sent afterwards
```

Runnable version: [cpp/examples/heartbeat_example.cpp](../cpp/examples/heartbeat_example.cpp).

## JavaScript quick start

```js
const heartbeat = comm.heartbeat({
  intervalMs: 5000,
  presence: { clientId: 'desktop-app' },            // optional
  onError: (err) => console.warn('heartbeat', err.code, err.message),
});

const unwatch = heartbeat.watch('commands', { deviceId: 'device-1' }, (commands) => {
  // new data arrived
});

heartbeat.start();
// ...
await heartbeat.stop();   // nothing is sent after this resolves
```

In JavaScript each `comm.heartbeat(options)` call creates a new, independent heartbeat. In C++
`comm.heartbeat()` always returns the client's single heartbeat.

## Receiving data: watches

```cpp
int id = heartbeat.watch(route, params, callback, onlyOnChange /* = true */);
heartbeat.unwatch(id);
```

```js
const unwatch = heartbeat.watch(route, params, callback, { onlyOnChange: true });
unwatch();
```

- A watch can point at **any route**: database rows, a JSON file, a user's JSON file, an rpc.
- The **first tick runs immediately** on `start()`, so you get current data right away.
- With `onlyOnChange` (the default) the callback runs for the first result and then only when the result
  differs from the previous one. Set it to `false` to be called on every tick.
- "Changed" means the returned JSON differs in any way. For a table route, give it a stable `order` so
  row order alone never counts as a change.
- You may add and remove watches while the heartbeat is running; they take effect on the next tick.
- After `stop()` then `start()`, every watch delivers its current data once again.

## Presence: letting the backend know you are alive

Turn it on by giving the client an id:

```cpp
heartbeat.setPresence({"device-1"});

// with extra data, and updating it later while running:
heartbeat.setPresence({"device-1", {{"version", "1.4.0"}, {"state", "idle"}}});
heartbeat.setPayload({{"version", "1.4.0"}, {"state", "rendering"}});
```

```js
comm.heartbeat({
  presence: {
    clientId: 'device-1',
    payload: () => ({ version: '1.4.0', state: currentState }),   // object, or function evaluated per tick
  },
});
```

Each tick upserts one row into the `client_heartbeats` table:

| Column      | Value                                             |
| ----------- | ------------------------------------------------- |
| `client_id` | Your id. One row per id - it is updated in place. |
| `status`    | `online`; `offline` after `stop()`.               |
| `payload`   | Your JSON.                                        |
| `last_seen` | Server time of the ping (set by a trigger).       |

Create the table with [supabase/schema.sql](../supabase/schema.sql)
([explanation](supabase-setup.md#5-heartbeat-table-optional)). Without that table - or without a policy
allowing the client to write to it - every ping reports an error through `onError`; watches keep working.

Choosing a `clientId`: it must be unique per running program. A machine id, an install id generated on
first run, or the user's id plus a device name all work. Two programs using the same id overwrite each
other's row.

A different table or key column: `Presence{clientId, payload, "my_table", "my_key_column"}` in C++,
`presence: { clientId, table, onConflict }` in JavaScript.

Presence is optional. Without it the heartbeat only fetches; it writes nothing.

## Stopping

```cpp
heartbeat.stop();
```

```js
await heartbeat.stop();
```

What `stop()` does, in order:

1. Prevents any further tick.
2. **Aborts a request that is in flight** rather than waiting for it. (An aborted request is not reported
   as an error.)
3. If presence is on, sends **one final `offline` ping** so the backend knows immediately. It has a 3
   second limit, so being offline cannot hang your shutdown.
4. C++: waits for the background thread to end.

**After `stop()` returns (C++) / resolves (JavaScript), the heartbeat makes no more requests and calls no
more watch callbacks.** This is covered by the automated tests on both platforms.

Do not want the final ping either? Turn it off, and `stop()` sends nothing at all:

```cpp
heartbeat.setAnnounceStop(false);
```

```js
comm.heartbeat({ presence: {...}, announceStop: false });
```

Also good to know:

- `stop()` can be called more than once, and before `start()`; extra calls do nothing.
- `start()` after `stop()` resumes the heartbeat.
- **C++:** destroying the `Client` stops the heartbeat automatically. Calling `stop()` yourself is still
  the clearest way to control *when* it happens.
- **C++:** `stop()` may be called from inside a watch callback (for example on a "shutdown" command). It
  then returns at once, and the thread finishes right after your callback returns.
- `stop()` stops only the heartbeat. Your own `comm.get(...)` calls still work afterwards.
- If the process is killed or crashes, no `offline` ping is sent. That is why "is it online?" checks
  should also look at `last_seen` ([query](supabase-setup.md#5-heartbeat-table-optional)).

## Which thread runs my callback?

**JavaScript:** the normal event loop. Nothing to think about.

**C++ - default:** callbacks run on the **heartbeat's background thread**. Keep them short, and protect
anything they share with the rest of the program:

```cpp
std::mutex mutex;
commdriver::json latestCommands;

heartbeat.watch("commands", params, [&](const commdriver::json& commands) {
    std::lock_guard<std::mutex> lock(mutex);
    latestCommands = commands;
});
```

**C++ - deferred:** for programs with a main loop (games, render loops, UI threads), have the heartbeat
*queue* callbacks and run them yourself, on your thread, when it suits you:

```cpp
heartbeat.setDeferCallbacks(true);
heartbeat.start();

while (running) {
    heartbeat.dispatchPending();   // runs queued watch/error callbacks here, on this thread
    updateAndRender();
}
```

No locking needed then. `dispatchPending()` returns immediately when nothing is queued. Callbacks still
queued when you stop are simply never run unless you call `dispatchPending()` once more.

While a callback runs on the heartbeat thread the next tick waits for it, so a slow callback delays the
heartbeat (it never overlaps itself).

## When things go wrong

The heartbeat is built to survive bad moments: a failed ping or fetch is reported and **the loop carries
on** and tries again next tick.

```cpp
heartbeat.onError([](const commdriver::Error& e) {
    if (e.code() == commdriver::ErrorCode::NetworkError) { /* offline for now */ }
});
```

| You see                                | Usual cause                                                        |
| -------------------------------------- | ------------------------------------------------------------------ |
| `NETWORK_ERROR` / `TIMEOUT` repeatedly | No connection. Recovers by itself when the network returns.        |
| `NOT_FOUND` on the ping                | `client_heartbeats` table missing.                                 |
| `HTTP_ERROR` 401/403 on the ping       | No policy allows this client to write its row (signed in?).        |
| `AUTH_FAILED`                          | The session could not be refreshed (signed out elsewhere, user removed). Sign in again. |
| `ROUTE_NOT_FOUND` / `MISSING_PARAM`    | A watch names an unknown route or lacks a param.                   |

Without an error handler, failures are silent - set one, at least while developing. An exception thrown
by your own watch callback never stops the heartbeat: in C++ it is swallowed (in deferred mode it
propagates out of your `dispatchPending()` call instead); in JavaScript it is passed to `onError`.

The timing is "interval between the end of one tick and the start of the next", so slow responses stretch
the cycle rather than piling up requests.

## Choosing an interval

Each tick costs one request per watch, plus one for presence.

| Interval  | Good for                                         | Requests/day (1 watch + presence) |
| --------- | ------------------------------------------------ | --------------------------------- |
| 1-2 s     | Something a person is waiting on, briefly        | 86,000 - 173,000                  |
| 5 s       | Responsive default                               | ~35,000                           |
| 15-30 s   | Background status, many clients                  | 6,000 - 12,000                    |
| 60 s+     | Presence only                                    | under 3,000                       |

Multiply by the number of running clients and compare with your Supabase plan's limits. Keep watched
routes small: add filters, `select` only the columns you need, and use `limit`.

Polling means a change is seen up to one interval late. If you need instant delivery, Supabase Realtime
(websockets) is the tool for that; this driver deliberately sticks to simple HTTP polling, which works
everywhere and needs no extra libraries in C++.

## Sending commands to a running program

A common pattern, and the reason the examples have a `commands` table:

1. The website inserts a row: `insert into commands (device_id, action) values ('device-1', 'shutdown')`.
2. The C++ program watches `commands` filtered by its device id.
3. Within one interval its callback receives the new list and acts on it.

```cpp
std::atomic<long long> lastHandled{0};

heartbeat.watch("commands", {{"deviceId", "device-1"}}, [&](const commdriver::json& commands) {
    for (const auto& command : commands) {
        const long long id = command["id"].get<long long>();
        if (id <= lastHandled) continue;            // already handled
        handle(command["action"].get<std::string>());
        lastHandled = id;
    }
});
```

Track which commands were already handled (as above), because the callback receives the **whole current
result** each time it changes, not just the new rows. Persist `lastHandled` if commands must not repeat
after a restart, or have your backend delete/mark rows once they are done.

## C++ reference

`commdriver::Heartbeat` (get it with `comm.heartbeat()`). Setters return the heartbeat, so they chain.

| Member                                                | Default      | Notes                                              |
| ----------------------------------------------------- | ------------ | -------------------------------------------------- |
| `setInterval(std::chrono::milliseconds)`              | 5 s          | Accepts `std::chrono::seconds(…)` too.             |
| `setPresence(Presence)`                               | off          | `Presence{clientId, payload, table, onConflict}`.  |
| `setPayload(json)`                                    |              | Change the ping's payload while running.           |
| `setAnnounceStop(bool)`                               | `true`       | Final `offline` ping in `stop()`.                  |
| `setDeferCallbacks(bool)`                             | `false`      | Queue callbacks for `dispatchPending()`.           |
| `onError(callback)`                                   | none         | `void(const commdriver::Error&)`.                  |
| `int watch(route, params, callback, onlyOnChange = true)` |          | Returns an id.                                     |
| `unwatch(int id)`                                     |              |                                                    |
| `start()`                                             |              | No-op when already running.                        |
| `stop()`                                              |              | Blocks until stopped. See [Stopping](#stopping).   |
| `bool running()`                                      |              |                                                    |
| `size_t dispatchPending()`                            |              | Runs queued callbacks; returns how many.           |

All members are safe to call from any thread.

## JavaScript reference

`comm.heartbeat(options)`:

| Option         | Default | Notes                                                            |
| -------------- | ------- | ---------------------------------------------------------------- |
| `intervalMs`   | `5000`  |                                                                  |
| `presence`     | off     | `{ clientId, payload?, table?, onConflict? }`.                   |
| `announceStop` | `true`  | Final `offline` ping in `stop()`.                                |
| `onError`      | none    | `(error: CommError) => void`.                                    |

| Member                                    | Notes                                   |
| ----------------------------------------- | --------------------------------------- |
| `watch(route, params, callback, options?)` | Returns an unwatch function.           |
| `start()`                                 | Returns the heartbeat.                  |
| `stop()`                                  | `Promise<void>` - await it.             |
| `isRunning`                               |                                         |

In Node and Electron a running heartbeat keeps the process alive; call `stop()` during shutdown
([Electron example](electron.md#stopping-on-quit)).
