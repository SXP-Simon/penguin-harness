import type { Server } from "node:http";
import { gateway, type Gateway } from "./gateway.js";

export type DiscordSendPart = {
  channelId: string;
  text: string;
  replyToMessageId?: string;
  threadId?: string;
};
export type DiscordClient = {
  selfId: string;
  selfUsername?: string;
  messageContentIntent?: boolean;
  send(part: DiscordSendPart): Promise<void>;
  deferInteraction?(interactionId: string, token: string): Promise<void>;
  history?(channelId: string, limit: number): Promise<unknown>;
};
export type DiscordObserver = {
  owns(event: unknown): boolean;
  onMessage(event: unknown): void;
  onReady(client: DiscordClient): void;
  onError(): void;
};
export type DiscordReceiver = Gateway<DiscordObserver>;
export type DiscordRuntime = {
  server: Server;
  owns(event: unknown): boolean;
  accept(event: unknown): void;
  state(value: "connecting" | "idle" | "interrupted" | "ready", client?: DiscordClient): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function ownDiscord(
  applicationId: string,
  runtime: DiscordRuntime,
  channels: readonly {
    channelId?: string;
    threadId?: string;
    history?: boolean;
    receive?: string;
  }[] = [],
): DiscordReceiver {
  const allowedHistory = new Set<string>();
  for (const c of channels) {
    if (c.history !== true || c.receive !== "all") continue;
    // A thread scope only authorizes reading that specific thread channel ID, never its parent channel.
    const target = typeof c.threadId === "string" && c.threadId !== "" ? c.threadId : c.channelId;
    if (typeof target === "string" && target !== "") allowedHistory.add(target);
  }
  return gateway<DiscordObserver>(applicationId, runtime, (current) => ({
    owns: (event) => !current() || (isRecord(event) && runtime.owns(event)),
    onMessage: (event) => {
      if (current() && isRecord(event)) runtime.accept(event);
    },
    onReady(client) {
      if (!current()) return;
      runtime.state("ready", {
        selfId: client.selfId,
        ...(client.selfUsername !== undefined ? { selfUsername: client.selfUsername } : {}),
        ...(typeof client.messageContentIntent === "boolean"
          ? { messageContentIntent: client.messageContentIntent }
          : {}),
        ...(client.deferInteraction
          ? {
              async deferInteraction(interactionId: string, token: string) {
                if (!current()) throw Error("receiver_stopped");
                await client.deferInteraction!(interactionId, token);
              },
            }
          : {}),
        ...(client.history && allowedHistory.size
          ? {
              async history(channelId: string, limit: number) {
                if (!current()) throw Error("receiver_stopped");
                if (
                  !allowedHistory.has(channelId) ||
                  !Number.isSafeInteger(limit) ||
                  limit < 1 ||
                  limit > 50
                ) {
                  throw Error("history_denied");
                }
                const data = await client.history!(channelId, limit);
                if (!current()) throw Error("receiver_stopped");
                return data;
              },
            }
          : {}),
        async send(part) {
          if (!current()) throw Error("receiver_stopped");
          if (!isRecord(part)) throw Error("invalid_discord_part");
          await client.send(part);
        },
      });
    },
    onError() {
      if (current()) runtime.state("interrupted");
    },
  }));
}
