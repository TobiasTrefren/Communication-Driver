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

// src/electron-preload.ts
var electron_preload_exports = {};
__export(electron_preload_exports, {
  createRendererApi: () => createRendererApi,
  exposeCommBridge: () => exposeCommBridge
});
module.exports = __toCommonJS(electron_preload_exports);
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
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createRendererApi,
  exposeCommBridge
});
//# sourceMappingURL=electron-preload.cjs.map