import { feishuCardOf } from "./feishu-card.js";
import { feishuPostOf } from "./feishu-post.js";
import type {
  FeishuApiClient,
  FeishuConnection,
  FeishuInboundEvent,
  FeishuMention,
  FeishuSdk,
} from "./feishu-sdk.js";

type Part =
  | { messageId: string; reaction: string }
  | ({ text: string; markdown: boolean; idempotencyKey: string } & (
      | { chatId: string; messageId?: never; thread?: never }
      | { messageId: string; thread: boolean; chatId?: never }
    ));

export interface FeishuInboundDiagnostic {
  kind: "text" | "non_text" | "malformed";
  messageType: string;
  supportedByWorldText: boolean;
  reason?: string;
  chatId?: string;
  messageId?: string;
  hasThreadId: boolean;
  hasRootId: boolean;
  hasParentId: boolean;
  media?: {
    imageKey?: string;
    fileKey?: string;
    fileName?: string;
    audioKey?: string;
    imageCount?: number;
    fileCount?: number;
    omitted?: string[];
    hasCardTitle?: boolean;
  };
}

export type FeishuObserver = {
  owns(event: FeishuInboundEvent): boolean;
  onMessage(event: FeishuInboundEvent): void | Promise<void>;
  onDiagnostic?(diagnostic: FeishuInboundDiagnostic, event?: FeishuInboundEvent): void;
  onReady(client: {
    selfOpenId: string;
    send(part: Part): Promise<void>;
    history?(threadId: string, limit: number): Promise<unknown>;
  }): void;
  onError(): void;
};
export interface FeishuGatewayReceiver {
  accepts(appId: string): boolean;
  open(
    appId: string,
    dial: (observer: FeishuObserver) => Promise<FeishuConnection>,
  ): Promise<FeishuConnection>;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a live Feishu inbound event while tolerating missing optional fields
 * and preserving `threadId`, `rootId`, and `parentId` metadata intact.
 */
export function normalizeFeishuInboundEvent(raw: unknown): FeishuInboundEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const chatId = nonEmptyString(src.chatId);
  const messageId = nonEmptyString(src.messageId);
  if (!chatId || !messageId) return null;

  const appId = nonEmptyString(src.appId);
  const tenantKey = nonEmptyString(src.tenantKey);
  const senderType = nonEmptyString(src.senderType);
  const threadId = nonEmptyString(src.threadId);
  const rootId = nonEmptyString(src.rootId);
  const parentId = nonEmptyString(src.parentId);
  const senderId = nonEmptyString(src.senderId);
  const senderName = nonEmptyString(src.senderName);
  const chatType = typeof src.chatType === "string" ? src.chatType : "";
  const messageType = typeof src.messageType === "string" ? src.messageType : "";
  const content = typeof src.content === "string" ? src.content : "";

  let mentions: FeishuMention[] | undefined;
  if (Array.isArray(src.mentions)) {
    mentions = src.mentions
      .filter(
        (m): m is Record<string, unknown> =>
          m !== null && typeof m === "object" && typeof (m as Record<string, unknown>).key === "string" && typeof (m as Record<string, unknown>).name === "string",
      )
      .map((m) => {
        const openId = nonEmptyString(m.openId);
        return {
          key: m.key as string,
          name: m.name as string,
          ...(openId !== undefined ? { openId } : {}),
        };
      });
  }

  return {
    ...(appId !== undefined ? { appId } : {}),
    ...(tenantKey !== undefined ? { tenantKey } : {}),
    ...(senderType !== undefined ? { senderType } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(rootId !== undefined ? { rootId } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    chatId,
    chatType,
    messageId,
    messageType,
    content,
    ...(senderName !== undefined ? { senderName } : {}),
    ...(senderId !== undefined ? { senderId } : {}),
    ...(mentions !== undefined ? { mentions } : {}),
  };
}

/**
 * Classifies a normalized Feishu inbound event for structured pre-live diagnostics
 * without throwing on malformed JSON or unsupported non-text payloads.
 */
export function inspectFeishuInboundEvent(event: FeishuInboundEvent): FeishuInboundDiagnostic {
  const base = {
    messageType: event.messageType,
    chatId: event.chatId,
    messageId: event.messageId,
    hasThreadId: Boolean(event.threadId),
    hasRootId: Boolean(event.rootId),
    hasParentId: Boolean(event.parentId),
  };

  if (event.messageType === "text") {
    const parsed = parseJsonObject(event.content);
    if (!parsed || typeof parsed.text !== "string") {
      return {
        ...base,
        kind: "malformed",
        supportedByWorldText: false,
        reason: "invalid_text_content",
      };
    }
    return {
      ...base,
      kind: "text",
      supportedByWorldText: true,
    };
  }

  if (event.messageType === "image") {
    const parsed = parseJsonObject(event.content);
    const imageKey = nonEmptyString(parsed?.image_key);
    return {
      ...base,
      kind: "non_text",
      supportedByWorldText: false,
      reason: "unsupported_non_text",
      media: { ...(imageKey !== undefined ? { imageKey } : {}) },
    };
  }

  if (event.messageType === "file") {
    const parsed = parseJsonObject(event.content);
    const fileKey = nonEmptyString(parsed?.file_key);
    const fileName = nonEmptyString(parsed?.file_name);
    return {
      ...base,
      kind: "non_text",
      supportedByWorldText: false,
      reason: "unsupported_non_text",
      media: {
        ...(fileKey !== undefined ? { fileKey } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
      },
    };
  }

  if (event.messageType === "audio") {
    const parsed = parseJsonObject(event.content);
    const audioKey = nonEmptyString(parsed?.file_key);
    return {
      ...base,
      kind: "non_text",
      supportedByWorldText: false,
      reason: "unsupported_non_text",
      media: { ...(audioKey !== undefined ? { audioKey } : {}) },
    };
  }

  if (event.messageType === "post") {
    const post = feishuPostOf(event.content);
    return {
      ...base,
      kind: "non_text",
      supportedByWorldText: false,
      reason: post ? "unsupported_non_text" : "malformed_post_content",
      ...(post
        ? {
            media: {
              imageCount: post.imageKeys.length,
              fileCount: post.files.length,
              ...(post.omitted.length > 0 ? { omitted: [...post.omitted] } : {}),
            },
          }
        : {}),
    };
  }

  if (event.messageType === "interactive") {
    const parsed = parseJsonObject(event.content);
    const header =
      parsed?.header && typeof parsed.header === "object"
        ? (parsed.header as Record<string, unknown>)
        : undefined;
    const titleObj =
      header?.title && typeof header.title === "object"
        ? (header.title as Record<string, unknown>)
        : undefined;
    const hasCardTitle = Boolean(nonEmptyString(parsed?.title) || nonEmptyString(titleObj?.content));
    return {
      ...base,
      kind: "non_text",
      supportedByWorldText: false,
      reason: parsed ? "unsupported_non_text" : "malformed_interactive_content",
      media: { hasCardTitle },
    };
  }

  return {
    ...base,
    kind: event.messageType === "" ? "malformed" : "non_text",
    supportedByWorldText: false,
    reason: event.messageType === "" ? "missing_message_type" : "unsupported_non_text",
  };
}

async function publish(api: FeishuApiClient, part: Part) {
  if (!part || typeof part !== "object") throw Error("invalid_feishu_part");
  if ("reaction" in part) {
    if (
      !api.addReaction ||
      Object.keys(part).length !== 2 ||
      typeof part.messageId !== "string" ||
      typeof part.reaction !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(part.messageId) ||
      !/^[A-Z][A-Z0-9_]{0,31}$/.test(part.reaction)
    )
      throw Error("invalid_reaction");
    return api.addReaction(part.messageId, part.reaction);
  }
  if (
    typeof part.idempotencyKey !== "string" ||
    typeof part.text !== "string" ||
    !/^[a-f0-9]{64}$/.test(part.idempotencyKey) ||
    !part.text.trim() ||
    part.text.length > 1500
  )
    throw Error("invalid_feishu_part");
  const uuid = part.idempotencyKey.slice(0, 32);
  if (part.messageId && part.chatId === undefined) {
    const options = { uuid, ...(part.thread ? { reply_in_thread: true } : {}) };
    return part.markdown
      ? api.replyCard(part.messageId, feishuCardOf(part.text), options)
      : api.replyText(part.messageId, part.text, options);
  }
  if (!part.chatId || part.messageId !== undefined || part.thread !== undefined)
    throw Error("invalid_feishu_target");
  return part.markdown
    ? api.sendCard(part.chatId, feishuCardOf(part.text), uuid)
    : api.sendText(part.chatId, part.text, uuid);
}

// One existing SDK stream per binding. The selected receiver gets normalized
// events and revocable operations, never credentials or the SDK client.
export function withFeishuReceivers(sdk: FeishuSdk, receivers: FeishuGatewayReceiver[]): FeishuSdk {
  if (!receivers.length) return sdk;
  return {
    createClient: (creds) => sdk.createClient(creds),
    async connect(creds, legacy) {
      const owners = receivers.filter((r) => r.accepts(creds.appId));
      if (!owners.length) return sdk.connect(creds, legacy);
      if (owners.length !== 1) throw Error("ambiguous_feishu_receiver");
      let dialed = false;
      return owners[0]!.open(creds.appId, async (observer) => {
        if (dialed) throw Error("feishu_already_dialed");
        dialed = true;
        let generation = 0,
          stopped = false;
        let api: FeishuApiClient | undefined;
        const reportDiagnostic = (
          diagnostic: FeishuInboundDiagnostic,
          normalized?: FeishuInboundEvent,
        ) => {
          try {
            observer.onDiagnostic?.(diagnostic, normalized);
          } catch {
            // Diagnostics must never crash the event stream.
          }
        };
        const identify = async (current: number) => {
          try {
            const client = (api ??= await sdk.createClient(creds));
            const selfOpenId = await client.botOpenId();
            if (!selfOpenId) throw Error("missing_bot_identity");
            if (stopped || current !== generation) return;
            observer.onReady({
              selfOpenId,
              ...(client.threadHistory
                ? {
                    async history(threadId: string, limit: number) {
                      if (stopped || current !== generation) throw Error("feishu_disconnected");
                      const data = await client.threadHistory!(threadId, limit);
                      if (stopped || current !== generation) throw Error("feishu_disconnected");
                      return data;
                    },
                  }
                : {}),
              async send(part) {
                if (stopped || current !== generation) throw Error("feishu_disconnected");
                await publish(client, part);
              },
            });
          } catch {
            if (!stopped && current === generation) observer.onError();
          }
        };
        try {
          const conn = await sdk.connect(creds, {
            onReady() {
              if (stopped) return;
              void identify(++generation);
              legacy.onReady?.();
            },
            onError(error) {
              if (stopped) return;
              generation++;
              observer.onError();
              legacy.onError?.(error);
            },
            onMessage(event) {
              if (stopped) return;
              const normalized = normalizeFeishuInboundEvent(event);
              if (!normalized) {
                reportDiagnostic({
                  kind: "malformed",
                  messageType:
                    event && typeof event === "object" && typeof event.messageType === "string"
                      ? event.messageType
                      : "",
                  supportedByWorldText: false,
                  reason: "missing_required_fields",
                  hasThreadId: false,
                  hasRootId: false,
                  hasParentId: false,
                });
                return;
              }
              const diagnostic = inspectFeishuInboundEvent(normalized);
              let owned = false;
              try {
                owned = observer.owns(normalized);
              } catch {
                reportDiagnostic(
                  { ...diagnostic, kind: "malformed", reason: "owns_failed" },
                  normalized,
                );
                return;
              }
              if (owned) {
                if (diagnostic.kind !== "text") reportDiagnostic(diagnostic, normalized);
                try {
                  return Promise.resolve(observer.onMessage(normalized)).catch(() => {
                    reportDiagnostic(
                      { ...diagnostic, kind: "malformed", reason: "observer_rejected" },
                      normalized,
                    );
                  });
                } catch {
                  reportDiagnostic(
                    { ...diagnostic, kind: "malformed", reason: "observer_rejected" },
                    normalized,
                  );
                  return;
                }
              }
              return legacy.onMessage(event);
            },
          });
          return {
            close() {
              if (stopped) return;
              stopped = true;
              conn.close();
            },
          };
        } catch (error) {
          stopped = true;
          throw error;
        }
      });
    },
  };
}
