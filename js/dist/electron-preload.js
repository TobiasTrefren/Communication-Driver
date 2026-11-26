// src/electron-preload.ts
function createRendererApi(ipcRenderer, channel = "comm-driver") {
  const listeners = /* @__PURE__ */ new Map();
  ipcRenderer.on(`${channel}:data`, (_event, message) => {
    for (const callback of [...listeners.get(message?.route) ?? []]) callback(message.data);
  });
  const call = async (method, ...args) => {
    const reply = await ipcRenderer.invoke(`${channel}:invoke`, { method, args });
    if (reply?.ok) return reply.data;
    const info = reply?.error ?? {};
    const error = new Error(`[${info.code ?? "NETWORK_ERROR"}] ${info.message ?? "Request failed"}`);
    throw Object.assign(error, { name: "CommError", code: info.code, status: info.status, route: info.route });
  };
  return {
    get: (route, params) => call("get", route, params),
    list: (route, params, options) => call("list", route, params, options),
    signIn: (email, password) => call("signIn", email, password),
    signOut: () => call("signOut"),
    getUser: () => call("getUser"),
    on: (route, callback) => {
      let set = listeners.get(route);
      if (!set) listeners.set(route, set = /* @__PURE__ */ new Set());
      set.add(callback);
      return () => {
        set.delete(callback);
      };
    }
  };
}
function exposeCommBridge(options) {
  const api = createRendererApi(options.ipcRenderer, options.channel);
  options.contextBridge.exposeInMainWorld(options.apiName ?? "comm", api);
}
export {
  createRendererApi,
  exposeCommBridge
};
//# sourceMappingURL=electron-preload.js.map