import type { Server } from "node:http";
import { gateway, type Gateway } from "./gateway.js";

type Client = {
  selfOpenId: string;
  send(part: unknown): Promise<void>;
  history?(threadId: string, limit: number): Promise<unknown>;
};
type Observer = {
  owns(event: unknown): boolean;
  onMessage(event: unknown): void;
  onReady(client: Client): void;
  onError(): void;
};
export type FeishuReceiver = Gateway<Observer>;
export type FeishuRuntime = {
  server: Server;
  owns(event: unknown): boolean;
  accept(event: unknown): void;
  state(value: "connecting" | "idle" | "interrupted" | "ready", client?: Client): void;
};

export function ownFeishu(
  appId: string,
  runtime: FeishuRuntime,
  channels: readonly { threadId?: string; history?: boolean; receive?: string }[] = [],
): FeishuReceiver {
  const allowed = new Set<string>();
  for (const c of channels) {
    if (c.history === true && c.receive === "all" && typeof c.threadId === "string")
      allowed.add(c.threadId);
  }
  return gateway<Observer>(appId, runtime, (current) => ({
    owns: (event) => !current() || runtime.owns(event),
    onMessage: (event) => {
      if (current()) runtime.accept(event);
    },
    onReady(client) {
      if (current())
        runtime.state("ready", {
          selfOpenId: client.selfOpenId,
          ...(client.history && allowed.size
            ? {
                async history(threadId: string, limit: number) {
                  if (!current()) throw Error("receiver_stopped");
                  if (
                    !allowed.has(threadId) ||
                    !Number.isSafeInteger(limit) ||
                    limit < 1 ||
                    limit > 50
                  )
                    throw Error("history_denied");
                  const data = await client.history!(threadId, limit);
                  if (!current()) throw Error("receiver_stopped");
                  return data;
                },
              }
            : {}),
          async send(part) {
            if (!current()) throw Error("receiver_stopped");
            await client.send(part);
          },
        });
    },
    onError() {
      if (current()) runtime.state("interrupted");
    },
  }));
}
