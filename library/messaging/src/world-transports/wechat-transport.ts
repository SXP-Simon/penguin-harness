/**
 * WeChat Tencent iLink Live Transport:
 * - Auth live probe (`POST /ilink/bot/getconfig`) recognizing `-14` stale token & HTTP 401/403
 * - `POST /ilink/bot/getupdates` long-polling loop with opaque `get_updates_buf` cursor + backoff
 * - Automatic per-peer `context_token` tracking map (AstrBot-style protocol state)
 * - Inbound message normalization & media download (supporting optional AES-128-ECB decryption)
 * - Outbound `POST /ilink/bot/sendmessage` carrying `context_token` + AES-128-ECB media upload (`/ilink/bot/getuploadurl`)
 * - Graceful refusal when `context_token` is missing for the target peer
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
const ILINK_APP_ID = "bot";
const ILINK_CLIENT_VERSION = (1 << 16) | (0 << 8) | 0;
const WECHAT_STALE_TOKEN_CODE = -14;
const AES_KEY_BYTES = 16;

const ITEM_TEXT = 1;
const ITEM_IMAGE = 2;
const ITEM_VOICE = 3;
const ITEM_FILE = 4;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;
const UPLOAD_MEDIA_IMAGE = 1;
const UPLOAD_MEDIA_FILE = 3;

function randomUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
}

function paddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

function encryptEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseWeChatAesKey(aesKey: string): Buffer | null {
  try {
    const decoded = Buffer.from(aesKey, "base64");
    if (decoded.length === AES_KEY_BYTES) return decoded;
    const ascii = decoded.toString("ascii");
    if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(ascii)) {
      return Buffer.from(ascii, "hex");
    }
    if (/^[0-9a-fA-F]{32}$/.test(aesKey)) {
      return Buffer.from(aesKey, "hex");
    }
    return null;
  } catch {
    return null;
  }
}

function outboundAesKey(key: Buffer): string {
  return Buffer.from(key.toString("hex"), "utf8").toString("base64");
}

export class WeChatWorldTransport implements WorldPlatformTransport {
  readonly platform = "wechat" as const;
  readonly botId: string;

  private readonly botToken: string;
  private readonly userId: string;
  private readonly apiBaseUrl: string;
  private readonly secrets: string[];
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private cursor = "";
  /** Per-peer `context_token` protocol state map (AstrBot-style). */
  private readonly contextTokens = new Map<string, string>();

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.userId = (opts.credentials.appId ?? opts.botId ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.wechat);
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? 50);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;

    this.status = {
      platform: "wechat",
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

  /** Returns the latest tracked iLink `context_token` for a given peer `from_user_id`. */
  getContextToken(peerId: string): string | undefined {
    return this.contextTokens.get(peerId);
  }

  /** Allows explicit injection/restoration of a known per-peer `context_token`. */
  setContextToken(peerId: string, token: string): void {
    if (peerId && token) this.contextTokens.set(peerId, token);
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

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${this.botToken}`,
      "X-WECHAT-UIN": randomUin(),
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": String(ILINK_CLIENT_VERSION),
    };
  }

  private async postJson(
    pathStr: string,
    payload: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{
    httpOk: boolean;
    status: number;
    ret?: number;
    errmsg?: string;
    body: Record<string, unknown> | null;
  }> {
    const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? CALL_TIMEOUT_MS);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.apiBaseUrl}/${pathStr.replace(/^\/+/, "")}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        ...payload,
        base_info: { channel_version: "1.0.0", bot_agent: "PenguinHarness/1.0" },
      }),
      signal,
    });
    const text = await res.text().catch(() => "");
    let body: Record<string, unknown> | null = null;
    if (text) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) body = parsed;
      } catch {
        body = null;
      }
    }
    const retVal =
      typeof body?.ret === "number" && body.ret !== 0
        ? body.ret
        : typeof body?.errcode === "number"
          ? body.errcode
          : typeof body?.ret === "number"
            ? body.ret
            : undefined;
    const errmsg = typeof body?.errmsg === "string" ? body.errmsg : undefined;
    return {
      httpOk: res.ok,
      status: res.status,
      ...(retVal !== undefined ? { ret: retVal } : {}),
      ...(errmsg !== undefined ? { errmsg } : {}),
      body,
    };
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.botToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少微信 iLink Bot Token，请先完成扫码绑定或填入凭证。",
        fixHint: "通过微信扫码绑定获取有效 botToken 后再试。",
      };
    }

    try {
      const res = await this.postJson("ilink/bot/getconfig", { ilink_user_id: this.userId });
      if (!res.httpOk) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `微信 iLink 凭证校验失败：HTTP ${res.status}${res.errmsg ? ` (${redactSecrets(res.errmsg, this.secrets)})` : ""}`,
          fixHint: "请确认微信扫码生成的 botToken 未过期，必要时重新扫码绑定。",
          httpStatus: res.status,
        };
      }
      if (res.ret === WECHAT_STALE_TOKEN_CODE) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `微信 iLink 会话已过期或被撤销（ret=${res.ret}${res.errmsg ? `: ${redactSecrets(res.errmsg, this.secrets)}` : ""}）。`,
          fixHint: "请重新扫码刷新微信 iLink 登录凭证。",
          httpStatus: 401,
        };
      }
      const identityLabel = `微信 iLink Bot (${this.botId})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: "微信 iLink 凭证认证通过。",
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到微信 iLink 服务：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络与目标 iLink 服务地址是否可达。",
      };
    }
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollAbort = new AbortController();
    this.setStatus({
      state: "connected",
      reconnectAttempts: 0,
      lastConnectedAt: new Date().toISOString(),
      identityLabel: `微信 iLink Bot (${this.botId})`,
      lastError: undefined,
    });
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
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;
      try {
        const res = await this.postJson(
          "ilink/bot/getupdates",
          { get_updates_buf: this.cursor },
          { signal, timeoutMs: Math.max(5_000, this.pollIntervalMs + 5_000) },
        );
        if (this.stopped) break;
        if (!res.httpOk || (res.ret !== undefined && res.ret !== 0)) {
          throw new Error(
            res.errmsg ?? `iLink getupdates failed (status=${res.status}, ret=${res.ret ?? "unknown"})`,
          );
        }

        if (this.status.state !== "connected" || this.status.reconnectAttempts > 0) {
          this.setStatus({
            state: "connected",
            reconnectAttempts: 0,
            lastConnectedAt: new Date().toISOString(),
            lastError: undefined,
          });
        }

        const nextCursor = res.body?.get_updates_buf;
        if (typeof nextCursor === "string" && nextCursor !== "") {
          this.cursor = nextCursor;
        }

        const rawMsgs = Array.isArray(res.body?.msgs) ? res.body.msgs : [];
        for (const msg of rawMsgs) {
          if (!isRecord(msg)) continue;
          await this.dispatchInboundMessage(msg);
        }

        if (rawMsgs.length === 0) {
          await sleepAbortable(this.pollIntervalMs, signal);
        }
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        if (isAbortError(err)) {
          // Quiet long-poll timeout is normal on iLink; immediately continue polling.
          await sleepAbortable(this.pollIntervalMs, signal);
          continue;
        }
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

  private async dispatchInboundMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.message_type === MESSAGE_TYPE_BOT) return;
    const fromUserId = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
    if (!fromUserId) return;

    const contextToken =
      typeof msg.context_token === "string" && msg.context_token.trim() !== ""
        ? msg.context_token.trim()
        : undefined;
    if (contextToken) {
      this.contextTokens.set(fromUserId, contextToken);
    }

    const scopeKey = `wechat/${this.botId}/private/${fromUserId}`;
    const retain = this.opts.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
    const items = Array.isArray(msg.item_list) ? msg.item_list : [];

    const textParts: string[] = [];
    const attachments: WorldHistoryAttachment[] = [];

    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item.type === ITEM_TEXT && isRecord(item.text_item) && typeof item.text_item.text === "string") {
        textParts.push(item.text_item.text);
      } else if (item.type === ITEM_VOICE && isRecord(item.voice_item) && typeof item.voice_item.text === "string") {
        textParts.push(item.voice_item.text);
      } else if (item.type === ITEM_IMAGE && isRecord(item.image_item)) {
        const media = isRecord(item.image_item.media) ? item.image_item.media : {};
        const url = typeof media.full_url === "string" ? media.full_url : undefined;
        const aesKey =
          typeof item.image_item.aeskey === "string"
            ? item.image_item.aeskey
            : typeof media.aes_key === "string"
              ? media.aes_key
              : undefined;
        if (url) {
          const staged = await this.downloadWeChatMedia({
            scopeKey,
            url,
            aesKey,
            fileName: "wechat_image.png",
            kind: "image",
            retain,
          }).catch(() => null);
          if (staged) attachments.push(staged);
        }
      } else if (item.type === ITEM_FILE && isRecord(item.file_item)) {
        const media = isRecord(item.file_item.media) ? item.file_item.media : {};
        const url = typeof media.full_url === "string" ? media.full_url : undefined;
        const aesKey = typeof media.aes_key === "string" ? media.aes_key : undefined;
        const fileName =
          typeof item.file_item.file_name === "string" && item.file_item.file_name
            ? item.file_item.file_name
            : "wechat_file.bin";
        if (url) {
          const staged = await this.downloadWeChatMedia({
            scopeKey,
            url,
            aesKey,
            fileName,
            kind: "file",
            retain,
          }).catch(() => null);
          if (staged) attachments.push(staged);
        }
      }
    }

    const messageId =
      msg.message_id !== undefined && msg.message_id !== null
        ? String(msg.message_id)
        : `wx_${Date.now()}`;

    await this.opts.callbacks.onInbound({
      platform: "wechat",
      botId: this.botId,
      scopeKey,
      ...(contextToken ? { contextToken } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      frame: {
        id: messageId,
        from: fromUserId,
        chatId: fromUserId,
        senderId: fromUserId,
        chatKind: "private",
        text: textParts.join("\n").trim(),
        ...(contextToken ? { context_token: contextToken } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    });
  }

  private async downloadWeChatMedia(req: {
    scopeKey: string;
    url: string;
    aesKey?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    const res = await fetch(req.url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!res.ok) return null;
    let data: Buffer = Buffer.from(await res.arrayBuffer());
    if (req.aesKey) {
      const parsedKey = parseWeChatAesKey(req.aesKey);
      if (parsedKey) {
        data = decryptEcb(data, parsedKey);
      }
    }
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "wechat_image.png" : "wechat_file.bin",
    );
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(fileName, req.kind);
    if (this.opts.mediaStager) {
      return this.opts.mediaStager.stageInboundMedia({
        scopeKey: req.scopeKey,
        kind: req.kind,
        data,
        fileName,
        mimeType,
        retain: req.retain,
      });
    }
    return {
      kind: req.kind,
      label: fileName,
      fileName,
      mimeType,
      sizeBytes: data.length,
    };
  }

  async downloadAttachment(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null> {
    if (!req.url) return null;
    return this.downloadWeChatMedia({
      scopeKey: req.scopeKey,
      url: req.url,
      fileName: req.fileName,
      kind: req.kind,
      retain: req.retain,
    });
  }

  private async uploadWeChatMedia(
    toUserId: string,
    bytes: Buffer,
    mediaType: number,
  ): Promise<{ param: string; aesKey: Buffer; rawSize: number; cipherSize: number }> {
    const aesKey = randomBytes(AES_KEY_BYTES);
    const rawSize = bytes.length;
    const cipherSize = paddedSize(rawSize);
    const filekey = randomBytes(AES_KEY_BYTES).toString("hex");

    const handleRes = await this.postJson("ilink/bot/getuploadurl", {
      filekey,
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize: rawSize,
      rawfilemd5: createHash("md5").update(bytes).digest("hex"),
      filesize: cipherSize,
      no_need_thumb: true,
      aeskey: aesKey.toString("hex"),
    });
    if (!handleRes.httpOk || (handleRes.ret !== undefined && handleRes.ret !== 0) || !handleRes.body) {
      throw new Error(handleRes.errmsg ?? `获取微信上传地址失败 (HTTP ${handleRes.status})`);
    }
    const uploadUrl =
      typeof handleRes.body.upload_full_url === "string" && handleRes.body.upload_full_url.trim() !== ""
        ? handleRes.body.upload_full_url.trim()
        : typeof handleRes.body.upload_param === "string" && handleRes.body.upload_param !== ""
          ? `${this.apiBaseUrl}/c2c/upload?encrypted_query_param=${encodeURIComponent(handleRes.body.upload_param)}&filekey=${encodeURIComponent(filekey)}`
          : "";
    if (!uploadUrl) {
      throw new Error("微信上传接口未返回 upload_full_url 或 upload_param");
    }

    const encrypted = encryptEcb(bytes, aesKey);
    const cdnRes = await fetch(uploadUrl, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(encrypted),
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    });
    if (!cdnRes.ok) {
      throw new Error(`微信 CDN 上传失败 (HTTP ${cdnRes.status})`);
    }
    const param = cdnRes.headers.get("x-encrypted-param") ?? "";
    if (!param) {
      throw new Error("微信 CDN 未返回 x-encrypted-param 句柄");
    }
    return { param, aesKey, rawSize, cipherSize };
  }

  private async sendItem(
    toUserId: string,
    contextToken: string,
    item: Record<string, unknown>,
  ): Promise<{ ok: boolean; clientId: string; errorCode?: string; errorMessage?: string }> {
    const clientId = randomBytes(16).toString("hex");
    const res = await this.postJson("ilink/bot/sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: clientId,
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        item_list: [item],
        context_token: contextToken,
      },
    });
    if (!res.httpOk || (res.ret !== undefined && res.ret !== 0)) {
      return {
        ok: false,
        clientId,
        errorCode: `wechat_send_${res.ret ?? res.status}`,
        errorMessage: redactSecrets(
          res.errmsg ?? `微信消息发送失败 (status=${res.status}, ret=${res.ret ?? "unknown"})`,
          this.secrets,
        ),
      };
    }
    return { ok: true, clientId };
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const contextToken = (req.contextToken ?? this.contextTokens.get(req.chatId) ?? "").trim();
    if (!contextToken) {
      return {
        ok: false,
        errorCode: "wechat_context_token_missing",
        errorMessage:
          "微信发送失败：缺少该用户的有效互动 context_token，请等待用户先发来新消息后再回复。",
      };
    }

    const sentAttachments: WorldHistoryAttachment[] = [];
    let lastClientId: string | undefined;

    try {
      if (req.text.trim() !== "") {
        const sent = await this.sendItem(req.chatId, contextToken, {
          type: ITEM_TEXT,
          text_item: { text: req.text },
        });
        if (!sent.ok) {
          return { ok: false, errorCode: sent.errorCode, errorMessage: sent.errorMessage };
        }
        lastClientId = sent.clientId;
      }

      if (req.attachments && req.attachments.length > 0) {
        for (const att of req.attachments) {
          const bytes = await fs.readFile(att.filePath);
          const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
          const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
          const isImage = att.kind === "image";
          const uploaded = await this.uploadWeChatMedia(
            req.chatId,
            bytes,
            isImage ? UPLOAD_MEDIA_IMAGE : UPLOAD_MEDIA_FILE,
          );
          const item: Record<string, unknown> = isImage
            ? {
                type: ITEM_IMAGE,
                image_item: {
                  media: {
                    encrypt_query_param: uploaded.param,
                    aes_key: outboundAesKey(uploaded.aesKey),
                    encrypt_type: 1,
                  },
                  mid_size: uploaded.cipherSize,
                },
              }
            : {
                type: ITEM_FILE,
                file_item: {
                  media: {
                    encrypt_query_param: uploaded.param,
                    aes_key: outboundAesKey(uploaded.aesKey),
                    encrypt_type: 1,
                  },
                  file_name: fileName,
                  len: String(uploaded.rawSize),
                },
              };
          const sent = await this.sendItem(req.chatId, contextToken, item);
          if (!sent.ok) {
            return { ok: false, errorCode: sent.errorCode, errorMessage: sent.errorMessage };
          }
          lastClientId = sent.clientId;
          sentAttachments.push({
            kind: att.kind,
            label: fileName,
            fileName,
            mimeType,
            sizeBytes: bytes.length,
            mediaId: uploaded.param,
          });
        }
      }

      return {
        ok: true,
        ...(lastClientId ? { remoteMessageId: lastClientId } : {}),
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
      notice: "微信 iLink 协议暂不支持拉取远端历史消息，请开启本机聊天记录。",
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
    return {
      ok: false,
      action: req.action,
      errorCode: "unsupported_action",
      errorMessage: `微信 iLink 暂不支持动作 ${req.action}`,
    };
  }
}
