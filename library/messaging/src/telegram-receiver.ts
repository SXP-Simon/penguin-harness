import type { MessagingConnection } from "./connector.js";
import type {
  TelegramBotClient,
  TelegramBotUser,
  TelegramCredentials,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramTransport,
  TelegramUpdate,
} from "./telegram-api.js";
import { TelegramApiError } from "./telegram-api.js";

const TELEGRAM_TOKEN_ID_RE = /^(\d+):[A-Za-z0-9_-]{5,}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d{1,32}$/;
const TELEGRAM_POSITIVE_INT_RE = /^[1-9]\d{0,19}$/;
const TELEGRAM_MAX_TEXT_LEN = 4096;
const TELEGRAM_PARSE_MODES = new Set(["HTML", "Markdown", "MarkdownV2"] as const);
type TelegramParseMode = "HTML" | "Markdown" | "MarkdownV2";

export interface TelegramInboundEvent {
  botId: string;
  updateId: number;
  chatId: string;
  chatKind: "private" | "group";
  chatType: string;
  isForum?: boolean;
  messageId: string;
  /** Forum supergroup topic ID or private chat topic ID when the message belongs to a topic. */
  threadId?: string;
  isTopicMessage?: boolean;
  replyToMessageId?: string;
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  captionEntities?: TelegramMessageEntity[];
  mentionsBot?: boolean;
  leadingMentionBot?: boolean;
  senderId?: string;
  senderUsername?: string;
  senderName?: string;
  mediaGroupId?: string;
  hasPhoto?: boolean;
  hasDocument?: boolean;
  omitted?: string[];
}

export interface TelegramSendPart {
  chatId: string;
  text: string;
  replyToMessageId?: string;
  threadId?: string;
  parseMode?: string;
}

export interface TelegramReadyClient {
  selfId: string;
  selfUsername?: string;
  send(part: TelegramSendPart): Promise<void>;
}

export interface TelegramObserver {
  owns(event: TelegramInboundEvent): boolean;
  onMessage(event: TelegramInboundEvent): void | Promise<void>;
  onReady(client: TelegramReadyClient): void;
  onError(): void;
}

export interface TelegramGatewayReceiver {
  accepts(botId: string): boolean;
  open(
    botId: string,
    dial: (observer: TelegramObserver) => Promise<MessagingConnection>,
  ): Promise<MessagingConnection>;
}

export interface TelegramStreamHandlers {
  onReady?(me: TelegramBotUser, bot: TelegramBotClient): void;
  onError?(error: unknown): void;
  onUpdate(
    update: TelegramUpdate,
    bot: TelegramBotClient,
    me: TelegramBotUser | null,
  ): void | Promise<void>;
}

export interface TelegramStreamSource {
  connect(
    creds: TelegramCredentials,
    handlers: TelegramStreamHandlers,
  ): Promise<MessagingConnection>;
}

const receiversByTransport = new WeakMap<TelegramTransport, readonly TelegramGatewayReceiver[]>();

/**
 * Associates World receivers with a TelegramTransport without altering its public
 * `createClient` seam or exposing credentials to plugins.
 */
export function withTelegramReceivers(
  transport: TelegramTransport,
  receivers: readonly TelegramGatewayReceiver[],
): TelegramTransport {
  if (!receivers.length) return transport;
  const wrapped: TelegramTransport = {
    createClient: (creds) => transport.createClient(creds),
  };
  receiversByTransport.set(wrapped, [...receivers]);
  return wrapped;
}

export function telegramReceiversOf(
  transport: TelegramTransport,
): readonly TelegramGatewayReceiver[] {
  return receiversByTransport.get(transport) ?? [];
}

function botIdFromToken(botToken: string): string | null {
  const match = TELEGRAM_TOKEN_ID_RE.exec(botToken);
  return match ? match[1]! : null;
}

function parsePositiveId(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !TELEGRAM_POSITIVE_INT_RE.test(raw)) {
    throw Error(`invalid_telegram_${label}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw Error(`invalid_telegram_${label}`);
  }
  return value;
}

function entityMentionsBot(
  text: string,
  entity: TelegramMessageEntity,
  me: TelegramBotUser,
): boolean {
  if (entity.type === "text_mention") return entity.user?.id === me.id;
  if (entity.type !== "mention" || !me.username) return false;
  const span = text.slice(entity.offset, entity.offset + entity.length);
  return span.toLowerCase() === `@${me.username.toLowerCase()}`;
}

/**
 * Extracts a routable Telegram topic ID:
 * - Forum supergroups: requires both `chat.is_forum === true` and `is_topic_message === true`
 *   so ordinary reply chains in non-forum supergroups are never mistaken for topics.
 * - Private chats: supports Telegram private topics (`is_topic_message === true` with a
 *   valid integer `message_thread_id`) while leaving normal DMs and plain replies unscoped.
 */
export function telegramTopicIdOf(msg: TelegramMessage): number | undefined {
  if (!Number.isSafeInteger(msg.message_thread_id) || (msg.message_thread_id ?? 0) <= 0) {
    return undefined;
  }
  if (msg.chat.type === "private") {
    return msg.is_topic_message === true ? msg.message_thread_id : undefined;
  }
  return msg.chat.is_forum === true && msg.is_topic_message === true
    ? msg.message_thread_id
    : undefined;
}

function omittedKindsOf(msg: TelegramMessage): string[] {
  if (msg.document !== undefined) return [];
  if (msg.video !== undefined || msg.video_note !== undefined) return ["video"];
  if (msg.audio !== undefined) return ["audio"];
  if (msg.voice !== undefined) return ["voice"];
  return [];
}

/**
 * Normalizes a raw Telegram `Update` into a receiver-facing inbound event, or `null`
 * for non-message updates.
 */
export function telegramInboundEventOf(
  botId: string,
  update: TelegramUpdate,
  me: TelegramBotUser | null,
): TelegramInboundEvent | null {
  const msg = update.message;
  if (!msg || !msg.chat || !Number.isSafeInteger(msg.chat.id) || !Number.isSafeInteger(msg.message_id)) {
    return null;
  }
  const topicId = telegramTopicIdOf(msg);
  const chatKind: "private" | "group" = msg.chat.type === "private" ? "private" : "group";
  const senderName = msg.from?.first_name ?? msg.from?.username;
  const activeText = typeof msg.text === "string" ? msg.text : msg.caption;
  const activeEntities = typeof msg.text === "string" ? msg.entities : msg.caption_entities;

  let mentionsBot: boolean | undefined;
  let leadingMentionBot: boolean | undefined;
  if (me !== null && typeof activeText === "string" && Array.isArray(activeEntities)) {
    const matched = activeEntities.filter((e) => entityMentionsBot(activeText, e, me));
    if (matched.length > 0) {
      mentionsBot = true;
      leadingMentionBot = matched.some((e) => activeText.slice(0, e.offset).trim() === "");
    } else {
      mentionsBot = false;
      leadingMentionBot = false;
    }
  }

  const omitted = omittedKindsOf(msg);
  const replyId = msg.reply_to_message?.message_id;

  return {
    botId,
    updateId: update.update_id,
    chatId: String(msg.chat.id),
    chatKind,
    chatType: msg.chat.type,
    ...(msg.chat.is_forum === true ? { isForum: true } : {}),
    messageId: String(msg.message_id),
    ...(topicId !== undefined ? { threadId: String(topicId) } : {}),
    ...(msg.is_topic_message === true ? { isTopicMessage: true } : {}),
    ...(Number.isSafeInteger(replyId) ? { replyToMessageId: String(replyId) } : {}),
    ...(typeof msg.text === "string" ? { text: msg.text } : {}),
    ...(typeof msg.caption === "string" ? { caption: msg.caption } : {}),
    ...(Array.isArray(msg.entities) && msg.entities.length > 0 ? { entities: msg.entities } : {}),
    ...(Array.isArray(msg.caption_entities) && msg.caption_entities.length > 0
      ? { captionEntities: msg.caption_entities }
      : {}),
    ...(mentionsBot !== undefined ? { mentionsBot } : {}),
    ...(leadingMentionBot !== undefined ? { leadingMentionBot } : {}),
    ...(msg.from?.id !== undefined ? { senderId: String(msg.from.id) } : {}),
    ...(typeof msg.from?.username === "string" && msg.from.username !== ""
      ? { senderUsername: msg.from.username }
      : {}),
    ...(typeof senderName === "string" && senderName !== "" ? { senderName } : {}),
    ...(typeof msg.media_group_id === "string" && msg.media_group_id !== ""
      ? { mediaGroupId: msg.media_group_id }
      : {}),
    ...(Array.isArray(msg.photo) && msg.photo.length > 0 ? { hasPhoto: true } : {}),
    ...(msg.document !== undefined ? { hasDocument: true } : {}),
    ...(omitted.length > 0 ? { omitted } : {}),
  };
}

/**
 * Validates and dispatches one outbound World Telegram send.
 * Unlike the legacy bridge, a failed topic send never silently degrades to General:
 * World topic scopes stay isolated. Formatted sends (parseMode) fall back once to
 * plain text on a 400 parse refusal while preserving `messageThreadId`.
 */
export async function publishTelegram(
  bot: TelegramBotClient,
  part: TelegramSendPart,
): Promise<void> {
  if (!part || typeof part !== "object") throw Error("invalid_telegram_part");
  if (
    typeof part.chatId !== "string" ||
    !TELEGRAM_CHAT_ID_RE.test(part.chatId) ||
    typeof part.text !== "string" ||
    !part.text.trim() ||
    part.text.length > TELEGRAM_MAX_TEXT_LEN
  ) {
    throw Error("invalid_telegram_part");
  }
  const replyToMessageId = parsePositiveId(part.replyToMessageId, "reply_id");
  const messageThreadId = parsePositiveId(part.threadId, "thread_id");

  let parseMode: TelegramParseMode | undefined;
  if (part.parseMode !== undefined) {
    if (
      typeof part.parseMode !== "string" ||
      !TELEGRAM_PARSE_MODES.has(part.parseMode as TelegramParseMode)
    ) {
      throw Error("invalid_telegram_parse_mode");
    }
    parseMode = part.parseMode as TelegramParseMode;
  }

  const baseArgs = {
    chatId: part.chatId,
    text: part.text,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(messageThreadId !== undefined ? { messageThreadId } : {}),
  };

  if (parseMode === undefined) {
    await bot.sendMessage(baseArgs);
    return;
  }

  try {
    await bot.sendMessage({ ...baseArgs, parseMode });
  } catch (err) {
    if (!(err instanceof TelegramApiError) || err.errorCode !== 400) throw err;
    await bot.sendMessage(baseArgs);
  }
}

/**
 * Shares one Telegram polling stream between World receivers and the legacy bridge.
 * Owned chats/topics are intercepted exclusively by the receiver; unmanaged chats
 * stay on the legacy bridge. Credentials and raw Bot API clients stay in messaging.
 */
export function withTelegramReceiverStream(
  source: TelegramStreamSource,
  receivers: readonly TelegramGatewayReceiver[],
): TelegramStreamSource {
  if (!receivers.length) return source;
  return {
    async connect(creds, legacy) {
      const botId = botIdFromToken(creds.botToken);
      if (!botId) return source.connect(creds, legacy);
      const owners = receivers.filter((r) => r.accepts(botId));
      if (!owners.length) return source.connect(creds, legacy);
      if (owners.length !== 1) throw Error("ambiguous_telegram_receiver");
      let dialed = false;
      return owners[0]!.open(botId, async (observer) => {
        if (dialed) throw Error("telegram_already_dialed");
        dialed = true;
        let generation = 0;
        let stopped = false;
        try {
          const conn = await source.connect(creds, {
            onReady(me, bot) {
              if (stopped) return;
              const current = ++generation;
              if (!me || !Number.isSafeInteger(me.id) || me.id <= 0) {
                observer.onError();
                legacy.onReady?.(me, bot);
                return;
              }
              observer.onReady({
                selfId: String(me.id),
                ...(typeof me.username === "string" && me.username !== ""
                  ? { selfUsername: me.username }
                  : {}),
                async send(part) {
                  if (stopped || current !== generation) throw Error("telegram_disconnected");
                  await publishTelegram(bot, part);
                },
              });
              legacy.onReady?.(me, bot);
            },
            onError(error) {
              if (stopped) return;
              generation++;
              observer.onError();
              legacy.onError?.(error);
            },
            onUpdate(update, bot, me) {
              if (stopped) return;
              const event = telegramInboundEventOf(botId, update, me);
              if (event !== null && observer.owns(event)) {
                return observer.onMessage(event);
              }
              return legacy.onUpdate(update, bot, me);
            },
          });
          return {
            close() {
              if (stopped) return;
              stopped = true;
              generation++;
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
