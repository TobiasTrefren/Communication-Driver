# React

```js
import { CommProvider, useRoute, useComm } from 'communication-driver/react';
```

Requires React 17 or newer. Works with a normal client (websites) and with the Electron bridge
(`window.comm`).

## Setup

Create the client once, outside any component, and provide it at the top of the tree:

```jsx
import { createClient } from 'communication-driver';
import { CommProvider } from 'communication-driver/react';
import routes from './routes.json';

const comm = createClient({
  url: import.meta.env.VITE_SUPABASE_URL,
  anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  routes,
});

export default function App() {
  return (
    <CommProvider client={comm}>
      <Dashboard />
    </CommProvider>
  );
}
```

**In an Electron renderer**, pass the bridge instead - the hooks work the same:

```jsx
<CommProvider client={window.comm}>
```

## `useRoute(route, params?, options?)`

Fetches a route when the component mounts and again whenever the route name or params change.

```jsx
function Products({ category }) {
  const { data, error, loading, refetch } = useRoute('products', { category });

  if (loading) return <Spinner />;
  if (error) return <p>Could not load: {error.message}</p>;
  return (
    <>
      <button onClick={refetch}>Reload</button>
      <ul>{data.map((p) => <li key={p.id}>{p.name}</li>)}</ul>
    </>
  );
}
```

**Returns**

| Field     | Meaning                                                                     |
| --------- | --------------------------------------------------------------------------- |
| `data`    | The fetched data, or `undefined` until the first result arrives.            |
| `error`   | The error from the latest attempt, or `null`. Has a `code` (see [errors](javascript.md#errors)). |
| `loading` | `true` until the first result or error for the current route + params.      |
| `refetch` | Call to fetch again now.                                                    |

**Options**

| Option              | Default | Meaning                                                              |
| ------------------- | ------- | -------------------------------------------------------------------- |
| `enabled`           | `true`  | `false` holds the request back - e.g. until the user has signed in.  |
| `refetchIntervalMs` | off     | Re-fetch on this interval while the component is mounted.            |
| `client`            | context | Use this client instead of the one from `<CommProvider>`.            |

Details worth knowing:

- Params are compared by value, so writing `{ category }` inline is fine - it does not cause re-fetch loops.
- When params change, `data` resets to `undefined` and `loading` becomes `true` until the new data arrives.
  Responses that arrive late for old params are ignored.
- During a `refetch` or an interval re-fetch, the previous `data` stays on screen (no flicker) and
  `loading` stays `false`.
- If a re-fetch fails, `error` is set and the last good `data` is kept.

### Waiting for sign-in

```jsx
function Settings() {
  const comm = useComm();
  const [signedIn, setSignedIn] = useState(comm.getUserId() !== null);
  const { data } = useRoute('userSettings', {}, { enabled: signedIn });
  // ...render a login form that calls comm.signIn(...).then(() => setSignedIn(true))
}
```

### Live data

Simplest: poll from the component.

```jsx
const { data: commands } = useRoute('commands', { deviceId }, { refetchIntervalMs: 5000 });
```

In Electron, when the main process already runs a heartbeat, subscribe to what it pushes instead of
polling a second time:

```jsx
const [commands, setCommands] = useState([]);
useEffect(() => window.comm.on('commands', setCommands), []);   // returns the unsubscribe function
```

## `useComm()`

Returns the client from the nearest `<CommProvider>`, for anything that is not a simple fetch (signing
in, listing files, starting a heartbeat):

```jsx
const comm = useComm();
const onSubmit = () => comm.signIn(email, password);
```

## Environment variables

The project URL and anon key are public values, so they can be in the browser bundle. Name them the way
your build tool expects:

| Tool             | Variable names                                        | Read with                 |
| ---------------- | ----------------------------------------------------- | ------------------------- |
| Vite             | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`         | `import.meta.env.VITE_...` |
| Next.js          | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `process.env.NEXT_PUBLIC_...` |
| Create React App | `REACT_APP_SUPABASE_URL`, `REACT_APP_SUPABASE_ANON_KEY` | `process.env.REACT_APP_...` |

With Next.js, components that use these hooks must be client components (`'use client'`).
