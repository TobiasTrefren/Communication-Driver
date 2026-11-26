import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

/**
 * Anything with a `get(route, params)` method: a CommClient, or the
 * `window.comm` bridge exposed by the Electron preload helper.
 */
export interface RouteGetter {
  get(route: string, params?: Record<string, unknown>): Promise<any>;
}

const CommContext = createContext<RouteGetter | null>(null);

export interface CommProviderProps {
  client: RouteGetter;
  children?: ReactNode;
}

/** Makes a client available to `useComm()` / `useRoute()` below it. */
export function CommProvider({ client, children }: CommProviderProps) {
  return createElement(CommContext.Provider, { value: client }, children);
}

/** Returns the client given to the nearest `<CommProvider>`. */
export function useComm<T extends RouteGetter = RouteGetter>(): T {
  const client = useContext(CommContext);
  if (!client) throw new Error('useComm: wrap your app in <CommProvider client={...}>');
  return client as T;
}

export interface UseRouteOptions {
  /** Set false to hold off fetching (e.g. until the user is signed in). Default true. */
  enabled?: boolean;
  /** Re-fetch on this interval while mounted. */
  refetchIntervalMs?: number;
  /** Use this client instead of the one from context. */
  client?: RouteGetter;
}

export interface UseRouteResult<T> {
  data: T | undefined;
  error: Error | null;
  /** True until the first result (or error) for the current route + params arrives. */
  loading: boolean;
  /** Fetch again now. */
  refetch: () => Promise<void>;
}

/** Fetches a route and re-fetches whenever the route name or params change. */
export function useRoute<T = unknown>(
  route: string,
  params?: Record<string, unknown>,
  options: UseRouteOptions = {},
): UseRouteResult<T> {
  const contextClient = useContext(CommContext);
  const client = options.client ?? contextClient;
  if (!client) throw new Error('useRoute: wrap your app in <CommProvider> or pass options.client');

  const enabled = options.enabled ?? true;
  const paramsKey = JSON.stringify(params ?? {});
  const [state, setState] = useState<{ data: T | undefined; error: Error | null; loading: boolean }>({
    data: undefined,
    error: null,
    loading: enabled,
  });
  const latestRequest = useRef(0);

  const run = useCallback(async () => {
    const id = ++latestRequest.current;
    try {
      const data = (await client.get(route, JSON.parse(paramsKey))) as T;
      if (id === latestRequest.current) setState({ data, error: null, loading: false });
    } catch (err) {
      if (id === latestRequest.current) {
        setState((prev) => ({ data: prev.data, error: err as Error, loading: false }));
      }
    }
  }, [client, route, paramsKey]);

  useEffect(() => {
    if (!enabled) {
      setState((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      return;
    }
    setState({ data: undefined, error: null, loading: true });
    void run();
    const interval = options.refetchIntervalMs;
    const timer = interval && interval > 0 ? setInterval(() => void run(), interval) : null;
    return () => {
      latestRequest.current++; // ignore responses that arrive after unmount / change
      if (timer) clearInterval(timer);
    };
  }, [run, enabled, options.refetchIntervalMs]);

  return { ...state, refetch: run };
}
