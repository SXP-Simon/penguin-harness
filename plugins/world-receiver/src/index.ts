import { Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import { acquire } from "./receiver.js";

// A server component only. A Project installing the module cannot select arbitrary
// code, open a port or turn on collection through chat or Project configuration.
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "world-receiver.card",
        title: "World Receiver",
        titleZh: "World 接收端演练",
        descriptionZh:
          "由 Penguin Server 托管本机 World 模拟接收端。需管理员另行配置运行时并显式启用，不连接真实账号。",
        shortDescription: "Host a local World demo receiver while the server runs.",
        shortDescriptionZh: "让模拟接收端随服务器运行。",
        category: "office-productivity",
        preinstall: false,
        preinstallExistingProjects: false,
      },
    ],
  },
})
export class WorldReceiver {
  async setup(ctx: ClassCtx) {
    if (process.env.PENGUIN_WORLD_DEMO !== "1") return;
    try {
      ctx.effect(await acquire(ctx.resources, process.env));
    } catch {
      // The rest of the platform must boot even when this optional receiver cannot.
      console.warn("[world-receiver] demo unavailable; check local module, token and port");
    }
  }
}

const plugin: Plugin = { modules: [WorldReceiver] };
export default plugin;
