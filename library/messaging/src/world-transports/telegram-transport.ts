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
import type {
  WorldChatKind,
  WorldHistoryAttachment,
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
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private nextOffset: number | undefined;

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.telegram);
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? 50);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;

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
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => {});
      this.pollLoopPromise = null;
    }
    this.setStatus({ state: "disconnected" });
  }

  private async runPollLoop(): Promise<void> {
    const pollTimeoutSec = Math.max(1, Math.min(25, Math.ceil(this.pollIntervalMs / 1000)));
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;
      try {
        const res = await this.callMethod<unknown[]>(
          "getUpdates",
          {
            timeout: pollTimeoutSec,
            allowed_updates: ["message"],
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

  private async dispatchInboundUpdate(
    update: Record<string, unknown>,
    message: Record<string, unknown>,
  ): Promise<void> {
    const chat = isRecord(message.chat) ? message.chat : {};
    const chatType = typeof chat.type === "string" ? chat.type : "group";
    const chatKind: WorldChatKind = chatType === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
    const threadRaw = message.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const scopeKey = threadId
      ? `telegram/${this.botId}/${chatKind}/${chatId}/topic/${threadId}`
      : `telegram/${this.botId}/${chatKind}/${chatId}`;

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

    await this.opts.callbacks.onInbound({
      platform: "telegram",
      botId: this.botId,
      scopeKey,
      frame: update,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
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
        const res = await this.callMethod<{ message_id?: number }>("sendMessage", {
          chat_id: chatIdWire,
          text: req.text,
          ...(req.markdown ? { parse_mode: "Markdown" } : {}),
          ...(threadIdNum !== undefined ? { message_thread_id: threadIdNum } : {}),
          ...(replyToNum !== undefined ? { reply_to_message_id: replyToNum } : {}),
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
      if (req.action === "telegram.topic.create") {
        const name = String(req.args?.name ?? req.args?.title ?? "新话题").trim() || "新话题";
        const res = await this.callMethod<Record<string, unknown>>("createForumTopic", {
          chat_id: wireChatId(req.chatId),
          name,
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
        return {
          ok: true,
          action: req.action,
          result: res.result ?? { name },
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
