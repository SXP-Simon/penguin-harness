/**
 * QQ Open Platform v2 Live Transport:
 * - AppAccessToken exchange & early refresh (`POST /app/getAppAccessToken`)
 * - Gateway lookup (`GET /gateway`) + WebSocket Hello / Identify / Resume / Heartbeat / Dispatch
 * - Half-open drop detection (missed HEARTBEAT_ACK) & exponential backoff auto-reconnect
 * - Inbound `GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE` / `C2C_MESSAGE_CREATE` + attachment download
 * - Outbound reply/proactive send (`POST /v2/groups/:id/messages`, `/v2/users/:id/messages`) + media upload (`/files`)
 * - Platform actions: `qq.group.state` (`GET /v2/groups/:id/bot_state`), `reaction.add`
 */
import fs from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "undici";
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
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
} from "./types.js";

const QQ_INTENT_GROUP_AND_C2C = 1 << 25;
const CALL_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const TOKEN_REFRESH_MARGIN_SEC = 60;
const QQ_MAX_CHUNK_CHARS = 1600;

/**
 * Normalizes Markdown for QQ native `msg_type: 2` rendering without stripping
 * constructs QQ actually renders cleanly (headings, bold, lists, inline code, links):
 * - Converts GFM Markdown pipe tables into readable bullet lines (QQ does not render pipe tables);
 * - Normalizes `---` / `___` horizontal rules into QQ's documented `***`;
 * - Auto-closes any dangling unclosed triple-backtick code fence so QQ doesn't swallow text or reject payload.
 */
export function normalizeQQNativeMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  const isTableSeparator = (line: string): boolean =>
    /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

  const splitTableCells = (line: string): string[] =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }

    if (!inFence) {
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
        const headers = splitTableCells(line);
        i += 2;
        while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
          const cells = splitTableCells(lines[i]!);
          const pairs: string[] = [];
          for (let c = 0; c < Math.max(headers.length, cells.length); c++) {
            const h = headers[c] ?? "";
            const v = cells[c] ?? "";
            if (!h && !v) continue;
            pairs.push(h ? `**${h}**：${v || "—"}` : v);
          }
          if (pairs.length > 0) {
            out.push(`- ${pairs.join(" · ")}`);
          }
          i += 1;
        }
        continue;
      }

      if (/^\s*([-_])\1{2,}\s*$/.test(line)) {
        out.push("***");
        i += 1;
        continue;
      }
    }

    out.push(line);
    i += 1;
  }

  if (inFence) {
    out.push("```");
  }

  return out.join("\n");
}

/**
 * Splits long QQ messages safely under Tencent's single-message limit while preserving
 * paragraph, line, and fenced code-block boundaries. Each chunk stays balanced so
 * sequential sends with incrementing `msg_seq` render cleanly in QQ.
 */
export function splitQQMessageChunks(text: string, maxChars = QQ_MAX_CHUNK_CHARS): string[] {
  const limit = Math.max(120, Math.floor(maxChars));
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const lines = normalized.split("\n");
  const chunks: string[] = [];
  let bufLines: string[] = [];
  let bufLen = 0;
  let openFenceHeader: string | null = null;

  const flush = (carryFence: boolean) => {
    if (bufLines.length === 0) return;
    const toEmit = [...bufLines];
    if (carryFence && openFenceHeader) {
      toEmit.push("```");
    }
    const piece = toEmit.join("\n").trim();
    if (piece) chunks.push(piece);
    bufLines = [];
    bufLen = 0;
    if (carryFence && openFenceHeader) {
      bufLines.push(openFenceHeader);
      bufLen = openFenceHeader.length + 1;
    }
  };

  for (const line of lines) {
    const fenceMatch = /^(\s*```.*)$/.exec(line);
    const reserve = openFenceHeader ? 5 : 0;

    if (line.length + reserve > limit) {
      flush(Boolean(openFenceHeader));
      let rest = line;
      while (rest.length > limit - reserve) {
        const sliceLimit = limit - reserve;
        let cut = rest.lastIndexOf(" ", sliceLimit);
        if (cut < Math.floor(sliceLimit * 0.5)) {
          cut = rest.lastIndexOf("。", sliceLimit);
          if (cut >= Math.floor(sliceLimit * 0.4)) cut += 1;
        }
        if (cut < Math.floor(sliceLimit * 0.4)) {
          cut = sliceLimit;
        }
        bufLines.push(rest.slice(0, cut));
        bufLen += cut + 1;
        flush(Boolean(openFenceHeader));
        rest = rest.slice(cut).trimStart();
      }
      if (rest) {
        bufLines.push(rest);
        bufLen += rest.length + 1;
      }
      if (fenceMatch) {
        openFenceHeader = openFenceHeader ? null : fenceMatch[1]!.trim();
      }
      continue;
    }

    if (bufLen > 0 && bufLen + line.length + 1 + reserve > limit) {
      flush(Boolean(openFenceHeader));
    }
    bufLines.push(line);
    bufLen += line.length + 1;

    if (fenceMatch) {
      openFenceHeader = openFenceHeader ? null : fenceMatch[1]!.trim();
    }
  }

  flush(false);
  return chunks;
}

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

const INBOUND_DISPATCH_TYPES = new Set([
  "GROUP_AT_MESSAGE_CREATE",
  "GROUP_MESSAGE_CREATE",
  "C2C_MESSAGE_CREATE",
]);

function closeCodeInvalidatesSession(code: number): boolean {
  return code === 4006 || code === 4007 || (code >= 4900 && code <= 4913);
}

const GROUP_INFO_POSITIVE_TTL_MS = 30 * 60_000;
const GROUP_INFO_NEGATIVE_TTL_MS = 10 * 60_000;

export class QQWorldTransport implements WorldPlatformTransport {
  readonly platform = "qq" as const;
  readonly botId: string;

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly heartbeatOverrideMs?: number;

  private cachedToken = "";
  private tokenExpiresAtMs = 0;
  private tokenInFlight: Promise<string> | null = null;
  private resolvedGatewayUrl: string | null = null;

  private ws: WebSocket | null = null;
  private stopped = true;
  private sessionId: string | null = null;
  private seq: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatAck = false;

  private readonly replySeqByMsgId = new Map<string, number>();
  private readonly groupNameCache = new Map<string, { name: string | null; expiresAtMs: number }>();
  private readonly groupBotStateCache = new Map<
    string,
    {
      observeAll?: boolean;
      proactiveSend?: boolean;
      receiveScope?: string;
      adminPermissions?: Record<string, boolean>;
      expiresAtMs: number;
    }
  >();
  private markdownRejectedByPlatform = false;

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.appId = (opts.credentials.appId ?? opts.botId ?? "").trim();
    this.appSecret = (opts.credentials.appSecret ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.qq);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    this.heartbeatOverrideMs = opts.endpoints?.heartbeatMs;

    this.status = {
      platform: "qq",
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

  private async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken !== "" && Date.now() < this.tokenExpiresAtMs) {
      return this.cachedToken;
    }
    if (!this.appId || !this.appSecret) {
      throw new Error("缺少 QQ 机器人的 App ID 或 App Secret");
    }
    if (!this.tokenInFlight) {
      this.tokenInFlight = (async () => {
        const res = await fetch(`${this.apiBaseUrl}/app/getAppAccessToken`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const accessToken = typeof body?.access_token === "string" ? body.access_token : "";
        if (!res.ok || accessToken === "") {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          const err = new Error(`QQ 凭证校验失败：${redactSecrets(msg, this.secrets)}`);
          (err as { httpStatus?: number }).httpStatus = res.status;
          throw err;
        }
        const ttl = Number(body?.expires_in);
        const seconds = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 7200) : 7200;
        this.cachedToken = accessToken;
        this.tokenExpiresAtMs = Date.now() + Math.max(seconds - TOKEN_REFRESH_MARGIN_SEC, 1) * 1000;
        return accessToken;
      })().finally(() => {
        this.tokenInFlight = null;
      });
    }
    return this.tokenInFlight;
  }

  private async apiRequest<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT",
    pathStr: string,
    body?: Record<string, unknown>,
    retried = false,
  ): Promise<{ ok: boolean; status: number; data: T | null; rawText?: string }> {
    const token = await this.getAccessToken(retried);
    const res = await fetch(`${this.apiBaseUrl}${pathStr}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (res.status === 401 && !retried) {
      this.tokenExpiresAtMs = 0;
      return this.apiRequest<T>(method, pathStr, body, true);
    }
    const rawText = await res.text().catch(() => "");
    let data: T | null = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, data, rawText };
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.configuredGatewayUrl) return this.configuredGatewayUrl;
    if (this.resolvedGatewayUrl) return this.resolvedGatewayUrl;
    const gw = await this.apiRequest<{ url?: string }>("GET", "/gateway");
    if (!gw.ok || !gw.data?.url) {
      const err = new Error(`获取 QQ Gateway 地址失败 (HTTP ${gw.status})`);
      (err as { httpStatus?: number }).httpStatus = gw.status;
      throw err;
    }
    this.resolvedGatewayUrl = gw.data.url;
    this.setStatus({ gatewayUrl: gw.data.url });
    return gw.data.url;
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.appId || !this.appSecret) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 QQ 机器人的 App ID 或 App Secret，请先在配置中补全。",
        fixHint: "前往 QQ 开放平台复制完整的 App ID 和 App Secret 后重试。",
      };
    }

    try {
      await this.getAccessToken(true);
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "credential.verify",
        detail: sanitizeErrorText(err, this.secrets),
        fixHint: "请检查 QQ App ID 与 App Secret 是否匹配，以及机器人是否在 QQ 开放平台处于启用状态。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    try {
      const gwUrl = this.configuredGatewayUrl ?? (await this.resolveGatewayUrl());
      const identityLabel = `QQ Bot (${this.appId})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `QQ 开放平台凭证有效，已获取网关地址（${redactSecrets(gwUrl, this.secrets)}）。`,
        httpStatus: 200,
      };
    } catch (err) {
      const httpStatus = (err as { httpStatus?: number }).httpStatus;
      return {
        ok: false,
        stage: "connection.start",
        detail: `QQ 凭证已通过，但获取网关连接地址失败：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理设置是否可访问 QQ 开放平台网关。",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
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
        // ignore close errors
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
    this.awaitingHeartbeatAck = false;

    let token: string;
    let wsUrl: string;
    try {
      token = await this.getAccessToken();
      wsUrl = await this.resolveGatewayUrl();
    } catch (err) {
      this.handleDisconnect(1006, sanitizeErrorText(err, this.secrets));
      return;
    }
    if (this.stopped) return;

    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener("message", (evt) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleGatewayMessage(socket, token, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.opts.callbacks.log?.(`[world-transport:qq:${this.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      if (closeCodeInvalidatesSession(code)) {
        this.sessionId = null;
        this.seq = null;
      }
      this.handleDisconnect(code, `QQ 网关连接断开 (code=${code})`);
    });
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
      `[world-transport:qq:${this.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  private startHeartbeat(socket: WebSocket, intervalMs: number): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const effectiveMs = Math.max(50, this.heartbeatOverrideMs ?? intervalMs);
    this.awaitingHeartbeatAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.stopped) return;
      if (this.awaitingHeartbeatAck) {
        // Half-open TCP drop detected: no HEARTBEAT_ACK arrived before next interval.
        this.opts.callbacks.log?.(
          `[world-transport:qq:${this.botId}] heartbeat ACK missed, triggering reconnect`,
        );
        try {
          socket.close(4009, "heartbeat_timeout");
        } catch {
          // ignore
        }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "QQ 网关核心心跳超时，正在自动重连");
        }
        return;
      }
      this.awaitingHeartbeatAck = true;
      try {
        socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: this.seq }));
      } catch {
        // close event will handle reconnect
      }
    }, effectiveMs);
  }

  private async handleGatewayMessage(socket: WebSocket, token: string, rawData: unknown): Promise<void> {
    const text =
      typeof rawData === "string"
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(rawData).toString("utf8")
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : String(rawData);

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return;
      payload = parsed;
    } catch {
      return;
    }

    const op = typeof payload.op === "number" ? payload.op : -1;
    if (typeof payload.s === "number") {
      this.seq = payload.s;
    }

    if (op === OP.HELLO) {
      const d = isRecord(payload.d) ? payload.d : {};
      const hbMs = typeof d.heartbeat_interval === "number" && d.heartbeat_interval > 0 ? d.heartbeat_interval : 30_000;
      this.startHeartbeat(socket, hbMs);
      if (this.sessionId && this.seq !== null) {
        socket.send(
          JSON.stringify({
            op: OP.RESUME,
            d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.seq },
          }),
        );
      } else {
        socket.send(
          JSON.stringify({
            op: OP.IDENTIFY,
            d: { token: `QQBot ${token}`, intents: QQ_INTENT_GROUP_AND_C2C, shard: [0, 1] },
          }),
        );
      }
      return;
    }

    if (op === OP.HEARTBEAT_ACK) {
      this.awaitingHeartbeatAck = false;
      return;
    }

    if (op === OP.RECONNECT) {
      try {
        socket.close(4009, "server_reconnect");
      } catch {
        // ignore
      }
      return;
    }

    if (op === OP.INVALID_SESSION) {
      this.sessionId = null;
      this.seq = null;
      try {
        socket.close(4006, "invalid_session");
      } catch {
        // ignore
      }
      return;
    }

    if (op === OP.DISPATCH) {
      const t = typeof payload.t === "string" ? payload.t : "";
      const d = isRecord(payload.d) ? payload.d : {};
      if (t === "READY") {
        if (typeof d.session_id === "string") this.sessionId = d.session_id;
        const user = isRecord(d.user) ? d.user : {};
        const username = typeof user.username === "string" && user.username.trim() ? user.username.trim() : undefined;
        this.setStatus({
          state: "connected",
          reconnectAttempts: 0,
          lastConnectedAt: new Date().toISOString(),
          lastError: undefined,
          identityLabel: username ? `${username} (${this.appId})` : `QQ Bot (${this.appId})`,
        });
        return;
      }
      if (t === "RESUMED") {
        this.setStatus({
          state: "connected",
          reconnectAttempts: 0,
          lastConnectedAt: new Date().toISOString(),
          lastError: undefined,
        });
        return;
      }
      if (t === "GROUP_BOT_RECV_SCOPE_CHANGE" || t === "GROUP_BOT_PROACTIVE_MSG_CHANGE") {
        const gid = typeof d.group_openid === "string" ? d.group_openid.trim() : "";
        if (gid) this.groupBotStateCache.delete(gid);
        return;
      }
      if (INBOUND_DISPATCH_TYPES.has(t)) {
        const isPrivate = t === "C2C_MESSAGE_CREATE";
        const author = isRecord(d.author) ? d.author : {};
        const chatId = isPrivate
          ? String(author.user_openid ?? author.id ?? "qq_user")
          : String(d.group_openid ?? d.group_id ?? "qq_group");
        const scopeKey = `qq/${this.botId}/${isPrivate ? "private" : "group"}/${chatId}`;

        const downloaded: WorldHistoryAttachment[] = [];
        const rawAtts = Array.isArray(d.attachments) ? d.attachments : [];
        const retain = this.opts.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
        for (const item of rawAtts) {
          if (!isRecord(item)) continue;
          const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
          if (!rawUrl) continue;
          const url = rawUrl.startsWith("http://") || rawUrl.startsWith("https://") ? rawUrl : `https://${rawUrl}`;
          const contentType = typeof item.content_type === "string" ? item.content_type : "";
          const kind: WorldHistoryAttachment["kind"] = contentType.startsWith("image/")
            ? "image"
            : contentType === "voice" || contentType.startsWith("audio/")
              ? "voice"
              : "file";
          const staged = await this.downloadAttachment({
            scopeKey,
            url,
            fileName: typeof item.filename === "string" ? item.filename : undefined,
            kind,
            retain,
          }).catch(() => null);
          if (staged) downloaded.push(staged);
        }

        const existingGroupName =
          !isPrivate && typeof d.group_name === "string" && d.group_name.trim() !== ""
            ? d.group_name.trim()
            : undefined;
        const resolvedGroupName =
          existingGroupName ?? (!isPrivate ? (await this.fetchGroupName(chatId)) ?? undefined : undefined);
        const enrichedD =
          resolvedGroupName && !existingGroupName ? { ...d, group_name: resolvedGroupName } : d;
        const botState = !isPrivate ? await this.fetchGroupBotState(chatId) : null;
        const platformPermissions = !isPrivate
          ? {
              ...(t === "GROUP_MESSAGE_CREATE" || botState?.observeAll
                ? { observeAll: true }
                : botState?.observeAll === false
                  ? { observeAll: false }
                  : {}),
              ...(botState?.proactiveSend !== undefined
                ? { proactiveSend: botState.proactiveSend }
                : {}),
              ...(botState?.receiveScope ? { receiveScope: botState.receiveScope } : {}),
              ...(botState?.adminPermissions ? { adminPermissions: botState.adminPermissions } : {}),
            }
          : undefined;

        await this.opts.callbacks.onInbound({
          platform: "qq",
          botId: this.botId,
          scopeKey,
          ...(resolvedGroupName ? { chatLabel: resolvedGroupName } : {}),
          ...(platformPermissions && Object.keys(platformPermissions).length > 0
            ? { platformPermissions }
            : {}),
          frame: { t, d: enrichedD, ...(payload.s !== undefined ? { s: payload.s } : {}) },
          ...(downloaded.length > 0 ? { attachments: downloaded } : {}),
        });
      }
    }
  }

  /**
   * Resolves a human-readable QQ group name via `GET /v2/groups/{group_openid}/info`
   * with positive (30m) and negative (10m, e.g. 11253 whitelist restriction) TTL caching.
   * Never throws and never blocks inbound message handling.
   */
  async fetchGroupName(groupOpenid: string): Promise<string | null> {
    const key = groupOpenid.trim();
    if (!key) return null;
    const now = Date.now();
    const cached = this.groupNameCache.get(key);
    if (cached && now < cached.expiresAtMs) {
      return cached.name;
    }
    try {
      const res = await this.apiRequest<{ group_name?: string; name?: string }>(
        "GET",
        `/v2/groups/${encodeURIComponent(key)}/info`,
      );
      const rawName =
        res.ok && res.data
          ? typeof res.data.group_name === "string"
            ? res.data.group_name.trim()
            : typeof res.data.name === "string"
              ? res.data.name.trim()
              : ""
          : "";
      const name = rawName !== "" ? rawName : null;
      this.groupNameCache.set(key, {
        name,
        expiresAtMs: now + (name ? GROUP_INFO_POSITIVE_TTL_MS : GROUP_INFO_NEGATIVE_TTL_MS),
      });
      if (this.groupNameCache.size > 500) {
        const oldest = this.groupNameCache.keys().next().value;
        if (oldest !== undefined) this.groupNameCache.delete(oldest);
      }
      return name;
    } catch {
      this.groupNameCache.set(key, {
        name: null,
        expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS,
      });
      return null;
    }
  }

  /**
   * Queries `GET /v2/groups/{group_openid}/bot_state` with a 10-minute TTL cache
   * to discover real QQ platform permissions (full-message receive scope & proactive push).
   */
  async fetchGroupBotState(groupOpenid: string): Promise<{
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  } | null> {
    const key = groupOpenid.trim();
    if (!key) return null;
    const now = Date.now();
    const cached = this.groupBotStateCache.get(key);
    if (cached && now < cached.expiresAtMs) {
      return {
        ...(cached.observeAll !== undefined ? { observeAll: cached.observeAll } : {}),
        ...(cached.proactiveSend !== undefined ? { proactiveSend: cached.proactiveSend } : {}),
        ...(cached.receiveScope ? { receiveScope: cached.receiveScope } : {}),
        ...(cached.adminPermissions ? { adminPermissions: cached.adminPermissions } : {}),
      };
    }
    try {
      const res = await this.apiRequest<Record<string, unknown>>(
        "GET",
        `/v2/groups/${encodeURIComponent(key)}/bot_state`,
      );
      if (!res.ok || !res.data) {
        this.groupBotStateCache.set(key, { expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
        return null;
      }
      const d = res.data;
      const receiveScope =
        typeof d.recv_msg_setting === "string"
          ? d.recv_msg_setting
          : typeof d.receive_mode === "string"
            ? d.receive_mode
            : typeof d.recv_scope === "string"
              ? d.recv_scope
              : typeof d.receive_scope === "string"
                ? d.receive_scope
                : undefined;
      const observeAll =
        receiveScope === "all" ||
        receiveScope === "mention_and_context" ||
        d.receive_all === true ||
        d.all_messages === true
          ? true
          : receiveScope === "only_mention" || receiveScope === "mention"
            ? false
            : undefined;
      const proactiveSend =
        d.allow_proactive_msg === true ||
        d.allow_proactive_msg === 1 ||
        d.push_enabled === true ||
        d.proactive_msg === true ||
        d.proactive_enabled === true ||
        d.active_msg_enabled === true
          ? true
          : d.allow_proactive_msg === false ||
              d.allow_proactive_msg === 0 ||
              d.push_enabled === false ||
              d.proactive_msg === false
            ? false
            : undefined;
      const rawAdmin = isRecord(d.admin_permissions) ? d.admin_permissions : null;
      const adminPermissions = rawAdmin
        ? Object.fromEntries(
            Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<[string, boolean]>,
          )
        : undefined;
      this.groupBotStateCache.set(key, {
        ...(observeAll !== undefined ? { observeAll } : {}),
        ...(proactiveSend !== undefined ? { proactiveSend } : {}),
        ...(receiveScope ? { receiveScope } : {}),
        ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
        expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS,
      });
      if (this.groupBotStateCache.size > 500) {
        const oldest = this.groupBotStateCache.keys().next().value;
        if (oldest !== undefined) this.groupBotStateCache.delete(oldest);
      }
      return {
        ...(observeAll !== undefined ? { observeAll } : {}),
        ...(proactiveSend !== undefined ? { proactiveSend } : {}),
        ...(receiveScope ? { receiveScope } : {}),
        ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
      };
    } catch {
      this.groupBotStateCache.set(key, { expiresAtMs: now + GROUP_INFO_NEGATIVE_TTL_MS });
      return null;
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
    if (!req.url) return null;
    const res = await fetch(req.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(req.fileName, req.kind === "image" ? "qq_image.png" : "qq_file.bin");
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

  private nextReplySeq(replyToMessageId: string): number {
    const next = (this.replySeqByMsgId.get(replyToMessageId) ?? 0) + 1;
    this.replySeqByMsgId.set(replyToMessageId, next);
    if (this.replySeqByMsgId.size > 2000) {
      const oldest = this.replySeqByMsgId.keys().next().value;
      if (oldest !== undefined) this.replySeqByMsgId.delete(oldest);
    }
    return next;
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const scenePrefix =
      req.chatKind === "group"
        ? `/v2/groups/${encodeURIComponent(req.chatId)}`
        : `/v2/users/${encodeURIComponent(req.chatId)}`;
    const sentAttachments: WorldHistoryAttachment[] = [];
    let lastMessageId: string | undefined;

    try {
      if (req.attachments && req.attachments.length > 0) {
        for (const att of req.attachments) {
          const bytes = await fs.readFile(att.filePath);
          const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), "upload.bin");
          const fileType = att.kind === "image" ? 1 : att.kind === "voice" ? 3 : 4;
          const uploadRes = await this.apiRequest<{ file_info?: string; message?: string }>(
            "POST",
            `${scenePrefix}/files`,
            {
              file_type: fileType,
              file_name: fileName,
              file_data: bytes.toString("base64"),
              srv_send_msg: false,
            },
          );
          if (!uploadRes.ok || !uploadRes.data?.file_info) {
            return {
              ok: false,
              errorCode: `qq_upload_${uploadRes.status}`,
              errorMessage: redactSecrets(
                uploadRes.data?.message ?? `QQ 附件上传失败 (HTTP ${uploadRes.status})`,
                this.secrets,
              ),
            };
          }
          const mediaBody: Record<string, unknown> = {
            msg_type: 7,
            media: { file_info: uploadRes.data.file_info },
            ...(req.mode === "reply" && req.replyToMessageId
              ? { msg_id: req.replyToMessageId, msg_seq: this.nextReplySeq(req.replyToMessageId) }
              : {}),
          };
          const mediaSend = await this.apiRequest<{ id?: string; message?: string }>(
            "POST",
            `${scenePrefix}/messages`,
            mediaBody,
          );
          if (!mediaSend.ok) {
            return {
              ok: false,
              errorCode: `qq_send_${mediaSend.status}`,
              errorMessage: redactSecrets(
                mediaSend.data?.message ?? `QQ 附件发送失败 (HTTP ${mediaSend.status})`,
                this.secrets,
              ),
            };
          }
          if (typeof mediaSend.data?.id === "string") lastMessageId = mediaSend.data.id;
          sentAttachments.push({
            kind: att.kind,
            label: fileName,
            fileName,
            mimeType: att.mimeType ?? guessMimeType(fileName, att.kind),
            sizeBytes: bytes.length,
            mediaId: uploadRes.data.file_info,
          });
        }
      }

      if (req.text.trim() !== "") {
        const wantMarkdown = req.markdown === true && !this.markdownRejectedByPlatform;
        const preparedText = wantMarkdown ? normalizeQQNativeMarkdown(req.text) : req.text;
        const chunks = splitQQMessageChunks(preparedText);

        for (const chunkText of chunks) {
          const useMarkdown = req.markdown === true && !this.markdownRejectedByPlatform;
          const buildTextPayload = (asMarkdown: boolean): Record<string, unknown> => ({
            content: asMarkdown ? "" : chunkText,
            msg_type: asMarkdown ? 2 : 0,
            ...(asMarkdown ? { markdown: { content: chunkText } } : {}),
            ...(req.mode === "reply" && req.replyToMessageId
              ? { msg_id: req.replyToMessageId, msg_seq: this.nextReplySeq(req.replyToMessageId) }
              : {}),
          });
          let res = await this.apiRequest<{
            id?: string;
            message?: string;
            code?: number;
            err_code?: number;
          }>("POST", `${scenePrefix}/messages`, buildTextPayload(useMarkdown));

          // Only fall back to msg_type:0 plain text when the 4xx error is NOT an unrelated group/business
          // error (e.g. proactive send disabled on a specific group, rate limit, or expired msg_id), and
          // ONLY cache `markdownRejectedByPlatform = true` if the plain-text retry actually SUCCEEDS (or
          // the platform error explicitly cites markdown/msg_type permission denial).
          if (useMarkdown && !res.ok && res.status >= 400 && res.status < 500) {
            const errMsg = String(res.data?.message ?? "");
            const errCode = res.data?.code ?? res.data?.err_code;
            const isClearlyNonMarkdownError =
              /主动消息|主动在群聊内发言|proactive|频率|限流|rate\s*limit|too\s*many|msg_id|msg_seq|过期|expired/i.test(
                errMsg,
              ) ||
              errCode === 22009 ||
              errCode === 304023 ||
              errCode === 304024 ||
              errCode === 40054005;
            const isExplicitMarkdownError = /markdown|msg_type|富文本|模板消息/i.test(errMsg);

            if (!isClearlyNonMarkdownError) {
              const plainRetry = await this.apiRequest<{
                id?: string;
                message?: string;
                code?: number;
                err_code?: number;
              }>("POST", `${scenePrefix}/messages`, buildTextPayload(false));
              if (plainRetry.ok) {
                this.markdownRejectedByPlatform = true;
                res = plainRetry;
              } else if (isExplicitMarkdownError) {
                this.markdownRejectedByPlatform = true;
                res = plainRetry;
              }
            }
          }
          if (!res.ok) {
            return {
              ok: false,
              errorCode: `qq_send_${res.status}`,
              errorMessage: redactSecrets(
                res.data?.message ?? `QQ 消息发送失败 (HTTP ${res.status})`,
                this.secrets,
              ),
            };
          }
          if (typeof res.data?.id === "string") lastMessageId = res.data.id;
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
      notice: "QQ 开放平台暂不支持通过机器人接口拉取远端历史消息，请开启本机聊天记录。",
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
      if (req.action === "qq.group.info") {
        const res = await this.apiRequest<Record<string, unknown>>(
          "GET",
          `/v2/groups/${encodeURIComponent(req.chatId)}/info`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_group_info_${res.status}`,
            errorMessage: redactSecrets(
              `查询 QQ 群信息失败 (HTTP ${res.status})；若返回 11253 表示该机器人暂未开通群信息查询白名单，可在面板直接设置备注名。`,
              this.secrets,
            ),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: res.data ?? { group_openid: req.chatId },
        };
      }

      if (req.action === "qq.group.state") {
        const res = await this.apiRequest<Record<string, unknown>>(
          "GET",
          `/v2/groups/${encodeURIComponent(req.chatId)}/bot_state`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_action_${res.status}`,
            errorMessage: redactSecrets(`查询 QQ 群状态失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: res.data ?? { group_openid: req.chatId },
        };
      }

      if (req.action === "reaction.add") {
        const msgId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const emoji = String(req.args?.emoji ?? req.args?.emojiType ?? "1").trim();
        if (!msgId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法添加 QQ 表情回应。",
          };
        }
        const prefix =
          req.chatKind === "group"
            ? `/v2/groups/${encodeURIComponent(req.chatId)}`
            : `/v2/users/${encodeURIComponent(req.chatId)}`;
        const res = await this.apiRequest<Record<string, unknown>>(
          "PUT",
          `${prefix}/messages/${encodeURIComponent(msgId)}/reactions/1/${encodeURIComponent(emoji)}`,
        );
        if (!res.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `qq_reaction_${res.status}`,
            errorMessage: redactSecrets(`QQ 表情回应失败 (HTTP ${res.status})`, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { messageId: msgId, emoji, ...(res.data ?? {}) },
        };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `QQ 平台暂不支持动作 ${req.action}`,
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
