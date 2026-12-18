/**
 * Feishu (Lark) Live Transport:
 * - Tenant access token exchange & early refresh (`POST /open-apis/auth/v3/tenant_access_token/internal`)
 * - Live probe (`tenant_access_token` + `GET /open-apis/bot/v3/info`)
 * - Persistent WebSocket long connection (via configured `gatewayUrl` or `POST /callback/ws/endpoint`)
 *   with heartbeat & half-open drop exponential backoff auto-reconnect
 * - Inbound `im.message.receive_v1` (preserving `chat_id`, `thread_id`/`root_id`, `mentions`, image/file keys)
 *   + attachment download (`GET /open-apis/im/v1/messages/:mid/resources/:key`)
 * - Outbound send (`POST /open-apis/im/v1/messages`) / reply (`POST /open-apis/im/v1/messages/:mid/reply`)
 *   + multipart image/file upload (`/open-apis/im/v1/images` & `/open-apis/im/v1/files`)
 * - Remote history (`GET /open-apis/im/v1/messages?container_id_type=chat|thread&container_id=...`)
 * - Platform actions: `feishu.card.update`, `reaction.add`
 */
import fs from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "undici";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldHistoryMessage,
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
const TOKEN_REFRESH_MARGIN_SEC = 60;

const FEISHU_FILE_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  opus: "opus",
  mp4: "mp4",
  pdf: "pdf",
  doc: "doc",
  docx: "doc",
  xls: "xls",
  xlsx: "xls",
  ppt: "ppt",
  pptx: "ppt",
};

function feishuFileTypeOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return "stream";
  return FEISHU_FILE_TYPE_BY_EXT[fileName.slice(dot + 1).toLowerCase()] ?? "stream";
}

function buildFeishuMarkdownCard(markdownText: string): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    body: {
      elements: [{ tag: "markdown", content: markdownText }],
    },
  };
}

export class FeishuWorldTransport implements WorldPlatformTransport {
  readonly platform = "feishu" as const;
  readonly botId: string;

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly heartbeatMs: number;

  private cachedToken = "";
  private tokenExpiresAtMs = 0;
  private tokenInFlight: Promise<string> | null = null;
  private resolvedGatewayUrl: string | null = null;
  private botOpenId: string | null = null;

  private ws: WebSocket | null = null;
  private stopped = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingPong = false;

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.appId = (opts.credentials.appId ?? opts.botId ?? "").trim();
    this.appSecret = (opts.credentials.appSecret ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.feishu);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    this.heartbeatMs = opts.endpoints?.heartbeatMs ?? 15_000;

    this.status = {
      platform: "feishu",
      botId: this.botId,
      mode: "live",
      state: "disconnected",
      stateLabel: TRANSPORT_STATE_LABELS.disconnected,
      reconnectAttempts: 0,
      apiBaseUrl: this.apiBaseUrl,
      ...(this.configuredGatewayUrl ? { gatewayUrl: this.configuredGatewayUrl } : {}),
    };
  }

  getStatus(): WorldTransportStatusInfo {
    return { ...this.status };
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

  private async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken !== "" && Date.now() < this.tokenExpiresAtMs) {
      return this.cachedToken;
    }
    if (!this.appId || !this.appSecret) {
      throw new Error("缺少飞书应用的 App ID 或 App Secret");
    }
    if (!this.tokenInFlight) {
      this.tokenInFlight = (async () => {
        const res = await fetch(
          `${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const code = typeof body?.code === "number" ? body.code : undefined;
        const token = typeof body?.tenant_access_token === "string" ? body.tenant_access_token : "";
        if (!res.ok || (code !== undefined && code !== 0) || token === "") {
          const msg = typeof body?.msg === "string" ? body.msg : `HTTP ${res.status}`;
          const err = new Error(`飞书应用凭证校验失败：${redactSecrets(msg, this.secrets)}`);
          (err as { httpStatus?: number }).httpStatus = res.status;
          throw err;
        }
        const expire = Number(body?.expire);
        const seconds = Number.isFinite(expire) && expire > 0 ? Math.min(expire, 7200) : 7200;
        this.cachedToken = token;
        this.tokenExpiresAtMs = Date.now() + Math.max(seconds - TOKEN_REFRESH_MARGIN_SEC, 1) * 1000;
        return token;
      })().finally(() => {
        this.tokenInFlight = null;
      });
    }
    return this.tokenInFlight;
  }

  private async apiJson<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PATCH",
    pathStr: string,
    body?: Record<string, unknown>,
    retried = false,
  ): Promise<{ ok: boolean; status: number; code?: number; msg?: string; data?: T; raw?: Record<string, unknown> }> {
    const token = await this.getTenantAccessToken(retried);
    const res = await fetch(`${this.apiBaseUrl}${pathStr}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (res.status === 401 && !retried) {
      this.tokenExpiresAtMs = 0;
      return this.apiJson<T>(method, pathStr, body, true);
    }
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const code = typeof parsed?.code === "number" ? parsed.code : undefined;
    const msg = typeof parsed?.msg === "string" ? parsed.msg : undefined;
    const ok = res.ok && (code === undefined || code === 0);
    return {
      ok,
      status: res.status,
      ...(code !== undefined ? { code } : {}),
      ...(msg !== undefined ? { msg } : {}),
      data: parsed?.data as T | undefined,
      ...(parsed ? { raw: parsed } : {}),
    };
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.configuredGatewayUrl) return this.configuredGatewayUrl;
    if (this.resolvedGatewayUrl) return this.resolvedGatewayUrl;
    const res = await fetch(`${this.apiBaseUrl}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const data = isRecord(parsed?.data) ? parsed.data : {};
    const wsUrl = typeof data.URL === "string" ? data.URL : typeof data.url === "string" ? data.url : "";
    if (!res.ok || !wsUrl) {
      throw new Error(`获取飞书长连接地址失败 (HTTP ${res.status})`);
    }
    this.resolvedGatewayUrl = wsUrl;
    this.setStatus({ gatewayUrl: wsUrl });
    return wsUrl;
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.appId || !this.appSecret) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少飞书应用的 App ID 或 App Secret，请先补全。",
        fixHint: "前往飞书开放平台 → 凭证与基础信息 复制 App ID 与 App Secret。",
      };
    }

    try {
      await this.getTenantAccessToken(true);
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "credential.verify",
        detail: sanitizeErrorText(err, this.secrets),
        fixHint: "请确认飞书 App ID、App Secret 正确无误，且应用已在开放平台启用。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    try {
      const info = await this.apiJson("GET", "/open-apis/bot/v3/info");
      if (!info.ok) {
        return {
          ok: false,
          stage: "permission.check",
          detail: redactSecrets(
            `飞书凭证有效，但查询机器人信息失败：${info.msg ?? `HTTP ${info.status}`}`,
            this.secrets,
          ),
          fixHint: "请在飞书开放平台为应用开启「机器人」能力并发布应用版本。",
          httpStatus: info.status,
        };
      }
      const bot = isRecord(info.raw?.bot) ? info.raw.bot : {};
      const appName = typeof bot.app_name === "string" ? bot.app_name.trim() : "";
      const openId = typeof bot.open_id === "string" ? bot.open_id.trim() : "";
      if (openId) this.botOpenId = openId;
      const identityLabel = appName
        ? openId
          ? `${appName} (${openId})`
          : appName
        : `飞书应用 (${this.appId})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: "飞书 tenant_access_token 与机器人信息校验通过。",
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `飞书连接探测失败：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机是否可以访问飞书开放平台接口。",
      };
    }
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.setStatus({ state: "connecting", lastError: undefined });
    await this.connectSocket();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, "transport_stop");
      } catch {
        // ignore
      }
    }
    this.setStatus({ state: "disconnected" });
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async connectSocket(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.awaitingPong = false;

    let wsUrl: string;
    try {
      await this.getTenantAccessToken();
      // Best-effort fetch bot open_id
      const info = await this.apiJson("GET", "/open-apis/bot/v3/info").catch(() => null);
      const bot = info && isRecord(info.raw?.bot) ? info.raw.bot : {};
      if (typeof bot.open_id === "string" && bot.open_id) this.botOpenId = bot.open_id;
      const appName = typeof bot.app_name === "string" && bot.app_name ? bot.app_name : undefined;
      if (appName) {
        this.setStatus({ identityLabel: this.botOpenId ? `${appName} (${this.botOpenId})` : appName });
      }
      wsUrl = await this.resolveGatewayUrl();
    } catch (err) {
      this.handleDisconnect(1006, sanitizeErrorText(err, this.secrets));
      return;
    }
    if (this.stopped) return;

    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.stopped) return;
      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        lastError: undefined,
      });
      this.startHeartbeat(socket);
    });

    socket.addEventListener("message", (evt) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleWsMessage(socket, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.opts.callbacks.log?.(`[world-transport:feishu:${this.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      this.handleDisconnect(code, `飞书长连接断开 (code=${code})`);
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const effectiveMs = Math.max(50, this.heartbeatMs);
    this.awaitingPong = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.stopped) return;
      if (this.awaitingPong) {
        try {
          socket.close(4009, "heartbeat_timeout");
        } catch {
          // ignore
        }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "飞书长连接心跳超时，正在自动重连");
        }
        return;
      }
      this.awaitingPong = true;
      try {
        socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch {
        // close event will handle reconnect
      }
    }, effectiveMs);
  }

  private handleDisconnect(code: number, reason: string): void {
    this.clearTimers();
    if (this.stopped) return;
    const attempts = this.status.reconnectAttempts + 1;
    this.setStatus({
      state: "reconnecting",
      reconnectAttempts: attempts,
      lastError: redactSecrets(reason, this.secrets),
    });
    const delayMs = computeReconnectDelayMs(attempts, this.reconnectBaseMs, this.reconnectMaxMs);
    this.opts.callbacks.log?.(
      `[world-transport:feishu:${this.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  private async handleWsMessage(socket: WebSocket, rawData: unknown): Promise<void> {
    const text =
      typeof rawData === "string"
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(rawData).toString("utf8")
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : String(rawData);

    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return;
      frame = parsed;
    } catch {
      return;
    }

    if (frame.type === "pong") {
      this.awaitingPong = false;
      return;
    }

    if (frame.type === "ping") {
      try {
        socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {
        // ignore
      }
      return;
    }

    const header = isRecord(frame.header) ? frame.header : {};
    const eventType =
      typeof header.event_type === "string"
        ? header.event_type
        : typeof frame.event_type === "string"
          ? frame.event_type
          : "";
    const event = isRecord(frame.event) ? frame.event : frame;
    const message = isRecord(event.message) ? event.message : null;
    if (!message || (eventType && eventType !== "im.message.receive_v1")) return;

    const eventId = typeof header.event_id === "string" ? header.event_id : undefined;
    if (eventId) {
      try {
        socket.send(JSON.stringify({ type: "ack", event_id: eventId }));
      } catch {
        // ignore
      }
    }

    const chatType = typeof message.chat_type === "string" ? message.chat_type : "group";
    const chatKind: WorldChatKind = chatType === "p2p" ? "private" : "group";
    const chatId = typeof message.chat_id === "string" ? message.chat_id : "fs_chat";
    const threadId = typeof message.thread_id === "string" && message.thread_id ? message.thread_id : undefined;
    const messageId = typeof message.message_id === "string" ? message.message_id : "";
    const messageType = typeof message.message_type === "string" ? message.message_type : "text";
    const scopeKey = threadId
      ? `feishu/${this.botId}/${chatKind}/${chatId}/thread/${threadId}`
      : `feishu/${this.botId}/${chatKind}/${chatId}`;

    const attachments: WorldHistoryAttachment[] = [];
    const retain = this.opts.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
    if ((messageType === "image" || messageType === "file") && messageId) {
      let parsedContent: Record<string, unknown> = {};
      if (typeof message.content === "string") {
        try {
          const p: unknown = JSON.parse(message.content);
          if (isRecord(p)) parsedContent = p;
        } catch {
          // ignore
        }
      }
      const key =
        messageType === "image"
          ? typeof parsedContent.image_key === "string"
            ? parsedContent.image_key
            : ""
          : typeof parsedContent.file_key === "string"
            ? parsedContent.file_key
            : "";
      if (key) {
        const staged = await this.downloadAttachment({
          scopeKey,
          mediaId: `${messageId}:${key}`,
          fileName:
            typeof parsedContent.file_name === "string"
              ? parsedContent.file_name
              : messageType === "image"
                ? `${key}.png`
                : `${key}.bin`,
          kind: messageType === "image" ? "image" : "file",
          retain,
        }).catch(() => null);
        if (staged) attachments.push(staged);
      }
    }

    await this.opts.callbacks.onInbound({
      platform: "feishu",
      botId: this.botId,
      scopeKey,
      frame: {
        header: {
          ...header,
          app_id: typeof header.app_id === "string" ? header.app_id : this.appId,
          event_type: "im.message.receive_v1",
        },
        event,
      },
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
    const token = await this.getTenantAccessToken();
    let downloadUrl = req.url;
    let resourceKey = req.mediaId;
    if (!downloadUrl && req.mediaId && req.mediaId.includes(":")) {
      const [messageId, fileKey] = req.mediaId.split(":", 2);
      if (messageId && fileKey) {
        resourceKey = fileKey;
        const resourceType = req.kind === "image" ? "image" : "file";
        downloadUrl = `${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${resourceType}`;
      }
    }
    if (!downloadUrl) return null;

    const res = await fetch(downloadUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "feishu_image.png" : "feishu_file.bin",
    );
    if (this.opts.mediaStager) {
      return this.opts.mediaStager.stageInboundMedia({
        scopeKey: req.scopeKey,
        kind: req.kind,
        data,
        fileName,
        mimeType,
        mediaId: resourceKey,
        retain: req.retain,
      });
    }
    return {
      kind: req.kind,
      label: fileName,
      fileName,
      mimeType,
      sizeBytes: data.length,
      ...(resourceKey ? { mediaId: resourceKey } : {}),
    };
  }

  private async uploadImage(bytes: Buffer, fileName: string, mimeType: string): Promise<string> {
    const token = await this.getTenantAccessToken();
    const form = new FormData();
    form.append("image_type", "message");
    form.append("image", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
    const res = await fetch(`${this.apiBaseUrl}/open-apis/im/v1/images`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const data = isRecord(parsed?.data) ? parsed.data : {};
    const imageKey = typeof data.image_key === "string" ? data.image_key : "";
    if (!res.ok || !imageKey) {
      throw new Error(`飞书图片上传失败 (HTTP ${res.status})`);
    }
    return imageKey;
  }

  private async uploadFile(bytes: Buffer, fileName: string, mimeType: string): Promise<string> {
    const token = await this.getTenantAccessToken();
    const form = new FormData();
    form.append("file_type", feishuFileTypeOf(fileName));
    form.append("file_name", fileName);
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
    const res = await fetch(`${this.apiBaseUrl}/open-apis/im/v1/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const data = isRecord(parsed?.data) ? parsed.data : {};
    const fileKey = typeof data.file_key === "string" ? data.file_key : "";
    if (!res.ok || !fileKey) {
      throw new Error(`飞书文件上传失败 (HTTP ${res.status})`);
    }
    return fileKey;
  }

  private async sendFeishuPayload(
    req: WorldTransportOutboundRequest,
    msgType: "text" | "interactive" | "image" | "file",
    content: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; messageId?: string; errorMessage?: string }> {
    const isReply = req.mode === "reply" && Boolean(req.replyToMessageId);
    const res = isReply
      ? await this.apiJson<{ message_id?: string }>(
          "POST",
          `/open-apis/im/v1/messages/${encodeURIComponent(req.replyToMessageId!)}/reply`,
          {
            msg_type: msgType,
            content: JSON.stringify(content),
            ...(req.threadId ? { reply_in_thread: true } : {}),
          },
        )
      : await this.apiJson<{ message_id?: string }>(
          "POST",
          "/open-apis/im/v1/messages?receive_id_type=chat_id",
          {
            receive_id: req.chatId,
            msg_type: msgType,
            content: JSON.stringify(content),
          },
        );
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        errorMessage: redactSecrets(res.msg ?? `飞书消息发送失败 (HTTP ${res.status})`, this.secrets),
      };
    }
    return {
      ok: true,
      status: res.status,
      ...(typeof res.data?.message_id === "string" ? { messageId: res.data.message_id } : {}),
    };
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const sentAttachments: WorldHistoryAttachment[] = [];
    let lastMessageId: string | undefined;

    try {
      if (req.attachments && req.attachments.length > 0) {
        for (const att of req.attachments) {
          const bytes = await fs.readFile(att.filePath);
          const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
          const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
          if (att.kind === "image") {
            const imageKey = await this.uploadImage(bytes, fileName, mimeType);
            const sent = await this.sendFeishuPayload(req, "image", { image_key: imageKey });
            if (!sent.ok) {
              return { ok: false, errorCode: `feishu_send_${sent.status}`, errorMessage: sent.errorMessage };
            }
            if (sent.messageId) lastMessageId = sent.messageId;
            sentAttachments.push({
              kind: "image",
              label: fileName,
              fileName,
              mimeType,
              sizeBytes: bytes.length,
              mediaId: imageKey,
            });
          } else {
            const fileKey = await this.uploadFile(bytes, fileName, mimeType);
            const sent = await this.sendFeishuPayload(req, "file", { file_key: fileKey });
            if (!sent.ok) {
              return { ok: false, errorCode: `feishu_send_${sent.status}`, errorMessage: sent.errorMessage };
            }
            if (sent.messageId) lastMessageId = sent.messageId;
            sentAttachments.push({
              kind: att.kind,
              label: fileName,
              fileName,
              mimeType,
              sizeBytes: bytes.length,
              mediaId: fileKey,
            });
          }
        }
      }

      if (req.text.trim() !== "") {
        const useCard = req.markdown === true;
        const sent = await this.sendFeishuPayload(
          req,
          useCard ? "interactive" : "text",
          useCard ? buildFeishuMarkdownCard(req.text) : { text: req.text },
        );
        if (!sent.ok) {
          return { ok: false, errorCode: `feishu_send_${sent.status}`, errorMessage: sent.errorMessage };
        }
        if (sent.messageId) lastMessageId = sent.messageId;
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

  async fetchHistory(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult> {
    const pageSize = Math.max(1, Math.min(50, Math.floor(req.limit || 20)));
    const containerType = req.threadId ? "thread" : "chat";
    const containerId = req.threadId ?? req.chatId;
    try {
      const res = await this.apiJson<{ items?: unknown[] }>(
        "GET",
        `/open-apis/im/v1/messages?container_id_type=${containerType}&container_id=${encodeURIComponent(containerId)}&sort_type=ByCreateTimeDesc&page_size=${pageSize}`,
      );
      if (!res.ok) {
        return {
          ok: false,
          supported: true,
          source: "none",
          messages: [],
          errorCode: `feishu_history_${res.code ?? res.status}`,
          notice: redactSecrets(res.msg ?? `拉取飞书远端历史失败 (HTTP ${res.status})`, this.secrets),
        };
      }
      const rawItems = Array.isArray(res.data?.items) ? res.data.items : [];
      const mapped: WorldHistoryMessage[] = [];
      let seqId = 1;
      for (const item of rawItems) {
        if (!isRecord(item)) continue;
        const messageId = typeof item.message_id === "string" ? item.message_id : `fs_hist_${seqId}`;
        const sender = isRecord(item.sender) ? item.sender : {};
        const senderId = typeof sender.id === "string" ? sender.id : "fs_user";
        const senderType = typeof sender.sender_type === "string" ? sender.sender_type : "user";
        const bodyObj = isRecord(item.body) ? item.body : {};
        const rawContent = typeof bodyObj.content === "string" ? bodyObj.content : "";
        let text = rawContent;
        try {
          const parsed: unknown = JSON.parse(rawContent);
          if (isRecord(parsed) && typeof parsed.text === "string") {
            text = parsed.text;
          }
        } catch {
          // keep raw text
        }
        const createTimeMs = Number(item.create_time);
        mapped.push({
          id: seqId++,
          scopeKey: req.scopeKey,
          eventId: messageId,
          platform: "feishu",
          senderId,
          direction: senderType === "app" || (this.botOpenId !== null && senderId === this.botOpenId) ? "outbound" : "inbound",
          body: text,
          createdAtMs: Number.isFinite(createTimeMs) && createTimeMs > 0 ? createTimeMs : Date.now(),
        });
      }
      mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
      return {
        ok: true,
        supported: true,
        source: "remote",
        messages: mapped,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "transport_error",
        notice: sanitizeErrorText(err, this.secrets),
      };
    }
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
      if (req.action === "feishu.card.update") {
        const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        if (!messageId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少待更新的飞书卡片消息 ID。",
          };
        }
        const card = isRecord(req.args?.card)
          ? req.args.card
          : buildFeishuMarkdownCard(String(req.args?.markdown ?? req.args?.text ?? "已更新"));
        const res = await this.apiJson<Record<string, unknown>>(
          "PATCH",
          `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
          { content: JSON.stringify(card) },
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `feishu_card_${res.code ?? res.status}`,
            errorMessage: redactSecrets(res.msg ?? `飞书卡片更新失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { messageId, ...(res.data ?? {}) },
        };
      }

      if (req.action === "reaction.add") {
        const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const emojiType = String(req.args?.emojiType ?? req.args?.emoji ?? "THUMBSUP").trim();
        if (!messageId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法添加飞书表情回应。",
          };
        }
        const res = await this.apiJson<Record<string, unknown>>(
          "POST",
          `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
          { reaction_type: { emoji_type: emojiType } },
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `feishu_reaction_${res.code ?? res.status}`,
            errorMessage: redactSecrets(res.msg ?? `飞书表情回应失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { messageId, emojiType, ...(res.data ?? {}) },
        };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `飞书平台暂不支持动作 ${req.action}`,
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
