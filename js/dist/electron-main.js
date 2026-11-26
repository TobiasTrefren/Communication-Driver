// src/electron-main.ts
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
export {
  registerCommIpc
};
//# sourceMappingURL=electron-main.js.map