/**
 * Telegram Bot API Live Transport:
 * - Live probe (`GET /bot<token>/getMe`) with strict token redaction across all errors & logs
 * - `getUpdates` long-polling loop with monotonic `offset` tracking + exponential backoff
 * - Inbound message / forum-topic / DM-topic normalization + attachment download (`getFile` + `/file/bot<token>/<file_path>`)
 * - Outbound `sendMessage` / `sendPhoto` / `sendDocument` preserving `message_thread_id` & `reply_to_message_id`
 * - Platform actions: `telegram.topic.create` (`createForumTopic`), `reaction.add` (`setMessageReaction`)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { telegramHtmlOf } from "../telegram-html.js";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldOutboundButton,
  WorldQuotedMessage,
  WorldTransportStatusInfo,
} from "../world-vocabulary.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  computeReconnectDelayMs,
  guessMimeType,
  isAbortError,
  isRecord,
  normalizeBaseUrl,
  redactSecrets,
  sanitizeErrorText,
  sanitizeFileName,
  sleepAbortable,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
} from "./types.js";

const CALL_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const TELEGRAM_MAX_TEXT_CHARS = 4_096;
const TELEGRAM_DEFAULT_CHUNK_LIMIT = 3_800;
const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 800;
const MAX_QUOTED_TEXT_CHARS = 400;

interface PendingMediaGroup {
  key: string;
  scopeKey: string;
  firstUpdate: Record<string, unknown>;
  firstMessage: Record<string, unknown>;
  topicName?: string;
  quotedMessage?: WorldQuotedMessage;
  attachments: WorldHistoryAttachment[];
  caption?: string;
  captionEntities?: unknown[];
  messageIds: string[];
  timer: ReturnType<typeof setTimeout>;
}

function extractTelegramQuotedMessage(message: Record<string, unknown>): WorldQuotedMessage | undefined {
  const reply = isRecord(message.reply_to_message) ? message.reply_to_message : null;
  if (!reply) return undefined;
  const rawText =
    typeof reply.text === "string" && reply.text.trim() !== ""
      ? reply.text.trim()
      : typeof reply.caption === "string" && reply.caption.trim() !== ""
        ? reply.caption.trim()
        : "";
  // Telegram forum topic messages carry a synthetic reply_to_message pointing at forum_topic_created.
  if (reply.forum_topic_created && !rawText) return undefined;
  const hasMedia = Boolean(
    (Array.isArray(reply.photo) && reply.photo.length > 0) ||
      isRecord(reply.document) ||
      isRecord(reply.voice) ||
      isRecord(reply.audio) ||
      isRecord(reply.video) ||
      isRecord(reply.sticker) ||
      isRecord(reply.animation),
  );
  const resolvedText = rawText || (hasMedia ? "[附件]" : "");
  if (!resolvedText) return undefined;
  const id =
    reply.message_id !== undefined && reply.message_id !== null ? String(reply.message_id) : undefined;
  const replyFrom = isRecord(reply.from) ? reply.from : null;
  const firstName = typeof replyFrom?.first_name === "string" ? replyFrom.first_name.trim() : "";
  const lastName = typeof replyFrom?.last_name === "string" ? replyFrom.last_name.trim() : "";
  const username = typeof replyFrom?.username === "string" ? replyFrom.username.trim() : "";
  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
  const senderName = fullName || username || undefined;
  const clipped =
    resolvedText.length > MAX_QUOTED_TEXT_CHARS
      ? `${resolvedText.slice(0, MAX_QUOTED_TEXT_CHARS)}…`
      : resolvedText;
  return {
    ...(id ? { id } : {}),
    ...(senderName ? { senderName } : {}),
    text: clipped,
  };
}

/**
 * Splits a Telegram outbound message safely under Telegram's 4096-character limit
 * (leaving headroom for HTML entity expansion), preserving paragraph/line boundaries
 * and balanced fenced code blocks.
 */
export function splitTelegramMessage(
  rawText: string,
  maxChunkLen = TELEGRAM_DEFAULT_CHUNK_LIMIT,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n");
  const limit = Math.max(200, Math.min(TELEGRAM_MAX_TEXT_CHARS, Math.floor(maxChunkLen)));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;
  let openFenceLang: string | null = null;

  const updateFenceState = (segment: string, initialLang: string | null): string | null => {
    let lang = initialLang;
    for (const line of segment.split("\n")) {
      const m = /^\s*```([a-zA-Z0-9_+-]*)\s*$/.exec(line);
      if (m) {
        lang = lang === null ? (m[1] ?? "") : null;
      }
    }
    return lang;
  };

  while (remaining.length > 0) {
    const prefix = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : "";
    const closeReserve = 6;
    if (prefix.length + remaining.length <= limit) {
      chunks.push(prefix + remaining);
      break;
    }

    const bodyBudget = Math.max(64, limit - prefix.length - closeReserve);
    const windowStr = remaining.slice(0, bodyBudget);
    let cut = -1;

    const paraIdx = windowStr.lastIndexOf("\n\n");
    if (paraIdx >= Math.floor(bodyBudget * 0.4)) cut = paraIdx;
    if (cut < 0) {
      const nlIdx = windowStr.lastIndexOf("\n");
      if (nlIdx >= Math.floor(bodyBudget * 0.3)) cut = nlIdx;
    }
    if (cut < 0) {
      const spIdx = windowStr.lastIndexOf(" ");
      if (spIdx >= Math.floor(bodyBudget * 0.5)) cut = spIdx;
    }
    if (cut <= 0) cut = bodyBudget;

    const slice = remaining.slice(0, cut).replace(/\s+$/, "");
    const effectiveSlice = slice.length > 0 ? slice : remaining.slice(0, cut);
    const nextFenceLang = updateFenceState(effectiveSlice, openFenceLang);
    const suffix = nextFenceLang !== null ? "\n```" : "";
    chunks.push(prefix + effectiveSlice + suffix);

    openFenceLang = nextFenceLang;
    remaining = remaining.slice(cut).replace(/^\n+/, "");
  }

  return chunks.length > 0 ? chunks : [""];
}

interface TelegramEnvelope<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

function wireChatId(chatId: string): number | string {
  const trimmed = chatId.trim();
  const n = Number(trimmed);
  return trimmed !== "" && Number.isSafeInteger(n) ? n : trimmed;
}

function parseOptionalInt(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const n = Number(val.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

export class TelegramWorldTransport implements WorldPlatformTransport {
  readonly platform = "telegram" as const;
  readonly botId: string;

  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly secrets: string[];
  private readonly pollIntervalMs: number;
  private readonly isOfficialApi: boolean;
  private readonly explicitPollInterval: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly mediaGroupDebounceMs: number;

  private selfId: string | null = null;
  private selfUsername: string | null = null;
  private readonly topicNameCache = new Map<string, string>();
  private readonly mediaGroupBuffers = new Map<string, PendingMediaGroup>();

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private nextOffset: number | undefined;

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.telegram);
    this.isOfficialApi = this.apiBaseUrl === OFFICIAL_API_BASE_URLS.telegram;
    this.explicitPollInterval = typeof opts.endpoints?.pollIntervalMs === "number";
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? 150);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    const rawDebounce = (opts.endpoints as { mediaGroupDebounceMs?: unknown } | undefined)
      ?.mediaGroupDebounceMs;
    this.mediaGroupDebounceMs =
      typeof rawDebounce === "number" && Number.isFinite(rawDebounce) && rawDebounce >= 10
        ? Math.floor(rawDebounce)
        : DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;

    this.status = {
      platform: "telegram",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
    };
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
  }

  /** Exposed for observability & testing monotonic offset progression. */
  getNextOffset(): number | undefined {
    return this.nextOffset;
  }

  private setStatus(patch: Partial<WorldTransportStatusInfo>): void {
    const nextState = patch.state ?? this.status.state;
    const nextError =
      patch.lastError !== undefined
        ? redactSecrets(patch.lastError, this.secrets)
        : this.status.lastError;
    this.status = {
      ...this.status,
      ...patch,
      state: nextState,
      stateLabel: patch.stateLabel ?? TRANSPORT_STATE_LABELS[nextState],
      ...(nextError !== undefined ? { lastError: nextError } : {}),
    };
    if ("lastError" in patch && patch.lastError === undefined) {
      delete this.status.lastError;
    }
    this.opts.callbacks.onStatusChange?.(this.getStatus());
  }

  private methodUrl(method: string): string {
    return `${this.apiBaseUrl}/bot${this.botToken}/${method}`;
  }

  private async callMethod<T>(
    method: string,
    payload?: Record<string, unknown>,
    opts?: { httpMethod?: "GET" | "POST"; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; result?: T; errorCode?: number; description?: string }> {
    const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? CALL_TIMEOUT_MS);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    const httpMethod = opts?.httpMethod ?? "POST";
    const res = await fetch(this.methodUrl(method), {
      method: httpMethod,
      ...(httpMethod === "POST"
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload ?? {}),
          }
        : {}),
      signal,
    });
    const parsed = (await res.json().catch(() => null)) as TelegramEnvelope<T> | null;
    if (!res.ok || !parsed || parsed.ok !== true) {
      return {
        ok: false,
        status: res.status,
        errorCode: parsed?.error_code ?? res.status,
        description: redactSecrets(parsed?.description ?? `HTTP ${res.status}`, this.secrets),
      };
    }
    return {
      ok: true,
      status: res.status,
      result: parsed.result,
    };
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.botToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 Telegram Bot Token，请先从 @BotFather 获取后填入。",
        fixHint: "向 @BotFather 发送 /mybots 复制完整的 Bot Token（形如 123456:ABC...）。",
      };
    }

    try {
      const me = await this.callMethod<{
        id?: number;
        username?: string;
        first_name?: string;
        can_read_all_group_messages?: boolean;
      }>("getMe", undefined, { httpMethod: "GET" });

      if (!me.ok || !me.result) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `Telegram Bot Token 校验失败：${redactSecrets(me.description ?? `HTTP ${me.status}`, this.secrets)}`,
          fixHint: "请核对 @BotFather 颁发的完整 Token（不要漏掉数字前缀或冒号）。",
          httpStatus: me.status,
        };
      }

      if (me.result.id !== undefined) this.selfId = String(me.result.id);
      if (typeof me.result.username === "string" && me.result.username.trim()) {
        this.selfUsername = me.result.username.trim();
      }
      const identityLabel = me.result.username
        ? `@${me.result.username}`
        : `Telegram Bot #${me.result.id ?? this.botId}`;
      const permissionWarnings: string[] = [];
      if (me.result.can_read_all_group_messages === false) {
        permissionWarnings.push(
          "当前 Bot 开启了群组隐私模式（Privacy Mode），如需监听非 @ 群消息请在 @BotFather 中关闭。",
        );
      }

      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `Telegram 机器人 ${identityLabel} 凭证校验通过。`,
        httpStatus: 200,
        ...(permissionWarnings.length > 0 ? { permissionWarnings } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到 Telegram API：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理配置是否可以访问 Telegram 接口。",
      };
    }
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollAbort = new AbortController();
    this.setStatus({ state: "connecting", lastError: undefined });

    // Best-effort initial getMe to populate identity label before entering poll loop
    const me = await this.callMethod<{ id?: number; username?: string }>("getMe", undefined, {
      httpMethod: "GET",
      signal: this.pollAbort.signal,
    }).catch(() => null);
    if (this.stopped) return;

    if (me?.ok && me.result) {
      if (me.result.id !== undefined) this.selfId = String(me.result.id);
      if (typeof me.result.username === "string" && me.result.username.trim()) {
        this.selfUsername = me.result.username.trim();
      }
      const identityLabel = me.result.username
        ? `@${me.result.username}`
        : `Telegram Bot #${me.result.id ?? this.botId}`;
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        identityLabel,
        lastError: undefined,
      });
    } else {
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
      });
    }

    this.pollLoopPromise = this.runPollLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const pending of this.mediaGroupBuffers.values()) {
      clearTimeout(pending.timer);
    }
    this.mediaGroupBuffers.clear();
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => {});
      this.pollLoopPromise = null;
    }
    this.setStatus({ state: "disconnected" });
  }

  private async runPollLoop(): Promise<void> {
    const pollTimeoutSec =
      this.isOfficialApi && !this.explicitPollInterval
        ? 20
        : Math.max(1, Math.min(25, Math.ceil(this.pollIntervalMs / 1000)));
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;
      try {
        const res = await this.callMethod<unknown[]>(
          "getUpdates",
          {
            timeout: pollTimeoutSec,
            allowed_updates: ["message", "callback_query"],
            ...(this.nextOffset !== undefined ? { offset: this.nextOffset } : {}),
          },
          { signal, timeoutMs: (pollTimeoutSec + 10) * 1000 },
        );

        if (this.stopped) break;
        if (!res.ok) {
          throw new Error(res.description ?? `HTTP ${res.status}`);
        }

        if (this.status.state !== "connected" || this.status.reconnectAttempts > 0) {
          this.setStatus({
            state: "connected",
            reconnectAttempts: 0,
            lastConnectedAt: new Date().toISOString(),
            lastError: undefined,
          });
        }

        const updates = Array.isArray(res.result) ? res.result : [];
        for (const item of updates) {
          if (!isRecord(item)) continue;
          const updateId = typeof item.update_id === "number" ? item.update_id : undefined;
          if (updateId !== undefined) {
            this.nextOffset =
              this.nextOffset === undefined ? updateId + 1 : Math.max(this.nextOffset, updateId + 1);
          }
          if (isRecord(item.message)) {
            await this.dispatchInboundUpdate(item, item.message);
          } else if (isRecord(item.callback_query)) {
            await this.dispatchCallbackQuery(item, item.callback_query);
          }
        }

        if (updates.length === 0) {
          await sleepAbortable(this.pollIntervalMs, signal);
        }
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.status.reconnectAttempts + 1;
        this.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: sanitizeErrorText(err, this.secrets),
        });
        const delayMs = computeReconnectDelayMs(attempts, this.reconnectBaseMs, this.reconnectMaxMs);
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  private extractAndCacheTopicName(
    chatId: string,
    threadId: string | undefined,
    message: Record<string, unknown>,
  ): string | undefined {
    if (!threadId) return undefined;
    const key = `${chatId}:${threadId}`;
    const created = isRecord(message.forum_topic_created) ? message.forum_topic_created : null;
    const edited = isRecord(message.forum_topic_edited) ? message.forum_topic_edited : null;
    const replyMsg = isRecord(message.reply_to_message) ? message.reply_to_message : null;
    const replyCreated = replyMsg && isRecord(replyMsg.forum_topic_created) ? replyMsg.forum_topic_created : null;
    const replyEdited = replyMsg && isRecord(replyMsg.forum_topic_edited) ? replyMsg.forum_topic_edited : null;
    const candidate =
      (typeof edited?.name === "string" && edited.name.trim()) ||
      (typeof created?.name === "string" && created.name.trim()) ||
      (typeof replyEdited?.name === "string" && replyEdited.name.trim()) ||
      (typeof replyCreated?.name === "string" && replyCreated.name.trim()) ||
      "";
    if (candidate) {
      this.topicNameCache.set(key, candidate);
      return candidate;
    }
    return this.topicNameCache.get(key);
  }

  private async dispatchCallbackQuery(
    update: Record<string, unknown>,
    cq: Record<string, unknown>,
  ): Promise<void> {
    const cqId = cq.id !== undefined && cq.id !== null ? String(cq.id) : "";
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatType = typeof chat.type === "string" ? chat.type : "group";
    const chatKind: WorldChatKind = chatType === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const scopeKey = threadId
      ? `telegram/${this.botId}/${chatKind}/${chatId}/topic/${threadId}`
      : `telegram/${this.botId}/${chatKind}/${chatId}`;

    if (cqId) {
      void this.callMethod("answerCallbackQuery", { callback_query_id: cqId }, { timeoutMs: 5_000 }).catch(() => {});
    }

    await this.opts.callbacks.onInbound({
      platform: "telegram",
      botId: this.botId,
      scopeKey,
      ...(cqId ? { interactionId: cqId } : {}),
      frame: update,
    });
  }

  private async dispatchInboundUpdate(
    update: Record<string, unknown>,
    message: Record<string, unknown>,
  ): Promise<void> {
    const from = isRecord(message.from) ? message.from : {};
    const fromId = from.id !== undefined && from.id !== null ? String(from.id) : "";
    if (from.is_bot === true || (this.selfId !== null && fromId === this.selfId)) {
      return;
    }

    const chat = isRecord(message.chat) ? message.chat : {};
    const chatType = typeof chat.type === "string" ? chat.type : "group";
    const chatKind: WorldChatKind = chatType === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
    const threadRaw = message.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const scopeKey = threadId
      ? `telegram/${this.botId}/${chatKind}/${chatId}/topic/${threadId}`
      : `telegram/${this.botId}/${chatKind}/${chatId}`;
    const topicName = this.extractAndCacheTopicName(chatId, threadId, message);

    const attachments: WorldHistoryAttachment[] = [];
    const retain = this.opts.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;

    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const photos = message.photo.filter(isRecord);
      const largest = photos.sort(
        (a, b) =>
          (Number(b.file_size ?? 0) || Number(b.width ?? 0) * Number(b.height ?? 0)) -
          (Number(a.file_size ?? 0) || Number(a.width ?? 0) * Number(a.height ?? 0)),
      )[0];
      if (largest && typeof largest.file_id === "string") {
        const staged = await this.downloadAttachment({
          scopeKey,
          mediaId: largest.file_id,
          fileName: `photo_${largest.file_id.slice(-8)}.jpg`,
          kind: "image",
          retain,
        }).catch(() => null);
        if (staged) attachments.push(staged);
      }
    }

    if (isRecord(message.document) && typeof message.document.file_id === "string") {
      const docName =
        typeof message.document.file_name === "string" ? message.document.file_name : "document.bin";
      const staged = await this.downloadAttachment({
        scopeKey,
        mediaId: message.document.file_id,
        fileName: docName,
        kind: "file",
        retain,
      }).catch(() => null);
      if (staged) attachments.push(staged);
    }

    if (isRecord(message.voice) && typeof message.voice.file_id === "string") {
      const staged = await this.downloadAttachment({
        scopeKey,
        mediaId: message.voice.file_id,
        fileName: `voice_${message.voice.file_id.slice(-8)}.ogg`,
        kind: "voice",
        retain,
      }).catch(() => null);
      if (staged) attachments.push(staged);
    }

    if (isRecord(message.audio) && typeof message.audio.file_id === "string") {
      const audioName =
        typeof message.audio.file_name === "string"
          ? message.audio.file_name
          : `audio_${message.audio.file_id.slice(-8)}.mp3`;
      const staged = await this.downloadAttachment({
        scopeKey,
        mediaId: message.audio.file_id,
        fileName: audioName,
        kind: "voice",
        retain,
      }).catch(() => null);
      if (staged) attachments.push(staged);
    }

    const quotedMessage = extractTelegramQuotedMessage(message);
    const mediaGroupId =
      typeof message.media_group_id === "string" && message.media_group_id.trim() !== ""
        ? message.media_group_id.trim()
        : "";

    if (mediaGroupId) {
      const groupKey = `${chatId}:${threadId ?? ""}:${mediaGroupId}`;
      const msgCaption =
        typeof message.caption === "string" && message.caption.trim() !== ""
          ? message.caption
          : typeof message.text === "string" && message.text.trim() !== ""
            ? message.text
            : undefined;
      const msgCaptionEntities = Array.isArray(message.caption_entities)
        ? message.caption_entities
        : Array.isArray(message.entities)
          ? message.entities
          : undefined;
      const msgId =
        message.message_id !== undefined && message.message_id !== null
          ? String(message.message_id)
          : "";

      const existing = this.mediaGroupBuffers.get(groupKey);
      if (existing) {
        clearTimeout(existing.timer);
        if (attachments.length > 0) {
          existing.attachments.push(...attachments);
        }
        if (!existing.caption && msgCaption) {
          existing.caption = msgCaption;
          if (msgCaptionEntities) existing.captionEntities = msgCaptionEntities;
        }
        if (!existing.quotedMessage && quotedMessage) {
          existing.quotedMessage = quotedMessage;
        }
        if (!existing.topicName && topicName) {
          existing.topicName = topicName;
        }
        if (msgId) existing.messageIds.push(msgId);
        existing.timer = setTimeout(() => {
          void this.flushMediaGroup(groupKey);
        }, this.mediaGroupDebounceMs);
      } else {
        const timer = setTimeout(() => {
          void this.flushMediaGroup(groupKey);
        }, this.mediaGroupDebounceMs);
        this.mediaGroupBuffers.set(groupKey, {
          key: groupKey,
          scopeKey,
          firstUpdate: update,
          firstMessage: message,
          ...(topicName ? { topicName } : {}),
          ...(quotedMessage ? { quotedMessage } : {}),
          attachments: [...attachments],
          ...(msgCaption ? { caption: msgCaption } : {}),
          ...(msgCaptionEntities ? { captionEntities: msgCaptionEntities } : {}),
          messageIds: msgId ? [msgId] : [],
          timer,
        });
      }
      return;
    }

    const enrichedUpdate: Record<string, unknown> = {
      ...update,
      ...(topicName
        ? {
            message: {
              ...message,
              _world_topic_name: topicName,
            },
          }
        : {}),
      ...(quotedMessage ? { quotedMessage } : {}),
    };

    await this.opts.callbacks.onInbound({
      platform: "telegram",
      botId: this.botId,
      scopeKey,
      frame: enrichedUpdate,
      ...(quotedMessage ? { quotedMessage } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  private async flushMediaGroup(groupKey: string): Promise<void> {
    const entry = this.mediaGroupBuffers.get(groupKey);
    if (!entry) return;
    this.mediaGroupBuffers.delete(groupKey);
    if (this.stopped) return;

    const mergedMessage: Record<string, unknown> = {
      ...entry.firstMessage,
      ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
      ...(entry.captionEntities ? { caption_entities: entry.captionEntities } : {}),
      ...(entry.topicName ? { _world_topic_name: entry.topicName } : {}),
      ...(entry.messageIds.length > 0 ? { _world_media_group_ids: entry.messageIds } : {}),
    };
    const mergedFrame: Record<string, unknown> = {
      ...entry.firstUpdate,
      message: mergedMessage,
      ...(entry.quotedMessage ? { quotedMessage: entry.quotedMessage } : {}),
    };

    try {
      await this.opts.callbacks.onInbound({
        platform: "telegram",
        botId: this.botId,
        scopeKey: entry.scopeKey,
        frame: mergedFrame,
        ...(entry.quotedMessage ? { quotedMessage: entry.quotedMessage } : {}),
        ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
      });
    } catch (err) {
      this.opts.callbacks.log?.(
        `[world-transport:telegram:${this.botId}] media_group flush error: ${sanitizeErrorText(err, this.secrets)}`,
      );
    }
  }

  async downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    let filePath = req.url;
    if (!filePath && req.mediaId) {
      const info = await this.callMethod<{ file_path?: string }>("getFile", { file_id: req.mediaId });
      if (!info.ok || !info.result?.file_path) return null;
      filePath = `${this.apiBaseUrl}/file/bot${this.botToken}/${info.result.file_path.replace(/^\/+/, "")}`;
    }
    if (!filePath) return null;

    const res = await fetch(filePath, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "telegram_photo.jpg" : "telegram_file.bin",
    );
    if (this.opts.mediaStager) {
      return this.opts.mediaStager.stageInboundMedia({
        scopeKey: req.scopeKey,
        kind: req.kind,
        data,
        fileName,
        mimeType,
        mediaId: req.mediaId,
        retain: req.retain,
      });
    }
    return {
      kind: req.kind,
      label: fileName,
      fileName,
      mimeType,
      sizeBytes: data.length,
      ...(req.mediaId ? { mediaId: req.mediaId } : {}),
    };
  }

  async sendTyping(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
  }): Promise<void> {
    if (!this.botToken) return;
    const chatIdWire = wireChatId(req.chatId);
    const threadIdNum = parseOptionalInt(req.threadId);
    try {
      await this.callMethod(
        "sendChatAction",
        {
          chat_id: chatIdWire,
          action: "typing",
          ...(threadIdNum !== undefined ? { message_thread_id: threadIdNum } : {}),
        },
        { timeoutMs: 5_000 },
      );
    } catch {
      // Best-effort typing indicator
    }
  }

  private async sendFormattedTextChunk(args: {
    chatIdWire: number | string;
    text: string;
    markdown: boolean;
    threadIdNum?: number;
    replyToNum?: number;
    buttons?: WorldOutboundButton[][];
  }): Promise<{ ok: boolean; status: number; result?: { message_id?: number }; errorCode?: number; description?: string }> {
    const replyMarkup =
      args.buttons && args.buttons.length > 0
        ? {
            inline_keyboard: args.buttons.map((row) =>
              row.map((btn) => ({
                text: btn.label,
                callback_data: btn.callbackData.slice(0, 64),
              })),
            ),
          }
        : undefined;
    const basePayload = {
      chat_id: args.chatIdWire,
      ...(args.threadIdNum !== undefined ? { message_thread_id: args.threadIdNum } : {}),
      ...(args.replyToNum !== undefined ? { reply_to_message_id: args.replyToNum } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };

    if (args.markdown) {
      let renderedHtml = "";
      try {
        renderedHtml = telegramHtmlOf(args.text);
      } catch {
        renderedHtml = "";
      }
      if (renderedHtml && renderedHtml.length <= TELEGRAM_MAX_TEXT_CHARS) {
        const htmlRes = await this.callMethod<{ message_id?: number }>("sendMessage", {
          ...basePayload,
          text: renderedHtml,
          parse_mode: "HTML",
        });
        if (htmlRes.ok) return htmlRes;
        if (htmlRes.status !== 400 && htmlRes.errorCode !== 400) {
          return htmlRes;
        }
      }
    }

    return this.callMethod<{ message_id?: number }>("sendMessage", {
      ...basePayload,
      text: args.text.slice(0, TELEGRAM_MAX_TEXT_CHARS),
    });
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const chatIdWire = wireChatId(req.chatId);
    const threadIdNum = parseOptionalInt(req.threadId);
    const replyToNum = req.mode === "reply" ? parseOptionalInt(req.replyToMessageId) : undefined;
    const sentAttachments: WorldHistoryAttachment[] = [];
    let lastMessageId: string | undefined;

    try {
      if (req.attachments && req.attachments.length > 0) {
        for (const att of req.attachments) {
          const bytes = await fs.readFile(att.filePath);
          const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
          const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
          const method = att.kind === "image" ? "sendPhoto" : "sendDocument";
          const field = att.kind === "image" ? "photo" : "document";

          const form = new FormData();
          form.append("chat_id", String(chatIdWire));
          if (threadIdNum !== undefined) form.append("message_thread_id", String(threadIdNum));
          if (replyToNum !== undefined) form.append("reply_to_message_id", String(replyToNum));
          form.append(field, new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);

          const res = await fetch(this.methodUrl(method), {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
          });
          const parsed = (await res.json().catch(() => null)) as TelegramEnvelope<{
            message_id?: number;
          }> | null;
          if (!res.ok || !parsed?.ok) {
            return {
              ok: false,
              errorCode: `telegram_${method}_${parsed?.error_code ?? res.status}`,
              errorMessage: redactSecrets(
                parsed?.description ?? `Telegram 附件发送失败 (HTTP ${res.status})`,
                this.secrets,
              ),
            };
          }
          if (parsed.result?.message_id !== undefined) {
            lastMessageId = String(parsed.result.message_id);
          }
          sentAttachments.push({
            kind: att.kind,
            label: fileName,
            fileName,
            mimeType,
            sizeBytes: bytes.length,
          });
        }
      }

      if (req.text.trim() !== "") {
        const chunks = splitTelegramMessage(req.text, TELEGRAM_DEFAULT_CHUNK_LIMIT);
        for (let idx = 0; idx < chunks.length; idx++) {
          const chunk = chunks[idx]!;
          const isLast = idx === chunks.length - 1;
          const res = await this.sendFormattedTextChunk({
            chatIdWire,
            text: chunk,
            markdown: req.markdown !== false,
            ...(threadIdNum !== undefined ? { threadIdNum } : {}),
            ...(idx === 0 && replyToNum !== undefined ? { replyToNum } : {}),
            ...(isLast && req.buttons && req.buttons.length > 0 ? { buttons: req.buttons } : {}),
          });
          if (!res.ok) {
            return {
              ok: false,
              errorCode: `telegram_send_${res.errorCode ?? res.status}`,
              errorMessage: redactSecrets(
                res.description ?? `Telegram 消息发送失败 (HTTP ${res.status})`,
                this.secrets,
              ),
            };
          }
          if (res.result?.message_id !== undefined) {
            lastMessageId = String(res.result.message_id);
          }
        }
      }

      return {
        ok: true,
        ...(lastMessageId ? { remoteMessageId: lastMessageId } : {}),
        ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
        errorMessage: sanitizeErrorText(err, this.secrets),
        uncertain: isAbortError(err),
      };
    }
  }

  async fetchHistory(_req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult> {
    return {
      ok: true,
      supported: false,
      source: "none",
      messages: [],
      notice: "Telegram Bot API 不支持拉取远端聊天历史，请开启本机聊天记录。",
    };
  }

  async callAction(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  }): Promise<WorldTransportActionResult> {
    try {
      if (req.action === "telegram.chat.info") {
        const chatIdWire = wireChatId(req.chatId);
        const chatRes = await this.callMethod<Record<string, unknown>>("getChat", {
          chat_id: chatIdWire,
        });
        if (!chatRes.ok || !chatRes.result) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_chat_info_${chatRes.errorCode ?? chatRes.status}`,
            errorMessage: redactSecrets(
              chatRes.description ?? `查询 Telegram 聊天信息失败 (HTTP ${chatRes.status})`,
              this.secrets,
            ),
          };
        }
        let botMember: Record<string, unknown> | undefined;
        let selfIdNum = parseOptionalInt(this.selfId ?? undefined);
        if (selfIdNum === undefined) {
          const me = await this.callMethod<{ id?: number; username?: string }>("getMe", undefined, {
            httpMethod: "GET",
          }).catch(() => null);
          if (me?.ok && me.result?.id !== undefined) {
            this.selfId = String(me.result.id);
            selfIdNum = me.result.id;
            if (typeof me.result.username === "string") this.selfUsername = me.result.username;
          }
        }
        if (selfIdNum !== undefined) {
          const memRes = await this.callMethod<Record<string, unknown>>("getChatMember", {
            chat_id: chatIdWire,
            user_id: selfIdNum,
          }).catch(() => null);
          if (memRes?.ok && memRes.result) {
            botMember = memRes.result;
          }
        }
        const chatObj = chatRes.result;
        return {
          ok: true,
          action: req.action,
          result: {
            chatId: String(chatObj.id ?? req.chatId),
            type: typeof chatObj.type === "string" ? chatObj.type : req.chatKind,
            ...(typeof chatObj.title === "string" ? { title: chatObj.title } : {}),
            ...(typeof chatObj.username === "string" ? { username: chatObj.username } : {}),
            isForum: Boolean(chatObj.is_forum),
            ...(botMember
              ? {
                  botStatus: typeof botMember.status === "string" ? botMember.status : undefined,
                  canManageTopics: Boolean(botMember.can_manage_topics),
                  canDeleteMessages: Boolean(botMember.can_delete_messages),
                  canManageChat: Boolean(botMember.can_manage_chat),
                  canPinMessages: Boolean(botMember.can_pin_messages),
                }
              : {}),
            scopeKey: req.scopeKey,
          },
        };
      }

      if (req.action === "telegram.topic.create") {
        const name = String(req.args?.name ?? req.args?.title ?? "新话题").trim() || "新话题";
        const res = await this.callMethod<Record<string, unknown>>("createForumTopic", {
          chat_id: wireChatId(req.chatId),
          name: name.slice(0, 128),
        });
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_topic_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `创建 Telegram Forum 话题失败 (HTTP ${res.status})`,
              this.secrets,
            ),
          };
        }
        const createdThreadId =
          res.result?.message_thread_id !== undefined && res.result?.message_thread_id !== null
            ? String(res.result.message_thread_id)
            : undefined;
        const resolvedName = typeof res.result?.name === "string" ? res.result.name : name;
        if (createdThreadId) {
          this.topicNameCache.set(`${req.chatId}:${createdThreadId}`, resolvedName);
        }
        return {
          ok: true,
          action: req.action,
          result: {
            ...(res.result ?? { name: resolvedName }),
            ...(createdThreadId
              ? {
                  threadId: createdThreadId,
                  scopeKey: `telegram/${this.botId}/group/${req.chatId}/topic/${createdThreadId}`,
                }
              : {}),
          },
        };
      }

      if (req.action === "telegram.callback.answer") {
        const callbackQueryId = String(
          req.args?.callbackQueryId ?? req.args?.callback_query_id ?? req.eventId ?? "",
        ).trim();
        if (!callbackQueryId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_callback_query_id",
            errorMessage: "缺少 callbackQueryId，无法应答 Telegram 内联按钮回调。",
          };
        }
        const text = typeof req.args?.text === "string" ? req.args.text.trim() : undefined;
        const showAlert = req.args?.showAlert === true || req.args?.show_alert === true;
        const res = await this.callMethod<unknown>("answerCallbackQuery", {
          callback_query_id: callbackQueryId,
          ...(text ? { text: text.slice(0, 200) } : {}),
          ...(showAlert ? { show_alert: true } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_callback_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `应答 Telegram 回调失败 (HTTP ${res.status})`,
              this.secrets,
            ),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { callbackQueryId, answered: true },
        };
      }

      if (req.action === "telegram.message.edit") {
        const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
        const text = String(req.args?.text ?? req.args?.content ?? "").trim();
        if (messageId === undefined) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少有效的 Telegram 数字消息 ID，无法编辑消息。",
          };
        }
        if (!text) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_content",
            errorMessage: "缺少修改后的消息内容（text / content）。",
          };
        }
        const chatIdWire = wireChatId(req.chatId);
        const clearButtons = req.args?.clearButtons === true;
        const editExtra: Record<string, unknown> = clearButtons
          ? { reply_markup: { inline_keyboard: [] } }
          : {};
        let htmlText = "";
        try {
          htmlText = telegramHtmlOf(text);
        } catch {
          htmlText = "";
        }
        let res = htmlText
          ? await this.callMethod<Record<string, unknown>>("editMessageText", {
              chat_id: chatIdWire,
              message_id: messageId,
              text: htmlText.slice(0, TELEGRAM_MAX_TEXT_CHARS),
              parse_mode: "HTML",
              ...editExtra,
            })
          : null;
        if (!res || (!res.ok && (res.status === 400 || res.errorCode === 400))) {
          res = await this.callMethod<Record<string, unknown>>("editMessageText", {
            chat_id: chatIdWire,
            message_id: messageId,
            text: text.slice(0, TELEGRAM_MAX_TEXT_CHARS),
            ...editExtra,
          });
        }
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_edit_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `编辑 Telegram 消息失败 (HTTP ${res.status})`,
              this.secrets,
            ),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { chatId: req.chatId, messageId, edited: true, text },
        };
      }

      if (req.action === "telegram.message.delete") {
        const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
        if (messageId === undefined) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少有效的 Telegram 数字消息 ID，无法撤回消息。",
          };
        }
        const res = await this.callMethod<unknown>("deleteMessage", {
          chat_id: wireChatId(req.chatId),
          message_id: messageId,
        });
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_delete_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `撤回 Telegram 消息失败 (HTTP ${res.status})`,
              this.secrets,
            ),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { chatId: req.chatId, messageId, deleted: true },
        };
      }

      if (req.action === "reaction.add") {
        const messageId = parseOptionalInt(String(req.args?.messageId ?? req.eventId ?? ""));
        const emoji = String(req.args?.emoji ?? "👍").trim();
        if (messageId === undefined) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少有效的 Telegram 数字消息 ID，无法添加表情回应。",
          };
        }
        const res = await this.callMethod<unknown>("setMessageReaction", {
          chat_id: wireChatId(req.chatId),
          message_id: messageId,
          reaction: [{ type: "emoji", emoji }],
        });
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `telegram_reaction_${res.errorCode ?? res.status}`,
            errorMessage: redactSecrets(
              res.description ?? `Telegram 表情回应失败 (HTTP ${res.status})`,
              this.secrets,
            ),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { messageId, emoji, ok: true },
        };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `Telegram 平台暂不支持动作 ${req.action}`,
      };
    } catch (err) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_error",
        errorMessage: sanitizeErrorText(err, this.secrets),
      };
    }
  }
}
