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

// src/electron-main.ts
var electron_main_exports = {};
__export(electron_main_exports, {
  registerCommIpc: () => registerCommIpc
});
module.exports = __toCommonJS(electron_main_exports);
function registerCommIpc(options) {
  const { ipcMain, client } = options;
  const channel = options.channel ?? "comm-driver";
  const allowAuth = options.allowAuth ?? true;
  const allowed = options.allowedRoutes ? new Set(options.allowedRoutes) : null;
  const checkRoute = (route) => {
    if (typeof route !== "string" || allowed && !allowed.has(route)) {
      throw Object.assign(new Error(`Route "${String(route)}" is not available to renderers`), {
        code: "ROUTE_NOT_FOUND"
      });
    }
    return route;
  };
  const methods = {
    get: (route, params) => client.get(checkRoute(route), params ?? {}),
    list: (route, params, opts) => client.list(checkRoute(route), params ?? {}, opts ?? {}),
    getUser: async () => ({ userId: client.getUserId() })
  };
  if (allowAuth) {
    methods.signIn = async (email, password) => ({ userId: (await client.signIn(email, password)).userId ?? null });
    methods.signOut = () => client.signOut();
  }
  ipcMain.handle(`${channel}:invoke`, async (_event, message) => {
    try {
      const method = typeof message?.method === "string" ? methods[message.method] : void 0;
      if (!method) throw new Error(`Unknown method "${String(message?.method)}"`);
      const data = await method(...Array.isArray(message.args) ? message.args : []);
      return { ok: true, data: data ?? null };
    } catch (err) {
      const e = err;
      return {
        ok: false,
        error: { message: e?.message ?? String(err), code: e?.code ?? "NETWORK_ERROR", status: e?.status, route: e?.route }
      };
    }
  });
  const push = (route, data, target) => {
    const targets = target ? [target] : options.webContents?.getAllWebContents() ?? [];
    for (const wc of targets) {
      if (!wc.isDestroyed?.()) wc.send(`${channel}:data`, { route, data });
    }
  };
  return {
    push,
    forward: (heartbeat, route, params) => heartbeat.watch(route, params, (data) => push(route, data)),
    dispose: () => ipcMain.removeHandler(`${channel}:invoke`)
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  registerCommIpc
});
//# sourceMappingURL=electron-main.cjs.map