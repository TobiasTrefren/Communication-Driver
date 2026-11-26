// src/react.ts
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState
} from "react";
var CommContext = createContext(null);
function CommProvider({ client, children }) {
  return createElement(CommContext.Provider, { value: client }, children);
}
function useComm() {
  const client = useContext(CommContext);
  if (!client) throw new Error("useComm: wrap your app in <CommProvider client={...}>");
  return client;
}
function useRoute(route, params, options = {}) {
  const contextClient = useContext(CommContext);
  const client = options.client ?? contextClient;
  if (!client) throw new Error("useRoute: wrap your app in <CommProvider> or pass options.client");
  const enabled = options.enabled ?? true;
  const paramsKey = JSON.stringify(params ?? {});
  const [state, setState] = useState({
    data: void 0,
    error: null,
    loading: enabled
  });
  const latestRequest = useRef(0);
  const run = useCallback(async () => {
    const id = ++latestRequest.current;
    try {
      const data = await client.get(route, JSON.parse(paramsKey));
      if (id === latestRequest.current) setState({ data, error: null, loading: false });
    } catch (err) {
      if (id === latestRequest.current) {
        setState((prev) => ({ data: prev.data, error: err, loading: false }));
      }
    }
  }, [client, route, paramsKey]);
  useEffect(() => {
    if (!enabled) {
      setState((prev) => prev.loading ? { ...prev, loading: false } : prev);
      return;
    }
    setState({ data: void 0, error: null, loading: true });
    void run();
    const interval = options.refetchIntervalMs;
    const timer = interval && interval > 0 ? setInterval(() => void run(), interval) : null;
    return () => {
      latestRequest.current++;
      if (timer) clearInterval(timer);
    };
  }, [run, enabled, options.refetchIntervalMs]);
  return { ...state, refetch: run };
}
export {
  CommProvider,
  useComm,
  useRoute
};
//# sourceMappingURL=react.js.map