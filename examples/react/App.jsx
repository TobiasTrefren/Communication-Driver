// React usage (Vite, Next.js client components, Create React App...).
import { createClient } from 'communication-driver';
import { CommProvider, useComm, useRoute } from 'communication-driver/react';
import { useState } from 'react';

import routes from '../../routes.example.json';

// Create the client once, outside of any component.
const comm = createClient({
  url: import.meta.env.VITE_SUPABASE_URL,
  anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  routes,
});

// Inside Electron, use the bridge from the preload script instead:
//   <CommProvider client={window.comm}>

export default function App() {
  return (
    <CommProvider client={comm}>
      <Products />
      <Settings />
    </CommProvider>
  );
}

function Products() {
  const [category, setCategory] = useState('hardware');
  // Re-fetches automatically when `category` changes.
  const { data, error, loading, refetch } = useRoute('products', { category });

  return (
    <section>
      <select value={category} onChange={(e) => setCategory(e.target.value)}>
        <option value="hardware">Hardware</option>
        <option value="software">Software</option>
      </select>
      <button onClick={refetch}>Reload</button>
      {loading && <p>Loading...</p>}
      {error && <p>Failed: {error.message}</p>}
      <ul>{data?.map((p) => <li key={p.id}>{p.name} - {p.price}</li>)}</ul>
    </section>
  );
}

function Settings() {
  const client = useComm();
  const [signedIn, setSignedIn] = useState(client.getUserId() !== null);
  // `enabled` holds the request back until the user is signed in.
  const { data } = useRoute('userSettings', {}, { enabled: signedIn });

  if (!signedIn) {
    const signIn = async () => {
      await client.signIn('test@example.com', 'password123');
      setSignedIn(true);
    };
    return <button onClick={signIn}>Sign in</button>;
  }
  return <pre>{JSON.stringify(data, null, 2)}</pre>;
}
