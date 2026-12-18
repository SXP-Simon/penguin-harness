import type { Server } from "node:http";
import { gateway, type Gateway } from "./gateway.js";

type Client = {
  selfOpenId: string;
  send(part: unknown): Promise<void>;
  history?(threadId: string, limit: number): Promise<unknown>;
};
export type FeishuDiagnostic = {
  kind: "text" | "non_text" | "malformed";
  messageType: string;
  supportedByWorldText: boolean;
  reason?: string;
  chatId?: string;
  messageId?: string;
  hasThreadId: boolean;
  hasRootId: boolean;
  hasParentId: boolean;
  media?: Record<string, unknown>;
};
type Observer = {
  owns(event: unknown): boolean;
  onMessage(event: unknown): void;
  onDiagnostic?(diagnostic: FeishuDiagnostic, event?: unknown): void;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function ownFeishu(
  appId: string,
  runtime: FeishuRuntime,
  channels: readonly { threadId?: string; history?: boolean; receive?: string }[] = [],
  onDiagnostic?: (diagnostic: FeishuDiagnostic, event?: unknown) => void,
): FeishuReceiver {
  const allowed = new Set<string>();
  for (const c of channels) {
    if (c.history === true && c.receive === "all" && typeof c.threadId === "string")
      allowed.add(c.threadId);
  }
  const report = (diagnostic: FeishuDiagnostic, event?: unknown) => {
    try {
      onDiagnostic?.(diagnostic, event);
    } catch {
      // Never let a diagnostic listener disrupt inbound routing.
    }
  };
  return gateway<Observer>(appId, runtime, (current) => ({
    owns: (event) => {
      if (!current()) return true;
      if (!isRecord(event)) return false;
      try {
        return runtime.owns(event);
      } catch {
        report(
          {
            kind: "malformed",
            messageType: typeof event.messageType === "string" ? event.messageType : "",
            supportedByWorldText: false,
            reason: "runtime_owns_failed",
            hasThreadId: typeof event.threadId === "string" && event.threadId.trim() !== "",
            hasRootId: typeof event.rootId === "string" && event.rootId.trim() !== "",
            hasParentId: typeof event.parentId === "string" && event.parentId.trim() !== "",
          },
          event,
        );
        return false;
      }
    },
    onMessage: (event) => {
      if (!current() || !isRecord(event)) return;
      try {
        runtime.accept(event);
      } catch {
        report(
          {
            kind: "malformed",
            messageType: typeof event.messageType === "string" ? event.messageType : "",
            supportedByWorldText: false,
            reason: "runtime_accept_failed",
            hasThreadId: typeof event.threadId === "string" && event.threadId.trim() !== "",
            hasRootId: typeof event.rootId === "string" && event.rootId.trim() !== "",
            hasParentId: typeof event.parentId === "string" && event.parentId.trim() !== "",
          },
          event,
        );
      }
    },
    onDiagnostic(diagnostic, event) {
      if (current()) report(diagnostic, event);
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
            if (!isRecord(part)) throw Error("invalid_feishu_part");
            await client.send(part);
          },
        });
    },
    onError() {
      if (current()) runtime.state("interrupted");
    },
  }));
}
