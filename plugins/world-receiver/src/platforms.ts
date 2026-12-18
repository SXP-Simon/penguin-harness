import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { ClassCtx } from "@prismshadow/penguin-core/plugin";
import { ownGateway, type Receiver, type Runtime } from "./qq.js";
import { ownFeishu, type FeishuReceiver, type FeishuRuntime } from "./feishu.js";
import type { Channel } from "./qq-access.js";
import { loadRuntime } from "./runtime.js";
import { acquire } from "./receiver.js";

export const disabled = {
  accepts: () => false,
  async open(): Promise<never> {
    throw Error("receiver_disabled");
  },
};
type Bindings = { worldQQ: Receiver; worldFeishu: FeishuReceiver };

function config(raw: string | undefined, app: RegExp) {
  if (raw === undefined) return;
  const c = JSON.parse(raw);
  if (
    typeof c.appId !== "string" ||
    !app.test(c.appId) ||
    !Array.isArray(c.channels) ||
    Object.hasOwn(c, "appSecret")
  )
    throw Error("invalid_config");
  return c;
}

export async function enablePlatforms(ctx: ClassCtx, env: NodeJS.ProcessEnv) {
  const qq = config(env.PENGUIN_WORLD_QQ, /^\d{1,32}$/);
  const fs = config(env.PENGUIN_WORLD_FEISHU, /^[a-zA-Z0-9_-]{1,128}$/);
  if (!qq && !fs) {
    if (env.PENGUIN_WORLD_DEMO === "1") {
      const release = await acquire(ctx.resources, env);
      ctx.effect(release);
      return { worldQQ: disabled, worldFeishu: disabled, release };
    }
    return;
  }
  if (env.PENGUIN_WORLD_DEMO === "1") throw Error("mode_conflict");
  const profile = createHash("sha256")
    .update(JSON.stringify([qq, fs]))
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
      if (qq && fs) required.push("hub");
      const { qqReceiver: qqFactory, feishuReceiver: fsFactory, hub } = await loadRuntime(required);
      return (token: string) => {
        const q: Runtime | undefined = qq ? qqFactory(token, qq) : undefined;
        const f: FeishuRuntime | undefined = fs ? fsFactory(token, fs) : undefined;
        const server: Server = q && f ? hub(token, [q, f]) : (q ?? f)!.server;
        return Object.assign(server, {
          worldQQ: q ? ownGateway(qq.appId, q, qq.channels) : disabled,
          worldFeishu: f ? ownFeishu(fs.appId, f, fs.channels) : disabled,
        });
      };
    },
    profile,
  );
  ctx.effect(release);
  const { worldQQ, worldFeishu } = release.server as Server & Bindings;
  return { worldQQ, worldFeishu, release };
}
