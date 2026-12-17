import type { Server } from "node:http";
import { gateway, type Gateway } from "./gateway.js";

type Client = { selfOpenId: string; send(part: unknown): Promise<void> };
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

export function ownFeishu(appId: string, runtime: FeishuRuntime): FeishuReceiver {
  return gateway<Observer>(appId, runtime, (current) => ({
    owns: (event) => !current() || runtime.owns(event),
    onMessage: (event) => {
      if (current()) runtime.accept(event);
    },
    onReady(client) {
      if (current())
        runtime.state("ready", {
          selfOpenId: client.selfOpenId,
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
