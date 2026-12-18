import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { ClassCtx } from "@prismshadow/penguin-core/plugin";
import { ownGateway, type Receiver, type Runtime } from "./qq.js";
import { ownFeishu, type FeishuReceiver, type FeishuRuntime } from "./feishu.js";
import { ownTelegram, type TelegramReceiver, type TelegramRuntime } from "./telegram.js";
import { ownDiscord, type DiscordReceiver, type DiscordRuntime } from "./discord.js";
import type { Channel } from "./qq-access.js";
import { loadRuntime, runtimeFactory } from "./runtime.js";
import { acquire } from "./receiver.js";

export const disabled = {
  accepts: () => false,
  async open(): Promise<never> {
    throw Error("receiver_disabled");
  },
};
type Bindings = {
  worldQQ: Receiver;
  worldFeishu: FeishuReceiver;
  worldTelegram: TelegramReceiver;
  worldDiscord: DiscordReceiver;
};

const FORBIDDEN_SECRET_KEYS = ["appSecret", "botToken", "token"] as const;

function hasForbiddenSecret(c: Record<string, unknown>) {
  return FORBIDDEN_SECRET_KEYS.some((key) => Object.hasOwn(c, key));
}

function config(raw: string | undefined, idKey: "appId" | "botId" | "applicationId", idRe: RegExp) {
  if (raw === undefined) return;
  const c = JSON.parse(raw);
  if (
    !c ||
    typeof c !== "object" ||
    Array.isArray(c) ||
    typeof c[idKey] !== "string" ||
    !idRe.test(c[idKey]) ||
    !Array.isArray(c.channels) ||
    hasForbiddenSecret(c)
  )
    throw Error("invalid_config");
  if (
    idKey === "applicationId" &&
    c.guildId !== undefined &&
    (typeof c.guildId !== "string" || !/^\d{1,32}$/.test(c.guildId))
  )
    throw Error("invalid_config");
  return c;
}

export async function enablePlatforms(
  ctx: ClassCtx,
  env: NodeJS.ProcessEnv,
  load: typeof loadRuntime = loadRuntime,
) {
  const qq = config(env.PENGUIN_WORLD_QQ, "appId", /^\d{1,32}$/);
  const fs = config(env.PENGUIN_WORLD_FEISHU, "appId", /^[a-zA-Z0-9_-]{1,128}$/);
  const tg = config(env.PENGUIN_WORLD_TELEGRAM, "botId", /^\d{1,32}$/);
  const dc = config(env.PENGUIN_WORLD_DISCORD, "applicationId", /^\d{1,32}$/);
  const activeCount = [qq, fs, tg, dc].filter(Boolean).length;
  if (!activeCount) {
    if (env.PENGUIN_WORLD_DEMO === "1") {
      const release = await acquire(ctx.resources, env);
      ctx.effect(release);
      return {
        worldQQ: disabled,
        worldFeishu: disabled,
        worldTelegram: disabled,
        worldDiscord: disabled,
        release,
      };
    }
    return;
  }
  if (env.PENGUIN_WORLD_DEMO === "1") throw Error("mode_conflict");
  const profile = createHash("sha256")
    .update(JSON.stringify([qq, fs, tg, dc]))
    .digest("hex");
  const release = await acquire(
    ctx.resources,
    env,
    async () => {
      const required = ["scopes", "inbox.lease", "origin.reply"];
      if (qq) {
        required.push("qq.receiver");
        if (qq.channels.some((c: Channel) => c.permissions || c.send))
          required.push("qq.permissions");
        if (qq.channels.some((c: Channel) => c.sendMedia)) required.push("qq.media");
      }
      if (fs) required.push("feishu.receiver");
      if (tg) required.push("telegram.receiver");
      if (dc) required.push("discord.receiver");
      if (activeCount > 1) required.push("hub");
      const api = await load(required);
      const qqFactory = qq
        ? runtimeFactory<(token: string, cfg: unknown) => Runtime>(api, "qqReceiver")
        : undefined;
      const fsFactory = fs
        ? runtimeFactory<(token: string, cfg: unknown) => FeishuRuntime>(api, "feishuReceiver")
        : undefined;
      const tgFactory = tg
        ? runtimeFactory<(token: string, cfg: unknown) => TelegramRuntime>(api, "telegramReceiver")
        : undefined;
      const dcFactory = dc
        ? runtimeFactory<(token: string, cfg: unknown) => DiscordRuntime>(api, "discordReceiver")
        : undefined;
      const hubFactory =
        activeCount > 1
          ? runtimeFactory<(token: string, runtimes: unknown[]) => Server>(api, "hub")
          : undefined;
      return (token: string) => {
        const q: Runtime | undefined = qqFactory ? qqFactory(token, qq) : undefined;
        const f: FeishuRuntime | undefined = fsFactory ? fsFactory(token, fs) : undefined;
        const t: TelegramRuntime | undefined = tgFactory ? tgFactory(token, tg) : undefined;
        const d: DiscordRuntime | undefined = dcFactory ? dcFactory(token, dc) : undefined;
        const runtimes = [q, f, t, d].filter(
          (r): r is Runtime | FeishuRuntime | TelegramRuntime | DiscordRuntime => r !== undefined,
        );
        const server: Server =
          hubFactory && runtimes.length > 1 ? hubFactory(token, runtimes) : runtimes[0]!.server;
        return Object.assign(server, {
          worldQQ: q ? ownGateway(qq.appId, q, qq.channels) : disabled,
          worldFeishu: f ? ownFeishu(fs.appId, f, fs.channels) : disabled,
          worldTelegram: t ? ownTelegram(tg.botId, t) : disabled,
          worldDiscord: d ? ownDiscord(dc.applicationId, d, dc.channels) : disabled,
        });
      };
    },
    profile,
  );
  ctx.effect(release);
  const { worldQQ, worldFeishu, worldTelegram, worldDiscord } = release.server as Server & Bindings;
  return { worldQQ, worldFeishu, worldTelegram, worldDiscord, release };
}
