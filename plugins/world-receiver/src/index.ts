import { Bind, Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import { disabled, enableQQ, type Receiver } from "./qq.js";
import { acquire } from "./receiver.js";
import { acquireHooks } from "./hook-host.js";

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
          "由 Penguin Server 托管 World。QQ 订阅默认只读。管理员可逐个会话交给指定消费者回复，接管后该会话原桥停止应答。",
        shortDescription: "Host World locally with opt-in replies to original QQ messages.",
        shortDescriptionZh: "托管模拟接收端或 QQ 订阅，可逐会话开启原消息回复。",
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
      return;
    }
    if (process.env.PENGUIN_WORLD_HOOK !== undefined) {
      try {
        ctx.effect(await acquireHooks(ctx.resources, process.env));
      } catch {
        console.warn("[world-receiver] hook host unavailable; check local cli, project and ports");
      }
    }
  }
}

const plugin: Plugin = { modules: [WorldReceiver] };
export default plugin;
