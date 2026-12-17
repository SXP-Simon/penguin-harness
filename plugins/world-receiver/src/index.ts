import { Bind, Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import { disabled, enableQQ, type Receiver } from "./qq.js";
import { acquire } from "./receiver.js";

// A server component only. A Project installing the module cannot select arbitrary
// code, open a port or turn on collection through chat or Project configuration.
@Component({
  contributes: {
    "QQTransportProvider.receivers": [{ id: "world-receiver.qq", version: 1 }],
    "PluginLibraryModule.cards": [
      {
        id: "world-receiver.card",
        title: "World Receiver",
        titleZh: "World 接收端",
        descriptionZh:
          "由 Penguin Server 托管 World。管理员可启用离线演练，或指定一个 QQ 账号和会话范围供本机只读订阅。",
        shortDescription: "Host World locally for simulations or scoped QQ subscriptions.",
        shortDescriptionZh: "托管模拟接收端或指定范围的 QQ 只读订阅。",
        category: "office-productivity",
        preinstall: false,
        preinstallExistingProjects: false,
      },
    ],
  },
})
export class WorldReceiver {
  @Bind("world-receiver.qq") receiver!: Receiver;
  async setup(ctx: ClassCtx) {
    this.receiver = disabled;
    try {
      const config = process.env.PENGUIN_WORLD_QQ;
      if (config !== undefined) this.receiver = await enableQQ(ctx, process.env, config);
      else if (process.env.PENGUIN_WORLD_DEMO === "1")
        ctx.effect(await acquire(ctx.resources, process.env));
    } catch {
      // The rest of the platform must boot even when this optional receiver cannot.
      console.warn(
        "[world-receiver] unavailable; check mode, local module, account scope, token and port",
      );
    }
  }
}

const plugin: Plugin = { modules: [WorldReceiver] };
export default plugin;
