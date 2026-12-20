import { Bind, Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import type { Receiver } from "./qq.js";
import type { FeishuReceiver } from "./feishu.js";
import type { TelegramReceiver } from "./telegram.js";
import type { DiscordReceiver } from "./discord.js";
import { disabled, enablePlatforms } from "./platforms.js";
import { acquireHooks } from "./hook-host.js";

// A server component only. A Project installing the module cannot select arbitrary
// code, open a port or turn on collection through chat or Project configuration.
@Component({
  contributes: {
    "QQTransportProvider.receivers": [{ id: "world-receiver.qq", version: 1 }],
    "FeishuSdkProvider.receivers": [{ id: "world-receiver.feishu", version: 1 }],
    "TelegramTransportProvider.receivers": [{ id: "world-receiver.telegram", version: 1 }],
    "PluginLibraryModule.cards": [
      {
        id: "world-receiver.card",
        title: "World Receiver",
        titleZh: "World 接收端",
        descriptionZh:
          "由 Penguin Server 托管 World 和挂载服务。管理员按会话配置 QQ、飞书、Telegram、Discord 范围和发送权限。接管的入站消息只交给一个处理器。",
        shortDescription:
          "Host local World receivers for QQ, Feishu, Telegram, and Discord with scoped delivery.",
        shortDescriptionZh: "按范围接收 QQ、飞书、Telegram、Discord 消息并管理会话挂载。",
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
  @Bind("world-receiver.telegram") telegram!: TelegramReceiver;
  discord!: DiscordReceiver;
  async setup(ctx: ClassCtx) {
    this.receiver = disabled;
    this.feishu = disabled;
    this.telegram = disabled;
    this.discord = disabled;
    let active: Awaited<ReturnType<typeof enablePlatforms>>;
    try {
      active = await enablePlatforms(ctx, process.env);
      if (process.env.PENGUIN_WORLD_HOOK !== undefined)
        ctx.effect(await acquireHooks(ctx.resources, process.env));
      // Publish ownership only once the requesting worker has checked the
      // actual World endpoint. Failed startup leaves the old connector usable.
      if (active) {
        this.receiver = active.worldQQ;
        this.feishu = active.worldFeishu;
        this.telegram = active.worldTelegram;
        this.discord = active.worldDiscord;
      }
    } catch (err) {
      active?.release();
      const code =
        err instanceof Error &&
        /^(incompatible_world_protocol|missing_world_protocol|missing_world_feature|incompatible_hook_worker|hook_start_failed|hook_profile_conflict|untrusted_world_runtime)$/.test(
          err.message,
        )
          ? err.message
          : "startup_failed";
      console.warn("[world-receiver] " + code + "; no platform claimed by this instance");
    }
  }
}

const plugin: Plugin = { modules: [WorldReceiver] };
export default plugin;
