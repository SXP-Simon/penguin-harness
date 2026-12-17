import { gateway } from "./gateway.js";
import { accessPolicy, type Channel, type Access, type Change } from "./qq-access.js";
import type { Server } from "node:http";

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
  onAccess?(client: Access): void;
  onPermission?(change: Change): void;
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
  access?(client: Access): void;
  permission?(change: Change): void;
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

export function ownGateway(
  appId: string,
  runtime: Runtime,
  channels: readonly Channel[] = [],
): Receiver {
  return gateway<Parameters<Dial>[0]>(appId, runtime, (current) => {
    const { reset, ...hooks } = accessPolicy(appId, channels, current, runtime);
    return {
      ...hooks,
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
        reset();
        if (current()) runtime.state("ready");
      },
      onError() {
        reset();
        if (current()) runtime.state("interrupted");
      },
      onMessage(event) {
        if (current()) runtime.accept(event);
      },
    };
  });
}
