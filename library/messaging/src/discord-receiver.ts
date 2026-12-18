import type { MessagingConnection } from "./connector.js";

/** Discord privileged Gateway Intent bit for reading guild message content without mentions. */
export const DISCORD_INTENT_MESSAGE_CONTENT = 1 << 15;

/** Discord requires an interaction response/deferral within 3 seconds of receipt. */
export const DISCORD_INTERACTION_DEADLINE_MS = 3_000;

const DISCORD_SNOWFLAKE_RE = /^\d{1,32}$/;
const DISCORD_TOKEN_RE = /^[^\s\x00-\x1f]{1,512}$/;
const DISCORD_MAX_TEXT_LEN = 2000;
const DISCORD_MAX_HISTORY_LIMIT = 50;
const TRACKED_INTERACTION_TTL_MS = 60_000;

export interface DiscordCredentials {
  applicationId: string;
  botToken: string;
  /** Gateway intents bitfield negotiated by the Discord transport. */
  intents?: number;
}

export interface DiscordBotIdentity {
  selfId: string;
  selfUsername?: string;
  /** True when the Gateway session holds MESSAGE_CONTENT intent (1 << 15). */
  messageContentIntent?: boolean;
}

export interface DiscordAttachmentRef {
  id?: string;
  filename?: string;
  contentType?: string;
  size?: number;
}

export interface DiscordInboundMessageEvent {
  kind: "message";
  applicationId: string;
  guildId?: string;
  /** Parent channel ID (for a thread, this is the parent channel; for a channel/DM, the channel itself). */
  channelId: string;
  /** Discord thread channel ID when posted inside a public/private/forum thread. */
  threadId?: string;
  chatKind: "private" | "group";
  messageId: string;
  content: string;
  /** Explicitly reports whether MESSAGE_CONTENT privileged intent is enabled. */
  messageContentIntent: boolean;
  /** True when guild message content is empty while MESSAGE_CONTENT intent is off and bot was not mentioned. */
  contentRestricted?: boolean;
  authorId?: string;
  authorName?: string;
  authorBot?: boolean;
  mentionsBot?: boolean;
  mentionIds?: string[];
  replyToMessageId?: string;
  attachments?: readonly DiscordAttachmentRef[];
}

export interface DiscordInboundInteractionEvent {
  kind: "interaction";
  applicationId: string;
  guildId?: string;
  channelId: string;
  threadId?: string;
  chatKind: "private" | "group";
  interactionId: string;
  interactionToken?: string;
  interactionType: number;
  action: string;
  value?: string;
  targetMessageId?: string;
  authorId?: string;
  authorName?: string;
  receivedAtMs: number;
}

export type DiscordInboundEvent = DiscordInboundMessageEvent | DiscordInboundInteractionEvent;

export interface DiscordSendPart {
  channelId: string;
  text: string;
  replyToMessageId?: string;
  threadId?: string;
}

export interface DiscordReadyClient {
  selfId: string;
  selfUsername?: string;
  messageContentIntent: boolean;
  send(part: DiscordSendPart): Promise<void>;
  deferInteraction?(interactionId: string, token: string): Promise<void>;
  history?(channelId: string, limit: number): Promise<unknown>;
}

export interface DiscordObserver {
  owns(event: DiscordInboundEvent): boolean;
  onMessage(event: DiscordInboundEvent): void | Promise<void>;
  onReady(client: DiscordReadyClient): void;
  onError(): void;
}

export interface DiscordGatewayReceiver {
  accepts(applicationId: string): boolean;
  open(
    applicationId: string,
    dial: (observer: DiscordObserver) => Promise<MessagingConnection>,
  ): Promise<MessagingConnection>;
}

export interface DiscordApiClient {
  botIdentity(): Promise<DiscordBotIdentity | null>;
  sendMessage(args: {
    channelId: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<void>;
  deferInteraction?(interactionId: string, token: string): Promise<void>;
  channelHistory?(channelId: string, limit: number): Promise<unknown>;
}

export interface DiscordGatewayHandlers {
  onMessage(event: DiscordInboundEvent): void | Promise<void>;
  onReady?(identity?: DiscordBotIdentity): void;
  onError?(error: unknown): void;
}

export interface DiscordTransport {
  createClient(creds: DiscordCredentials): Promise<DiscordApiClient>;
  connect(
    creds: DiscordCredentials,
    handlers: DiscordGatewayHandlers,
  ): Promise<MessagingConnection>;
}

export interface DiscordReceiverOptions {
  now?: () => number;
}

export function hasMessageContentIntent(intents: number | undefined): boolean {
  return typeof intents === "number" && (intents & DISCORD_INTENT_MESSAGE_CONTENT) !== 0;
}

function snowflake(value: unknown): string | undefined {
  return typeof value === "string" && DISCORD_SNOWFLAKE_RE.test(value) ? value : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Normalizes a raw Discord Gateway MESSAGE_CREATE payload into a World-compatible
 * Guild -> Channel -> Thread / DM event, annotating `messageContentIntent` and
 * `contentRestricted` explicitly.
 */
export function normalizeDiscordMessageEvent(
  applicationId: string,
  raw: {
    guildId?: string;
    channelId: string;
    parentChannelId?: string;
    isThread?: boolean;
    messageId: string;
    content?: string;
    authorId?: string;
    authorName?: string;
    authorBot?: boolean;
    mentionIds?: readonly string[];
    replyToMessageId?: string;
    attachments?: readonly DiscordAttachmentRef[];
  },
  opts: { selfId?: string; messageContentIntent: boolean },
): DiscordInboundMessageEvent | null {
  const rawChannel = snowflake(raw.channelId);
  const messageId = snowflake(raw.messageId);
  if (!rawChannel || !messageId) return null;

  const guildId = snowflake(raw.guildId);
  const parentChannelId = snowflake(raw.parentChannelId);
  const isThread = raw.isThread === true || (parentChannelId !== undefined && parentChannelId !== rawChannel);
  const channelId = isThread && parentChannelId ? parentChannelId : rawChannel;
  const threadId = isThread ? rawChannel : undefined;
  const chatKind: "private" | "group" = guildId ? "group" : "private";
  const content = typeof raw.content === "string" ? raw.content : "";
  const mentionIds = Array.isArray(raw.mentionIds)
    ? raw.mentionIds.filter((id): id is string => typeof id === "string" && DISCORD_SNOWFLAKE_RE.test(id))
    : [];
  const mentionsBot = opts.selfId ? mentionIds.includes(opts.selfId) : undefined;
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const contentRestricted =
    chatKind === "group" &&
    !opts.messageContentIntent &&
    content === "" &&
    mentionsBot !== true &&
    attachments.length === 0;

  const authorId = snowflake(raw.authorId);
  const authorName = nonEmpty(raw.authorName);
  const replyToMessageId = snowflake(raw.replyToMessageId);

  return {
    kind: "message",
    applicationId,
    ...(guildId !== undefined ? { guildId } : {}),
    channelId,
    ...(threadId !== undefined ? { threadId } : {}),
    chatKind,
    messageId,
    content,
    messageContentIntent: opts.messageContentIntent,
    ...(contentRestricted ? { contentRestricted: true } : {}),
    ...(authorId !== undefined ? { authorId } : {}),
    ...(authorName !== undefined ? { authorName } : {}),
    ...(raw.authorBot === true ? { authorBot: true } : {}),
    ...(mentionsBot !== undefined ? { mentionsBot } : {}),
    ...(mentionIds.length > 0 ? { mentionIds } : {}),
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * Normalizes a Discord INTERACTION_CREATE payload with a receipt timestamp so
 * `deferInteraction` can enforce Discord's hard 3-second acknowledgment window.
 */
export function normalizeDiscordInteractionEvent(
  applicationId: string,
  raw: {
    guildId?: string;
    channelId: string;
    parentChannelId?: string;
    isThread?: boolean;
    interactionId: string;
    interactionToken?: string;
    interactionType: number;
    action: string;
    value?: string;
    targetMessageId?: string;
    authorId?: string;
    authorName?: string;
  },
  receivedAtMs = Date.now(),
): DiscordInboundInteractionEvent | null {
  const rawChannel = snowflake(raw.channelId);
  const interactionId = snowflake(raw.interactionId);
  const action = nonEmpty(raw.action);
  if (!rawChannel || !interactionId || !action || !Number.isSafeInteger(raw.interactionType)) {
    return null;
  }

  const guildId = snowflake(raw.guildId);
  const parentChannelId = snowflake(raw.parentChannelId);
  const isThread = raw.isThread === true || (parentChannelId !== undefined && parentChannelId !== rawChannel);
  const channelId = isThread && parentChannelId ? parentChannelId : rawChannel;
  const threadId = isThread ? rawChannel : undefined;
  const chatKind: "private" | "group" = guildId ? "group" : "private";
  const interactionToken =
    typeof raw.interactionToken === "string" && DISCORD_TOKEN_RE.test(raw.interactionToken)
      ? raw.interactionToken
      : undefined;
  const value = nonEmpty(raw.value);
  const targetMessageId = snowflake(raw.targetMessageId);
  const authorId = snowflake(raw.authorId);
  const authorName = nonEmpty(raw.authorName);

  return {
    kind: "interaction",
    applicationId,
    ...(guildId !== undefined ? { guildId } : {}),
    channelId,
    ...(threadId !== undefined ? { threadId } : {}),
    chatKind,
    interactionId,
    ...(interactionToken !== undefined ? { interactionToken } : {}),
    interactionType: raw.interactionType,
    action,
    ...(value !== undefined ? { value } : {}),
    ...(targetMessageId !== undefined ? { targetMessageId } : {}),
    ...(authorId !== undefined ? { authorId } : {}),
    ...(authorName !== undefined ? { authorName } : {}),
    receivedAtMs,
  };
}

/**
 * Validates and dispatches one outbound Discord message.
 * In Discord REST API, threads are addressed by their own channel snowflake (`threadId`),
 * never silently downgraded to the parent channel when a thread scope is configured.
 */
export async function publishDiscord(
  api: DiscordApiClient,
  part: DiscordSendPart,
): Promise<void> {
  if (!part || typeof part !== "object") throw Error("invalid_discord_part");
  if (
    typeof part.channelId !== "string" ||
    !DISCORD_SNOWFLAKE_RE.test(part.channelId) ||
    typeof part.text !== "string" ||
    !part.text.trim() ||
    part.text.length > DISCORD_MAX_TEXT_LEN
  ) {
    throw Error("invalid_discord_part");
  }
  if (
    part.threadId !== undefined &&
    (typeof part.threadId !== "string" || !DISCORD_SNOWFLAKE_RE.test(part.threadId))
  ) {
    throw Error("invalid_discord_thread");
  }
  if (
    part.replyToMessageId !== undefined &&
    (typeof part.replyToMessageId !== "string" || !DISCORD_SNOWFLAKE_RE.test(part.replyToMessageId))
  ) {
    throw Error("invalid_discord_reply");
  }
  const targetChannelId = part.threadId ?? part.channelId;
  await api.sendMessage({
    channelId: targetChannelId,
    text: part.text,
    ...(part.replyToMessageId !== undefined ? { replyToMessageId: part.replyToMessageId } : {}),
  });
}

/**
 * Wraps a decoupled Discord Gateway + REST transport with World receiver ownership.
 * Owned channels/threads/DMs are intercepted exclusively; unmanaged scopes continue
 * on the legacy handler. Credentials (`botToken`) never leave the transport layer.
 */
export function withDiscordReceivers(
  transport: DiscordTransport,
  receivers: readonly DiscordGatewayReceiver[],
  opts: DiscordReceiverOptions = {},
): DiscordTransport {
  if (!receivers.length) return transport;
  const now = opts.now ?? Date.now;
  return {
    createClient: (creds) => transport.createClient(creds),
    async connect(creds, legacy) {
      const owners = receivers.filter((r) => r.accepts(creds.applicationId));
      if (!owners.length) return transport.connect(creds, legacy);
      if (owners.length !== 1) throw Error("ambiguous_discord_receiver");
      let dialed = false;
      return owners[0]!.open(creds.applicationId, async (observer) => {
        if (dialed) throw Error("discord_already_dialed");
        dialed = true;
        let generation = 0;
        let stopped = false;
        let api: DiscordApiClient | undefined;
        const interactions = new Map<string, { receivedAtMs: number; deferred: boolean }>();

        const pruneInteractions = (timestamp: number) => {
          for (const [id, entry] of interactions) {
            if (timestamp - entry.receivedAtMs > TRACKED_INTERACTION_TTL_MS) {
              interactions.delete(id);
            }
          }
        };

        const identify = async (current: number, readyIdentity?: DiscordBotIdentity) => {
          try {
            const client = (api ??= await transport.createClient(creds));
            const identity = readyIdentity ?? (await client.botIdentity());
            const selfId = snowflake(identity?.selfId);
            if (!selfId) throw Error("missing_bot_identity");
            if (stopped || current !== generation) return;
            const messageContentIntent =
              identity?.messageContentIntent ?? hasMessageContentIntent(creds.intents);

            observer.onReady({
              selfId,
              ...(typeof identity?.selfUsername === "string" && identity.selfUsername !== ""
                ? { selfUsername: identity.selfUsername }
                : {}),
              messageContentIntent,
              async send(part) {
                if (stopped || current !== generation) throw Error("discord_disconnected");
                await publishDiscord(client, part);
              },
              ...(client.deferInteraction
                ? {
                    async deferInteraction(interactionId: string, token: string) {
                      if (stopped || current !== generation) throw Error("discord_disconnected");
                      if (!DISCORD_SNOWFLAKE_RE.test(interactionId) || !DISCORD_TOKEN_RE.test(token)) {
                        throw Error("invalid_interaction");
                      }
                      const timestamp = now();
                      pruneInteractions(timestamp);
                      const tracked = interactions.get(interactionId);
                      if (tracked) {
                        if (tracked.deferred) throw Error("interaction_already_deferred");
                        if (timestamp - tracked.receivedAtMs > DISCORD_INTERACTION_DEADLINE_MS) {
                          throw Error("interaction_deadline_exceeded");
                        }
                        tracked.deferred = true;
                      } else {
                        interactions.set(interactionId, { receivedAtMs: timestamp, deferred: true });
                      }
                      try {
                        await client.deferInteraction!(interactionId, token);
                      } catch (err) {
                        const state = interactions.get(interactionId);
                        if (state && !tracked) interactions.delete(interactionId);
                        else if (state) state.deferred = false;
                        throw err;
                      }
                    },
                  }
                : {}),
              ...(client.channelHistory
                ? {
                    async history(channelId: string, limit: number) {
                      if (stopped || current !== generation) throw Error("discord_disconnected");
                      if (
                        !DISCORD_SNOWFLAKE_RE.test(channelId) ||
                        !Number.isSafeInteger(limit) ||
                        limit < 1 ||
                        limit > DISCORD_MAX_HISTORY_LIMIT
                      ) {
                        throw Error("invalid_history");
                      }
                      const data = await client.channelHistory!(channelId, limit);
                      if (stopped || current !== generation) throw Error("discord_disconnected");
                      return data;
                    },
                  }
                : {}),
            });
          } catch {
            if (!stopped && current === generation) observer.onError();
          }
        };

        try {
          const conn = await transport.connect(creds, {
            onReady(identity) {
              if (stopped) return;
              void identify(++generation, identity);
              legacy.onReady?.(identity);
            },
            onError(error) {
              if (stopped) return;
              generation++;
              interactions.clear();
              observer.onError();
              legacy.onError?.(error);
            },
            onMessage(event) {
              if (stopped) return;
              if (event.kind === "interaction") {
                const timestamp = now();
                pruneInteractions(timestamp);
                interactions.set(event.interactionId, {
                  receivedAtMs: Number.isFinite(event.receivedAtMs) ? event.receivedAtMs : timestamp,
                  deferred: false,
                });
              }
              if (observer.owns(event)) return observer.onMessage(event);
              return legacy.onMessage(event);
            },
          });
          return {
            close() {
              if (stopped) return;
              stopped = true;
              generation++;
              interactions.clear();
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
