/**
 * QQ accepts a limited number of passive replies per inbound message. A msg_id
 * authorizes a reply, but does not render a quote. The bridge passes the original
 * reply ref for run output, notices and media. Only chat-addressed sends (including
 * the test button) can use the newest message in the chat.
 *
 * The first budget - 1 messages go out immediately. A short quiet timer combines
 * further text into the last slot, including any approval notice while the run is
 * waiting on a person. Uploads cost no slots, but their media messages do. A failed
 * file leaves a note alongside the text if a slot remains. Deferred send failures
 * reach the bridge via onSendFailed.
 */
import { MESSAGING_TEXT_CHUNK_CHARS } from "./bridge.js";
import type { MessagingTuning } from "./bridge.js";
import { MessagingMediaTooLargeError, MessagingUnsupportedError, sniffImageMime } from "./media.js";
import type {
  MessagingChannelConnector,
  MessagingClient,
  MessagingConnection,
  MessagingConnectorHandlers,
  MessagingInboundFile,
  MessagingInboundImage,
  MessagingOutboundFile,
  MessagingSendOptions,
} from "./connector.js";
import type {
  QQAttachment,
  QQBotClient,
  QQChatKind,
  QQCredentials,
  QQInboundEvent,
  QQTransport,
} from "./qq-api.js";
import type { QQFileType } from "./qq-upload.js";
import { QQ_BODY_INDEPENDENT_SEND_CODES, QQApiError, createQQTransport } from "./qq-api.js";
import { qqMarkdownOf } from "./qq-markdown.js";
import { Bind, Component, Interface, Module, Provide, Use } from "@prismshadow/penguin-core/kernel";
import type { ClassCtx, Opaque } from "@prismshadow/penguin-core/kernel";
import type { MessagingClock } from "./ports.js";

/** The QQ binding's stored config document (`messaging_bindings.config_json`). */
export interface QQBindingConfig extends Record<string, unknown> {
  appId: string;
  appSecret: string;
}

/** Conservative group allowance even when a bot administrator has a higher quota. */
export const QQ_REPLY_BUDGET: Record<QQChatKind, number> = { c2c: 4, group: 5 };

/**
 * The tighter of the two budgets, which is what channel-neutral callers clamp to. Using the
 * smaller number everywhere keeps a binding's delivery behaviour the same whether the bot
 * was messaged in a single chat or a group — a setting that changed meaning depending on
 * where the last message came from would be indefensible.
 */
export const QQ_MIN_REPLY_BUDGET = Math.min(...Object.values(QQ_REPLY_BUDGET));

/** QQ's message overview and changelog specify one hour for both C2C and group replies. */
export const QQ_PASSIVE_WINDOW_MS = 60 * 60_000;

/**
 * How long the tail waits for the run to say something else before it is sent.
 *
 * Short enough that a finished answer is not left hanging, long enough that a run
 * completing several messages in quick succession combines them into one send instead of
 * spending the final slot on the first of them.
 */
export const QQ_TAIL_FLUSH_MS = 1500;

/** Keep the conclusion (including any approval request) within a single final slot. */
export const QQ_TAIL_MAX_CHARS = MESSAGING_TEXT_CHUNK_CHARS;
const QQ_TAIL_ELIDED = "…(earlier part omitted 前略)…\n\n";

/** Bound both live accounting and a separate replay cache for closed or expired anchors. */
const QQ_MAX_LEDGERS = 16_384;

function noRepliableMessage(): Error {
  return new Error(
    "QQ only accepts replies to a recent QQ message with a remaining reply slot (60 minutes) — send the bot a new message in QQ",
  );
}

/**
 * The platform's `file_type` for an outbound file: 1 picture, 2 video, 3 voice, 4 anything
 * else. Only the formats the platform names get their rich form — `.mp4` plays inline and
 * `.silk` is the one voice format it accepts — while everything else (an `.mp3`, a PDF)
 * arrives as a downloadable file card, which is also what the platform itself falls back to
 * for an oversized picture or video.
 */
export function qqFileTypeOf(fileName: string, asImage: boolean): QQFileType {
  if (asImage) return 1;
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "mp4") return 2;
  if (ext === "silk") return 3;
  return 4;
}

/** The platform's refusal of a picture format it will not show as a picture. */
const QQ_UNSUPPORTED_FORMAT_CODE = 850019;

/** The one-line, bilingual note a file's absence leaves in the chat (like the tail's elision marker). */
function mediaNotSentNote(fileName: string, reason: string): string {
  return `[File not sent 文件未发送: ${fileName} — ${reason}]`;
}

/**
 * One inbound event as the bridge's normalized message, media as HANDLES: nothing is
 * downloaded here (see connector.ts), and each handle checks the declared size before it
 * asks for a byte.
 */
function inboundMediaOf(
  transport: QQTransport,
  evt: QQInboundEvent,
): {
  text: string | null;
  images: MessagingInboundImage[];
  files: MessagingInboundFile[];
} {
  const images: MessagingInboundImage[] = [];
  const files: MessagingInboundFile[] = [];
  const transcripts: string[] = [];
  const download = (a: QQAttachment, what: string) => async (maxBytes: number) => {
    if (a.size !== undefined && a.size > maxBytes)
      throw new MessagingMediaTooLargeError(what, maxBytes);
    return transport.fetchAttachment(a.url, maxBytes, what);
  };
  for (const a of evt.attachments ?? []) {
    const type = a.contentType ?? "";
    if (type === "voice") {
      // The recording itself is not handed on: only its transcript can be read downstream.
      if (a.asrText !== undefined) transcripts.push(a.asrText);
    } else if (type.startsWith("image/")) {
      const fetchBytes = download(a, "The image");
      images.push({
        fetch: async (maxBytes) => {
          const data = await fetchBytes(maxBytes);
          // The bytes name their type conclusively where they can; the declared one is the
          // fallback, never `application/octet-stream`, which no provider accepts in a data URL.
          return { data, mimeType: sniffImageMime(data) ?? type };
        },
      });
    } else {
      files.push({
        // The sender's own name where the platform has one; a plain placeholder otherwise,
        // since a made-up extension would tell the model the file is something it is not.
        fileName: a.filename ?? (type === "video/mp4" ? "video.mp4" : "file"),
        fetch: download(a, "The file"),
      });
    }
  }
  const own = [evt.content, ...transcripts].filter((part) => part.trim() !== "").join("\n");
  // QQ supplies quoted text without a reliable author. Keep it separate from the
  // sender's own words, even in a quote-only group mention or a media caption.
  const quoted = evt.quoteMissing
    ? evt.forwarded
      ? "[转发记录无法展开，请补充关键原文]"
      : "[引用缺失，无法确认原文或作者]"
    : evt.quoted;
  const text =
    quoted === undefined
      ? own || null
      : quoted
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n") +
        "\n\n" +
        (own || "[发送者未附加文字]");
  return { text, images, files };
}

/** Narrows a stored config document; throws a readable error on a malformed one. */
export function qqConfigOf(config: Record<string, unknown>): QQBindingConfig {
  const { appId, appSecret } = config;
  if (
    typeof appId !== "string" ||
    appId === "" ||
    typeof appSecret !== "string" ||
    appSecret === ""
  ) {
    throw new Error("malformed qq binding config (appId/appSecret)");
  }
  return { appId, appSecret };
}

/**
 * The chat id the bridge stores and hands back on every outbound send. A QQ chat is a
 * (scene, openid) pair — the same openid can name a user on one side and a group on the
 * other, and the two are answered by different endpoints — so both ride the id.
 */
export function qqChatIdOf(kind: QQChatKind, openid: string): string {
  return `${kind}:${openid}`;
}

/** The inverse; throws on an id this connector did not mint. */
export function parseQQChatId(chatId: string): { kind: QQChatKind; openid: string } {
  const i = chatId.indexOf(":");
  const kind = i > 0 ? chatId.slice(0, i) : "";
  const openid = i > 0 ? chatId.slice(i + 1) : "";
  if ((kind !== "c2c" && kind !== "group") || openid === "") {
    throw new Error(`malformed qq chat id "${chatId}"`);
  }
  return { kind, openid };
}

/**
 * The reply ref: the chat id with the message's own id appended. It is also the bridge's
 * inbound dedupe key, so it must identify the message rather than the delivery — which is
 * exactly what it does, and it matters here more than on the other channels: the platform
 * documents that it may push the same `msg_id` more than once to guarantee delivery.
 */
function qqReplyRefOf(kind: QQChatKind, openid: string, messageId: string): string {
  return `${qqChatIdOf(kind, openid)}:${messageId}`;
}

/** Only the owning gateway may release a ledger, even across an overlapping restart. */
interface QQReplyLedger {
  messageIndex?: string;
  owner: symbol;
  appId: string;
  kind: QQChatKind;
  openid: string;
  msgId: string;
  sentAt: number;
  active: boolean;
  spent: number;
  tail: string;
  /** Only failed chat-addressed C2C text can be retried with the same user, once. */
  canCarry: boolean;
  markdown: boolean;
  bot: QQBotClient | null;
  timer: ReturnType<typeof setTimeout> | null;
  onSendFailed: MessagingConnectorHandlers["onSendFailed"];
  /** Absent only until the first outbound enqueue, including uploads and carried tails. */
  chain?: Promise<void>;
}

export interface QQConnectorOpts {
  /** Test hook: how long the tail waits for more output before it is sent (default 1500ms). */
  tailFlushMs?: number;
  now?: () => number;
}

export class QQConnector implements MessagingChannelConnector {
  readonly channel = "qq" as const;
  /**
   * The budget channel-neutral callers clamp to — the bridge uses it to cap the
   * one-message-per-line split, whose own ceiling of 20 is meaningless against 4.
   */
  readonly replyBudget = QQ_MIN_REPLY_BUDGET;

  /** One independent quota and sequence per (bot, scene, chat, original message). */
  private readonly ledgers = new Map<string, QQReplyLedger>();
  private readonly latest = new Map<string, QQReplyLedger>();
  private readonly seen = new Set<string>();
  private nextSweep = 0;
  private readonly tailFlushMs: number;
  private readonly now: () => number;

  constructor(
    private readonly transport: QQTransport,
    opts: QQConnectorOpts = {},
  ) {
    this.tailFlushMs = opts.tailFlushMs ?? QQ_TAIL_FLUSH_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  async createClient(config: Record<string, unknown>): Promise<MessagingClient> {
    const creds = qqConfigOf(config);
    const bot = this.transport.createClient(creds);
    const client = {
      async checkCredentials(): Promise<null> {
        await bot.checkCredentials();
        // The platform has no call that names the bot, so there is no account label to
        // surface — the App ID the user just typed is the only identity, and echoing it
        // back would confirm nothing.
        return null;
      },
      sendText: (chatId: string, text: string, opts?: MessagingSendOptions) =>
        this.enqueue(creds, bot, chatId, undefined, text, opts),
      replyText: (ref: string, text: string, opts?: MessagingSendOptions) =>
        this.enqueue(creds, bot, undefined, ref, text, opts),
      cancelReply: (ref: string) => {
        const key = JSON.stringify([creds.appId, ref]);
        const ledger = this.ledgers.get(key);
        if (ledger) this.dropLedger(key, ledger);
      },
      sendImage: (chatId: string, file: MessagingOutboundFile) =>
        this.sendMedia(creds, bot, chatId, file, true),
      sendFile: (chatId: string, file: MessagingOutboundFile) =>
        this.sendMedia(creds, bot, chatId, file, false),
    };
    return client;
  }

  async connect(
    config: Record<string, unknown>,
    handlers: MessagingConnectorHandlers,
  ): Promise<MessagingConnection> {
    const creds = qqConfigOf(config);
    const owner = Symbol();
    let closed = false;
    const connection = await this.transport.openGateway(creds, {
      onMessage: async (evt: QQInboundEvent) => {
        if (closed) return;
        const chatId = qqChatIdOf(evt.kind, evt.openid);
        if (evt.kind === "group" && handlers.acceptQQGroup) {
          // Only the sender's own typed text can be a stop command. A quoted
          // stop or a caption on an attachment cannot bypass group hours.
          const plain =
            evt.senderOpenid?.trim() &&
            !evt.quoted &&
            !evt.quoteMissing &&
            !evt.attachments?.length &&
            !evt.attachmentsUnavailable
              ? evt.content
              : undefined;
          if (!handlers.acceptQQGroup(chatId, evt.sentAtMs, plain)) return;
        }
        const ref = qqReplyRefOf(evt.kind, evt.openid, evt.messageId);
        const ledger = this.noteInbound(creds.appId, owner, handlers.onSendFailed, ref, evt);
        if (!ledger) return;
        await handlers.onMessage({
          chatId,
          chatKind: evt.kind === "c2c" ? "direct" : "group",
          messageId: ref,
          ...(evt.sentAtMs !== undefined ? { qqSentAtMs: ledger.sentAt } : {}),
          // The only group dispatch currently accepted is GROUP_AT_MESSAGE_CREATE.
          ...(evt.kind === "group" ? { qqGroupMention: true } : {}),
          ...(evt.quoted !== undefined || evt.quoteMissing ? { qqHasQuote: true } : {}),
          ...(evt.forwarded ? { qqForwarded: true } : {}),
          ...(evt.mentionOnly ? { mentionOnly: true } : {}),
          ...(evt.messageIndex ? { qqMessageIndex: evt.messageIndex } : {}),
          ...(evt.quotedIndex ? { qqQuotedIndex: evt.quotedIndex } : {}),
          ...(evt.attachments?.length || evt.attachmentsUnavailable
            ? { qqHasAttachments: true }
            : {}),
          ...inboundMediaOf(this.transport, evt),
          ...(evt.senderOpenid !== undefined
            ? { senderId: evt.senderOpenid, senderName: evt.senderOpenid }
            : {}),
        });
      },
      ...(handlers.onReady ? { onReady: handlers.onReady } : {}),
      ...(handlers.onError ? { onError: handlers.onError } : {}),
    });
    return {
      releaseUnstarted: (refs) => {
        if (closed) return;
        for (const ref of refs) {
          const key = JSON.stringify([creds.appId, ref]);
          const ledger = this.ledgers.get(key);
          // The chain is set synchronously, before a queued send spends its first slot.
          if (!ledger || ledger.owner !== owner || ledger.chain || !this.repliable(ledger))
            continue;
          this.dropLedger(key, ledger);
          this.seen.delete(key);
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const [key, ledger] of this.ledgers) {
          if (ledger.owner === owner) this.dropLedger(key, ledger);
        }
        connection.close();
      },
    };
  }

  private ledgerFor(appId: string, chatId?: string, ref?: string): QQReplyLedger {
    const ledger =
      ref === undefined
        ? this.latest.get(JSON.stringify([appId, chatId]))
        : this.ledgers.get(JSON.stringify([appId, ref]));
    if (!ledger || (chatId !== undefined && chatId !== qqChatIdOf(ledger.kind, ledger.openid))) {
      throw noRepliableMessage();
    }
    return ledger;
  }

  private dropLedger(key: string, ledger: QQReplyLedger): void {
    if (ledger.timer !== null) clearTimeout(ledger.timer);
    const chatKey = JSON.stringify([ledger.appId, qqChatIdOf(ledger.kind, ledger.openid)]);
    if (this.latest.get(chatKey) === ledger) this.latest.delete(chatKey);
    ledger.active = false;
    ledger.tail = "";
    ledger.bot = null;
    this.ledgers.delete(key);
  }

  private noteInbound(
    appId: string,
    owner: symbol,
    onSendFailed: QQReplyLedger["onSendFailed"],
    ref: string,
    evt: QQInboundEvent,
  ): QQReplyLedger | undefined {
    const now = this.now();
    const { kind, openid, messageId } = evt;
    const key = JSON.stringify([appId, ref]);
    // Keep a bounded replay guard even after close, cancellation or expiry. Older
    // transports may have no timestamp. A future timestamp must not extend the window.
    if (!messageId.trim() || this.ledgers.has(key) || this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > QQ_MAX_LEDGERS) this.seen.delete(this.seen.keys().next().value!);
    const sentAt = Math.min(now, evt.sentAtMs ?? now);
    if (!Number.isFinite(sentAt) || now - sentAt >= QQ_PASSIVE_WINDOW_MS) return;

    // Dispatch order is not timestamp order. Scan the whole map, at most once a minute.
    if (now >= this.nextSweep) {
      this.nextSweep = now + 60_000;
      for (const [oldKey, old] of this.ledgers) {
        if (now - old.sentAt < QQ_PASSIVE_WINDOW_MS) continue;
        if (old.tail && old.timer !== null) old.onSendFailed?.(noRepliableMessage());
        this.dropLedger(oldKey, old);
      }
    }
    if (this.ledgers.size >= QQ_MAX_LEDGERS) {
      onSendFailed?.(new Error("QQ passive reply capacity reached"));
      return;
    }
    const chatKey = JSON.stringify([appId, qqChatIdOf(kind, openid)]);
    const previous = this.latest.get(chatKey);
    const ledger: QQReplyLedger = {
      ...(evt.messageIndex ? { messageIndex: evt.messageIndex } : {}),
      owner,
      appId,
      kind,
      openid,
      msgId: messageId,
      sentAt,
      active: true,
      spent: 0,
      tail: "",
      canCarry: kind === "c2c",
      markdown: false,
      bot: null,
      timer: null,
      onSendFailed,
    };
    this.ledgers.set(key, ledger);
    // A delayed event can still fund its own reply, never displace a newer probe target.
    if (previous && previous.sentAt > sentAt) return ledger;
    this.latest.set(chatKey, ledger);
    // Preserve the older unthreaded C2C API's failed-tail retry, once, and only
    // within the same connection. Routed output, probes and files are never moved.
    if (
      previous?.owner === owner &&
      previous.canCarry &&
      previous.tail &&
      previous.spent >= QQ_REPLY_BUDGET[kind] &&
      this.repliable(previous)
    ) {
      ledger.tail = previous.tail;
      previous.tail = "";
      ledger.canCarry = false;
      ledger.bot = previous.bot;
      ledger.markdown = previous.markdown;
      this.flushQueued(ledger);
    }
    return ledger;
  }

  private repliable(ledger: QQReplyLedger): boolean {
    return ledger.active && this.now() - ledger.sentAt < QQ_PASSIVE_WINDOW_MS;
  }

  private assertActive(ledger: QQReplyLedger): void {
    if (!this.repliable(ledger)) throw noRepliableMessage();
  }

  private async enqueue(
    creds: QQCredentials,
    bot: QQBotClient,
    chatId: string | undefined,
    ref: string | undefined,
    text: string,
    opts?: MessagingSendOptions,
  ): Promise<void> {
    const ledger = this.ledgerFor(creds.appId, chatId, ref);
    const budget = QQ_REPLY_BUDGET[ledger.kind];
    const markdown = opts?.markdown === true;
    // Approval notices can run concurrently with relay sends. Checking the budget
    // outside this chain would admit multiple callers into the same final slot.
    await this.chain(ledger, async () => {
      this.assertActive(ledger);
      if (ledger.spent >= budget) throw noRepliableMessage();
      if (opts?.probe && ledger.tail) throw noRepliableMessage();
      if (ref !== undefined || opts?.probe) ledger.canCarry = false;
      ledger.bot = bot;
      if ((!ledger.tail && ledger.spent < budget - 1) || opts?.probe) {
        const quote =
          ref !== undefined &&
          opts?.qqQuote === true &&
          !opts.probe &&
          ledger.kind === "group" &&
          ledger.spent === 0;
        await this.sendNow(ledger, text, markdown, quote);
        return;
      }
      ledger.markdown = markdown;
      this.withhold(ledger, text);
      this.scheduleFlush(ledger);
    });
  }

  /** Uploads share the text queue. Neither the registration nor a failed upload costs a slot. */
  private async sendMedia(
    creds: QQCredentials,
    bot: QQBotClient,
    chatId: string,
    file: MessagingOutboundFile,
    asImage: boolean,
  ): Promise<void> {
    const ledger = this.ledgerFor(creds.appId, chatId, file.replyRef);
    const { kind, openid } = ledger;
    await this.chain(ledger, async () => {
      this.assertActive(ledger);
      ledger.canCarry = false;
      ledger.bot = bot;
      const budget = QQ_REPLY_BUDGET[kind];
      if (ledger.tail || ledger.spent >= budget) {
        const reason = `QQ allows only ${budget} replies to one message and none is free`;
        this.noteMediaNotSent(ledger, file.fileName, reason);
        throw new MessagingUnsupportedError(`${reason} for a file`);
      }
      try {
        const fileType = qqFileTypeOf(file.fileName, asImage);
        const upload = (type: QQFileType): Promise<string> => {
          this.assertActive(ledger);
          return bot.uploadFile(
            {
              kind,
              openid,
              fileType: type,
              fileName: file.fileName,
              data: file.data,
            },
            () => this.assertActive(ledger),
          );
        };
        let fileInfo: string;
        try {
          fileInfo = await upload(fileType);
        } catch (err) {
          // Register an unsupported picture as a generic file, if still authorized.
          if (
            !(err instanceof QQApiError) ||
            err.code !== QQ_UNSUPPORTED_FORMAT_CODE ||
            fileType !== 1
          ) {
            throw err;
          }
          fileInfo = await upload(4);
        }
        await this.sendBody(ledger, { content: "", fileInfo });
      } catch (err) {
        this.noteMediaNotSent(
          ledger,
          file.fileName,
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
    });
  }

  private noteMediaNotSent(ledger: QQReplyLedger, fileName: string, reason: string): void {
    if (!this.repliable(ledger) || ledger.spent >= QQ_REPLY_BUDGET[ledger.kind]) return;
    this.withhold(ledger, mediaNotSentNote(fileName, reason));
    this.scheduleFlush(ledger);
  }

  private withhold(ledger: QQReplyLedger, text: string): void {
    const combined = ledger.tail ? `${ledger.tail}\n\n${text}` : text;
    if (combined.length <= QQ_TAIL_MAX_CHARS) {
      ledger.tail = combined;
      return;
    }
    // The last slot cannot be split across another message's budget. Mark the
    // omission and keep the conclusion, without starting halfway through a surrogate.
    let start = combined.length - QQ_TAIL_MAX_CHARS + QQ_TAIL_ELIDED.length;
    if (/[\uDC00-\uDFFF]/.test(combined.charAt(start))) start++;
    ledger.tail = QQ_TAIL_ELIDED + combined.slice(start);
  }

  private scheduleFlush(ledger: QQReplyLedger): void {
    if (ledger.timer !== null) clearTimeout(ledger.timer);
    const remaining = ledger.sentAt + QQ_PASSIVE_WINDOW_MS - this.now();
    ledger.timer = setTimeout(
      () => {
        ledger.timer = null;
        this.flushQueued(ledger);
      },
      remaining <= this.tailFlushMs ? 0 : this.tailFlushMs,
    );
    ledger.timer.unref?.();
  }

  private flushQueued(ledger: QQReplyLedger): void {
    void this.chain(ledger, async () => {
      if (!ledger.tail) return;
      const text = ledger.tail;
      ledger.tail = "";
      try {
        await this.sendNow(ledger, text, ledger.markdown);
      } catch (err) {
        if (ledger.canCarry && this.repliable(ledger)) ledger.tail = text;
        if (ledger.active) ledger.onSendFailed?.(err);
      }
    });
  }

  /** Reserve the sequence before each attempt, including markdown fallback and media. */
  private async sendBody(
    ledger: QQReplyLedger,
    body: { content: string; markdown?: string; fileInfo?: string; referenceIndex?: string },
  ): Promise<void> {
    this.assertActive(ledger);
    if (!ledger.bot || ledger.spent >= QQ_REPLY_BUDGET[ledger.kind]) throw noRepliableMessage();
    ledger.spent++;
    try {
      await ledger.bot.sendMessage(
        {
          kind: ledger.kind,
          openid: ledger.openid,
          msgId: ledger.msgId,
          msgSeq: ledger.spent,
          ...body,
        },
        () => this.assertActive(ledger),
      );
    } catch (err) {
      if (
        err instanceof QQApiError &&
        err.code !== undefined &&
        QQ_BODY_INDEPENDENT_SEND_CODES.has(err.code)
      ) {
        // The platform has stronger information about this anchor than the local clock.
        ledger.spent = QQ_REPLY_BUDGET[ledger.kind];
        ledger.canCarry = false;
      }
      throw err;
    }
  }

  private async sendNow(
    ledger: QQReplyLedger,
    text: string,
    markdown: boolean,
    quote = false,
  ): Promise<void> {
    const reference = quote && ledger.messageIndex ? { referenceIndex: ledger.messageIndex } : {};
    if (markdown) {
      try {
        await this.sendBody(ledger, { content: text, markdown: qqMarkdownOf(text), ...reference });
        return;
      } catch (err) {
        if (!(err instanceof QQApiError) || err.recovers || err.code === undefined) throw err;
        // Changing the body cannot fix a credential refusal. The transport has
        // already retried an expired token once.
        if (err.httpStatus === 401 || err.httpStatus === 403) throw err;
        if (ledger.spent >= QQ_REPLY_BUDGET[ledger.kind]) throw err;
      }
    }
    await this.sendBody(ledger, { content: text, ...reference });
  }

  /**
   * Appends to the chat's send chain. Two sends against one `msg_id` must reach the
   * platform in `msg_seq` order, and the chain never rejects — the caller's promise carries
   * the failure, and one failed send must not poison the chat's later ones.
   */
  private chain(ledger: QQReplyLedger, run: () => Promise<void>): Promise<void> {
    const result = (ledger.chain ?? Promise.resolve()).then(run);
    ledger.chain = result.catch(() => {});
    return result;
  }
}

/** The qq connector, contributed to messaging.connectors like any third-party one would be. */
@Component({
  contributes: {
    "MessagingModule.connectors": [
      {
        id: "messaging-qq.connector",
        channel: "qq",
      },
    ],
  },
})
export class QqMessaging {
  @Use() private readonly qq!: QQTransportHandle;
  @Use() private readonly tuning!: MessagingTuning;
  @Use() private readonly clock!: MessagingClock;
  @Bind("messaging-qq.connector") connector!: MessagingChannelConnector;
  setup() {
    const { qqTailFlushMs } = this.tuning;
    this.connector = new QQConnector(this.qq.transport, {
      ...(qqTailFlushMs !== undefined ? { tailFlushMs: qqTailFlushMs } : {}),
      now: () => this.clock.now().getTime(),
    });
  }
}

/** The QQ OpenAPI + gateway transport as a node, so a test stands in a fake for the network. */
@Interface()
export abstract class QQTransportHandle {
  abstract transport: Opaque<"QQTransport", QQTransport>;
}
@Module()
export class QQTransportProvider {
  @Provide() qqTransport!: QQTransportHandle;
  setup() {
    this.qqTransport = { transport: createQQTransport() };
  }
}
