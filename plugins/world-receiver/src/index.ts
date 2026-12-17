import { Bind, Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import type { Receiver } from "./qq.js";
import type { FeishuReceiver } from "./feishu.js";
import { disabled, enablePlatforms } from "./platforms.js";
import { acquireHooks } from "./hook-host.js";

// A server component only. A Project installing the module cannot select arbitrary
// code, open a port or turn on collection through chat or Project configuration.
@Component({
  contributes: {
    "QQTransportProvider.receivers": [{ id: "world-receiver.qq", version: 1 }],
    "FeishuSdkProvider.receivers": [{ id: "world-receiver.feishu", version: 1 }],
    "PluginLibraryModule.cards": [
      {
        id: "world-receiver.card",
        title: "World Receiver",
        titleZh: "World 接收端",
        descriptionZh:
          "由 Penguin Server 托管 World 和挂载服务。管理员按会话配置 QQ、飞书话题和发送权限。接管的入站消息只交给一个处理器。",
        shortDescription: "Host local World receivers for QQ and Feishu with scoped delivery.",
        shortDescriptionZh: "按范围接收 QQ、飞书消息并管理会话挂载。",
        category: "office-productivity",
        preinstall: false,
        preinstallExistingProjects: false,
      },
    ],
  },
})
export class WorldReceiver {
  @Bind("world-receiver.qq") receiver!: Receiver;
  @Bind("world-receiver.feishu") feishu!: FeishuReceiver;
  async setup(ctx: ClassCtx) {
    this.receiver = disabled;
    this.feishu = disabled;
    try {
      const active = await enablePlatforms(ctx, process.env);
      if (active) {
        this.receiver = active.worldQQ;
        this.feishu = active.worldFeishu;
      }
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
