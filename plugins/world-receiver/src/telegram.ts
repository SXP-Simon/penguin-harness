import type { Server } from "node:http";
import { gateway, type Gateway } from "./gateway.js";

export type TelegramSendPart = {
  chatId: string;
  text: string;
  replyToMessageId?: string;
  threadId?: string;
  parseMode?: string;
};
export type TelegramClient = {
  selfId: string;
  selfUsername?: string;
  send(part: TelegramSendPart): Promise<void>;
};
export type TelegramObserver = {
  owns(event: unknown): boolean;
  onMessage(event: unknown): void;
  onReady(client: TelegramClient): void;
  onError(): void;
};
export type TelegramReceiver = Gateway<TelegramObserver>;
export type TelegramRuntime = {
  server: Server;
  owns(event: unknown): boolean;
  accept(event: unknown): void;
  state(value: "connecting" | "idle" | "interrupted" | "ready", client?: TelegramClient): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function ownTelegram(botId: string, runtime: TelegramRuntime): TelegramReceiver {
  return gateway<TelegramObserver>(botId, runtime, (current) => ({
    owns: (event) => !current() || (isRecord(event) && runtime.owns(event)),
    onMessage: (event) => {
      if (current() && isRecord(event)) runtime.accept(event);
    },
    onReady(client) {
      if (!current()) return;
      runtime.state("ready", {
        selfId: client.selfId,
        ...(client.selfUsername !== undefined ? { selfUsername: client.selfUsername } : {}),
        async send(part) {
          if (!current()) throw Error("receiver_stopped");
          if (!isRecord(part)) throw Error("invalid_telegram_part");
          await client.send(part);
        },
      });
    },
    onError() {
      if (current()) runtime.state("interrupted");
    },
  }));
}
