import { gateway } from "./gateway.js";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { ClassCtx } from "@prismshadow/penguin-core/plugin";
import { acquire } from "./receiver.js";

type Inbound = {
  original?: true;
  media?: string[];
  full?: boolean;
  mentioned?: boolean;
  kind: "group" | "c2c";
  openid: string;
  messageId: string;
  senderOpenid?: string;
  content: string;
};
type Connection = { close(): void };
type Dial = (observer: {
  receivesGroup(openid: string, mentioned?: boolean): boolean;
  owns(event: Inbound): boolean;
  onOwned(
    event: Inbound,
    reply: (text: string) => Promise<void>,
    read?: () => Promise<string[]>,
  ): void;
  onMedia(event: Inbound, read: () => Promise<string[]>): void;
  onMessage(event: Inbound): void;
  onReady(): void;
  onError(): void;
}) => Promise<Connection>;
export type Receiver = {
  accepts(id: string): boolean;
  open(id: string, dial: Dial): Promise<Connection>;
};
export type Runtime = {
  receivesGroup?(openid: string, mentioned?: boolean): boolean;
  server: Server;
  owns?(event: Inbound): boolean;
  accept(
    event: Inbound,
    reply?: (text: string) => Promise<void>,
    read?: () => Promise<string[]>,
  ): void;
  state(value: "idle" | "ready" | "connecting" | "interrupted"): void;
};

export const disabled: Receiver = {
  accepts: () => false,
  async open() {
    throw Error("receiver_disabled");
  },
};

export function ownGateway(appId: string, runtime: Runtime): Receiver {
  return gateway<Parameters<Dial>[0]>(appId, runtime, (current) => ({
    receivesGroup: (openid, mentioned) =>
      current() && runtime.receivesGroup?.(openid, mentioned) === true,
    owns(event) {
      return !current() || runtime.owns?.(event) === true;
    },
    onMedia(event, read) {
      if (current()) runtime.accept(event, undefined, read);
    },
    onOwned(event, reply, read) {
      if (current())
        runtime.accept(
          event,
          async (text) => {
            if (!current()) throw Error("receiver_stopped");
            await reply(text);
          },
          read,
        );
    },
    onReady() {
      if (current()) runtime.state("ready");
    },
    onError() {
      if (current()) runtime.state("interrupted");
    },
    onMessage(event) {
      if (current()) runtime.accept(event);
    },
  }));
}

type ReceiverServer = Server & { worldQQ: Receiver };

export async function enableQQ(ctx: ClassCtx, env: NodeJS.ProcessEnv, config: string) {
  if (env.PENGUIN_WORLD_DEMO === "1") throw Error("mode_conflict");
  const { appId, channels, alias } = JSON.parse(config);
  if (typeof appId !== "string" || !/^\d{1,32}$/.test(appId) || !Array.isArray(channels))
    throw Error("invalid_config");
  const profile = createHash("sha256").update(config).digest("hex");
  const release = await acquire(
    ctx.resources,
    env,
    async () => {
      const entry = new URL("../local-world/qq-receiver.mjs", import.meta.url);
      const { qqReceiver } = await import(entry.href);
      return (token: string) => {
        const runtime: Runtime = qqReceiver(token, { appId, channels, alias });
        return Object.assign(runtime.server, { worldQQ: ownGateway(appId, runtime) });
      };
    },
    profile,
  );
  ctx.effect(release);
  return (release.server as ReceiverServer).worldQQ;
}
