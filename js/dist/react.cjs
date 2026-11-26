"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/react.ts
var react_exports = {};
__export(react_exports, {
  CommProvider: () => CommProvider,
  useComm: () => useComm,
  useRoute: () => useRoute
});
module.exports = __toCommonJS(react_exports);
var import_react = require("react");
var CommContext = (0, import_react.createContext)(null);
function CommProvider({ client, children }) {
  return (0, import_react.createElement)(CommContext.Provider, { value: client }, children);
}
function useComm() {
  const client = (0, import_react.useContext)(CommContext);
  if (!client) throw new Error("useComm: wrap your app in <CommProvider client={...}>");
  return client;
}
function useRoute(route, params, options = {}) {
  const contextClient = (0, import_react.useContext)(CommContext);
  const client = options.client ?? contextClient;
  if (!client) throw new Error("useRoute: wrap your app in <CommProvider> or pass options.client");
  const enabled = options.enabled ?? true;
  const paramsKey = JSON.stringify(params ?? {});
  const [state, setState] = (0, import_react.useState)({
    data: void 0,
    error: null,
    loading: enabled
  });
  const latestRequest = (0, import_react.useRef)(0);
  const run = (0, import_react.useCallback)(async () => {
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
  (0, import_react.useEffect)(() => {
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
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  CommProvider,
  useComm,
  useRoute
});
//# sourceMappingURL=react.cjs.map