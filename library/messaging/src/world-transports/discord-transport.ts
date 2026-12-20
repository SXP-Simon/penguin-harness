/**
 * Discord Bot API v10 Live Transport:
 * - Live probe (`GET /users/@me` with `Authorization: Bot <token>`)
 * - Gateway v10 WebSocket: OP 10 Hello -> OP 2 Identify (with intents) -> OP 1 Heartbeat -> OP 11 ACK
 *   + half-open drop detection & exponential backoff auto-reconnect
 * - OP 0 Dispatch `MESSAGE_CREATE` / `INTERACTION_CREATE`
 * - Automatic `<3s` Discord Interaction ACK (`POST /interactions/:id/:token/callback` `{ type: 5 }`)
 * - Remote history (`GET /channels/:id/messages?limit=N` returning `source: "remote"`)
 * - Outbound send (`POST /channels/:id/messages`, JSON or multipart `payload_json` + `files[i]`) + attachment download
 * - Platform actions: `reaction.add` (`PUT /channels/:id/messages/:mid/reactions/:emoji/@me`)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "undici";
import type {
  WorldChatKind,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldQuotedMessage,
  WorldTransportStatusInfo,
} from "../world-vocabulary.js";
import {
  OFFICIAL_API_BASE_URLS,
  OFFICIAL_DISCORD_GATEWAY_URL,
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
const INTERACTION_ACK_TIMEOUT_MS = 2_500;
const TRANSFER_TIMEOUT_MS = 60_000;
const CHANNEL_FETCH_ERROR_BACKOFF_MS = 60_000;
const DISCORD_MAX_MESSAGE_CHARS = 2_000;
const DISCORD_DEFAULT_CHUNK_LIMIT = 1_950;
const MAX_QUOTED_TEXT_CHARS = 400;

// Discord Thread channel types (Announcement Thread, Public Thread, Private Thread)
const DISCORD_THREAD_TYPES = new Set([10, 11, 12]);

// Discord 64-bit permission bitflags
const DISCORD_PERM = {
  ADMINISTRATOR: 1n << 3n,
  ADD_REACTIONS: 1n << 6n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
} as const;

const DISCORD_BASELINE_TEXT_PERMS =
  DISCORD_PERM.ADD_REACTIONS |
  DISCORD_PERM.SEND_MESSAGES |
  DISCORD_PERM.EMBED_LINKS |
  DISCORD_PERM.ATTACH_FILES |
  DISCORD_PERM.READ_MESSAGE_HISTORY |
  DISCORD_PERM.CREATE_PUBLIC_THREADS |
  DISCORD_PERM.SEND_MESSAGES_IN_THREADS;

const DEFAULT_DISCORD_SLASH_COMMANDS = [
  {
    name: "new",
    type: 1,
    description: "为当前频道开启全新 AI 对话",
  },
  {
    name: "status",
    type: 1,
    description: "查看当前频道绑定状态与能力",
  },
  {
    name: "share",
    type: 1,
    description: "申请将当前频道与另一个群/频道共享上下文",
    options: [
      {
        type: 3,
        name: "target",
        description: "目标群或频道名称 / scopeKey（可选）",
        required: false,
      },
    ],
  },
] as const;

interface DiscordPermissionOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

interface DiscordChannelMeta {
  id: string;
  name?: string;
  type?: number;
  parentId?: string;
  guildId?: string;
  permissionOverwrites?: DiscordPermissionOverwrite[];
}

function parsePermissionBits(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return BigInt(Math.floor(raw));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    try {
      return BigInt(raw.trim());
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function parsePermissionOverwrites(raw: unknown): DiscordPermissionOverwrite[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DiscordPermissionOverwrite[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = item.id !== undefined && item.id !== null ? String(item.id).trim() : "";
    if (!id) continue;
    const type = typeof item.type === "number" ? item.type : 0;
    const allow = item.allow !== undefined && item.allow !== null ? String(item.allow) : "0";
    const deny = item.deny !== undefined && item.deny !== null ? String(item.deny) : "0";
    out.push({ id, type, allow, deny });
  }
  return out;
}

function extractDiscordQuotedMessage(d: Record<string, unknown>): WorldQuotedMessage | undefined {
  const ref = isRecord(d.referenced_message) ? d.referenced_message : null;
  if (!ref) return undefined;
  const rawContent = typeof ref.content === "string" ? ref.content.trim() : "";
  const hasAttachments = Array.isArray(ref.attachments) && ref.attachments.length > 0;
  const hasEmbeds = Array.isArray(ref.embeds) && ref.embeds.length > 0;
  const resolvedText = rawContent || (hasAttachments ? "[附件]" : hasEmbeds ? "[嵌入卡片]" : "");
  if (!resolvedText) return undefined;
  const id = ref.id !== undefined && ref.id !== null ? String(ref.id) : undefined;
  const author = isRecord(ref.author) ? ref.author : null;
  const senderName =
    (typeof author?.global_name === "string" && author.global_name.trim()) ||
    (typeof author?.username === "string" && author.username.trim()) ||
    undefined;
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
 * Normalizes a Discord emoji identifier for REST reaction endpoints:
 * - Standard Unicode emoji (`👍`, `🎉`) -> `encodeURIComponent(emoji)`
 * - Custom Discord emoji (`<:name:123>` / `<a:name:123>` / `name:123`) -> `encodeURIComponent("name:123")`
 */
export function normalizeDiscordEmojiForUrl(rawEmoji: string): string {
  const trimmed = rawEmoji.trim();
  if (!trimmed) return encodeURIComponent("👍");
  const customMatch = /^<a?:([^:>\s]+:\d+)>$/.exec(trimmed);
  if (customMatch?.[1]) {
    return encodeURIComponent(customMatch[1]);
  }
  return encodeURIComponent(trimmed);
}

/**
 * Splits a Discord outbound message safely under Discord's hard 2000-char limit,
 * preserving paragraph/line breaks and properly closing/reopening fenced code blocks
 * across chunk boundaries.
 */
export function splitDiscordMessage(
  rawText: string,
  maxChunkLen = DISCORD_DEFAULT_CHUNK_LIMIT,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n");
  const limit = Math.max(200, Math.min(DISCORD_MAX_MESSAGE_CHARS, Math.floor(maxChunkLen)));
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
    const closeReserve = 6; // "\n```"
    if (prefix.length + remaining.length <= limit) {
      chunks.push(prefix + remaining);
      break;
    }

    const bodyBudget = Math.max(64, limit - prefix.length - closeReserve);
    const windowStr = remaining.slice(0, bodyBudget);
    let cut = -1;

    // 1. Prefer paragraph boundary in the back half of the window
    const paraIdx = windowStr.lastIndexOf("\n\n");
    if (paraIdx >= Math.floor(bodyBudget * 0.4)) {
      cut = paraIdx;
    }
    // 2. Otherwise line boundary
    if (cut < 0) {
      const nlIdx = windowStr.lastIndexOf("\n");
      if (nlIdx >= Math.floor(bodyBudget * 0.3)) {
        cut = nlIdx;
      }
    }
    // 3. Otherwise whitespace boundary
    if (cut < 0) {
      const spIdx = windowStr.lastIndexOf(" ");
      if (spIdx >= Math.floor(bodyBudget * 0.5)) {
        cut = spIdx;
      }
    }
    // 4. Hard cut fallback
    if (cut <= 0) {
      cut = bodyBudget;
    }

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

// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DEFAULT_DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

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

export class DiscordWorldTransport implements WorldPlatformTransport {
  readonly platform = "discord" as const;
  readonly botId: string;

  private readonly botToken: string;
  private readonly apiBaseUrl: string;
  private readonly configuredGatewayUrl?: string;
  private readonly secrets: string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly heartbeatOverrideMs?: number;

  private resolvedGatewayUrl: string | null = null;
  private selfId: string | null = null;
  private applicationId: string | null = null;
  private sessionId: string | null = null;
  private seq: number | null = null;

  private readonly channelCache = new Map<string, DiscordChannelMeta>();
  private readonly channelFetchInflight = new Map<string, Promise<DiscordChannelMeta | null>>();
  private readonly channelFetchFailedUntil = new Map<string, number>();
  private readonly guildRolesCache = new Map<string, Map<string, bigint>>();
  private readonly guildBotRolesCache = new Map<string, string[]>();

  private ws: WebSocket | null = null;
  private stopped = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatAck = false;

  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.botToken = (opts.credentials.botToken ?? opts.credentials.token ?? "").trim();
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.discord);
    this.configuredGatewayUrl = opts.endpoints?.gatewayUrl?.trim() || undefined;
    this.secrets = collectCredentialSecrets(opts.credentials);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 200;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;
    this.heartbeatOverrideMs = opts.endpoints?.heartbeatMs;

    this.status = {
      platform: "discord",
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

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      authorization: `Bot ${this.botToken}`,
      ...extra,
    };
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.configuredGatewayUrl) return this.configuredGatewayUrl;
    if (this.resolvedGatewayUrl) return this.resolvedGatewayUrl;
    try {
      const res = await fetch(`${this.apiBaseUrl}/gateway/bot`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const base = typeof parsed?.url === "string" ? parsed.url.trim() : "";
      if (res.ok && base) {
        const parsedUrl = new URL(base);
        if (!parsedUrl.searchParams.has("v")) parsedUrl.searchParams.set("v", "10");
        if (!parsedUrl.searchParams.has("encoding")) parsedUrl.searchParams.set("encoding", "json");
        const wsUrl = parsedUrl.toString();
        this.resolvedGatewayUrl = wsUrl;
        this.setStatus({ gatewayUrl: wsUrl });
        return wsUrl;
      }
    } catch {
      // fall through to default
    }
    this.resolvedGatewayUrl = OFFICIAL_DISCORD_GATEWAY_URL;
    return OFFICIAL_DISCORD_GATEWAY_URL;
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.botToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 Discord Bot Token，请先在配置中填入。",
        fixHint: "前往 Discord Developer Portal → Bot 页面重置或复制 Bot Token。",
      };
    }

    try {
      const res = await fetch(`${this.apiBaseUrl}/users/@me`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body || typeof body.id !== "string") {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          stage: "credential.verify",
          detail: `Discord Bot Token 校验失败：${redactSecrets(msg, this.secrets)}`,
          fixHint: "请核对 Bot Token 是否有效且未被重置，并确认已授予必要的机器人权限。",
          httpStatus: res.status,
        };
      }
      this.selfId = body.id;
      if (!this.applicationId) this.applicationId = body.id;
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const disc = typeof body.discriminator === "string" && body.discriminator !== "0" ? `#${body.discriminator}` : "";
      const identityLabel = username ? `${username}${disc} (${body.id})` : `Discord Bot (${body.id})`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `Discord 机器人 ${identityLabel} 凭证校验通过。`,
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到 Discord API：${sanitizeErrorText(err, this.secrets)}`,
        fixHint: "请检查本机网络或代理配置是否可访问 Discord API。",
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
    this.awaitingHeartbeatAck = false;

    let wsUrl: string;
    try {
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
      void this.handleGatewayMessage(socket, evt.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket || this.stopped) return;
      this.opts.callbacks.log?.(`[world-transport:discord:${this.botId}] websocket error`);
    });

    socket.addEventListener("close", (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.stopped) return;
      const code = typeof evt.code === "number" ? evt.code : 1006;
      if (code === 4004 || code === 4007 || code === 4009) {
        this.sessionId = null;
        this.seq = null;
      }
      this.handleDisconnect(code, `Discord Gateway 连接断开 (code=${code})`);
    });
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
        try {
          socket.close(4009, "heartbeat_timeout");
        } catch {
          // ignore
        }
        if (this.ws === socket) {
          this.ws = null;
          this.handleDisconnect(4009, "Discord Gateway 心跳超时，正在自动重连");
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
      `[world-transport:discord:${this.botId}] disconnected (code=${code}), reconnecting in ${delayMs}ms (attempt=${attempts})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket();
    }, delayMs);
  }

  private cacheChannelRecord(raw: unknown, fallbackGuildId?: string, forceThreadType?: boolean): void {
    if (!isRecord(raw)) return;
    const id = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : "";
    if (!id) return;
    const prev = this.channelCache.get(id);
    const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : prev?.name;
    const type =
      typeof raw.type === "number"
        ? raw.type
        : forceThreadType
          ? (prev?.type ?? 11)
          : prev?.type;
    const parentId =
      raw.parent_id !== undefined && raw.parent_id !== null && String(raw.parent_id).trim() !== ""
        ? String(raw.parent_id).trim()
        : prev?.parentId;
    const guildId =
      raw.guild_id !== undefined && raw.guild_id !== null && String(raw.guild_id).trim() !== ""
        ? String(raw.guild_id).trim()
        : (fallbackGuildId ?? prev?.guildId);
    const permissionOverwrites =
      parsePermissionOverwrites(raw.permission_overwrites) ?? prev?.permissionOverwrites;
    this.channelCache.set(id, {
      id,
      ...(name ? { name } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(parentId ? { parentId } : {}),
      ...(guildId ? { guildId } : {}),
      ...(permissionOverwrites ? { permissionOverwrites } : {}),
    });
  }

  private computeChannelPermissions(args: {
    channelBody: Record<string, unknown>;
    chatKind: WorldChatKind;
    isThread: boolean;
  }): {
    sendMessages: boolean;
    createPublicThreads: boolean;
    addReactions: boolean;
    readMessageHistory: boolean;
    embedLinks: boolean;
    attachFiles: boolean;
    source: string;
  } {
    const { channelBody, chatKind, isThread } = args;
    const typeNum = typeof channelBody.type === "number" ? channelBody.type : undefined;
    if (chatKind === "private" || typeNum === 1 || typeNum === 3) {
      return {
        sendMessages: true,
        createPublicThreads: false,
        addReactions: true,
        readMessageHistory: true,
        embedLinks: true,
        attachFiles: true,
        source: "dm_default",
      };
    }

    const parentId =
      channelBody.parent_id !== undefined && channelBody.parent_id !== null
        ? String(channelBody.parent_id).trim()
        : undefined;
    const parentCached = parentId ? this.channelCache.get(parentId) : undefined;
    const guildId =
      channelBody.guild_id !== undefined && channelBody.guild_id !== null
        ? String(channelBody.guild_id).trim()
        : parentCached?.guildId;
    const overwrites =
      parsePermissionOverwrites(channelBody.permission_overwrites) ??
      parentCached?.permissionOverwrites ??
      [];

    const rolesMap = guildId ? this.guildRolesCache.get(guildId) : undefined;
    const botRoleIds = guildId ? (this.guildBotRolesCache.get(guildId) ?? []) : [];
    const botMemberId = this.selfId ?? this.applicationId ?? this.botId;

    const toFlags = (bits: bigint, source: string) => {
      const has = (bit: bigint) => (bits & bit) === bit;
      return {
        sendMessages: isThread
          ? has(DISCORD_PERM.SEND_MESSAGES_IN_THREADS) || has(DISCORD_PERM.SEND_MESSAGES)
          : has(DISCORD_PERM.SEND_MESSAGES),
        createPublicThreads: has(DISCORD_PERM.CREATE_PUBLIC_THREADS),
        addReactions: has(DISCORD_PERM.ADD_REACTIONS),
        readMessageHistory: has(DISCORD_PERM.READ_MESSAGE_HISTORY),
        embedLinks: has(DISCORD_PERM.EMBED_LINKS),
        attachFiles: has(DISCORD_PERM.ATTACH_FILES),
        source,
      };
    };

    if (rolesMap && guildId) {
      let base = rolesMap.get(guildId) ?? 0n;
      for (const roleId of botRoleIds) {
        base |= rolesMap.get(roleId) ?? 0n;
      }
      if ((base & DISCORD_PERM.ADMINISTRATOR) === DISCORD_PERM.ADMINISTRATOR) {
        return {
          sendMessages: true,
          createPublicThreads: true,
          addReactions: true,
          readMessageHistory: true,
          embedLinks: true,
          attachFiles: true,
          source: "guild_roles_administrator",
        };
      }
      let perms = base;
      const everyoneOw = overwrites.find((o) => o.id === guildId);
      if (everyoneOw) {
        perms = (perms & ~parsePermissionBits(everyoneOw.deny)) | parsePermissionBits(everyoneOw.allow);
      }
      let roleAllow = 0n;
      let roleDeny = 0n;
      for (const ow of overwrites) {
        if (ow.type === 0 && botRoleIds.includes(ow.id)) {
          roleAllow |= parsePermissionBits(ow.allow);
          roleDeny |= parsePermissionBits(ow.deny);
        }
      }
      perms = (perms & ~roleDeny) | roleAllow;
      const memberOw = overwrites.find((o) => o.type === 1 && o.id === botMemberId);
      if (memberOw) {
        perms = (perms & ~parsePermissionBits(memberOw.deny)) | parsePermissionBits(memberOw.allow);
      }
      return toFlags(
        perms,
        overwrites.length > 0 ? "guild_roles_and_overwrites" : "guild_roles",
      );
    }

    if (overwrites.length > 0) {
      let perms = DISCORD_BASELINE_TEXT_PERMS;
      const everyoneOw = guildId ? overwrites.find((o) => o.id === guildId) : undefined;
      if (everyoneOw) {
        perms = (perms & ~parsePermissionBits(everyoneOw.deny)) | parsePermissionBits(everyoneOw.allow);
      }
      const memberOw = overwrites.find(
        (o) => (o.type === 1 && (o.id === botMemberId || o.id === this.botId)),
      );
      if (memberOw) {
        perms = (perms & ~parsePermissionBits(memberOw.deny)) | parsePermissionBits(memberOw.allow);
      }
      return toFlags(perms, "channel_overwrites_partial");
    }

    return toFlags(DISCORD_BASELINE_TEXT_PERMS, "channel_metadata_only");
  }

  private async resolveApplicationId(): Promise<string> {
    if (this.applicationId) return this.applicationId;
    if (this.selfId) return this.selfId;
    if (this.botToken) {
      try {
        const res = await fetch(`${this.apiBaseUrl}/users/@me`, {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.ok && body && typeof body.id === "string" && body.id.trim()) {
          this.selfId = body.id.trim();
          this.applicationId = body.id.trim();
          return this.applicationId;
        }
      } catch {
        // fall through to botId
      }
    }
    return this.botId;
  }

  /** Edits the original deferred Discord Interaction response (`@original`). */
  async editInteractionOriginalResponse(
    applicationId: string,
    interactionToken: string,
    content: string,
  ): Promise<{ ok: boolean; status: number; errorMessage?: string }> {
    try {
      const res = await fetch(
        `${this.apiBaseUrl}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
        {
          method: "PATCH",
          headers: this.authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ content: content.slice(0, DISCORD_MAX_MESSAGE_CHARS) }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return { ok: false, status: res.status, errorMessage: redactSecrets(msg, this.secrets) };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        errorMessage: sanitizeErrorText(err, this.secrets),
      };
    }
  }

  private async fetchChannelMeta(channelId: string): Promise<DiscordChannelMeta | null> {
    const cached = this.channelCache.get(channelId);
    if (cached) return cached;
    if (!this.botToken || !channelId) return null;
    const failedUntil = this.channelFetchFailedUntil.get(channelId);
    if (failedUntil && Date.now() < failedUntil) return null;

    const inflight = this.channelFetchInflight.get(channelId);
    if (inflight) return inflight;

    const task = (async (): Promise<DiscordChannelMeta | null> => {
      try {
        const res = await fetch(`${this.apiBaseUrl}/channels/${encodeURIComponent(channelId)}`, {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        if (!res.ok) {
          this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
          return null;
        }
        const body: unknown = await res.json().catch(() => null);
        if (!isRecord(body) || body.id === undefined || body.id === null) {
          this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
          return null;
        }
        this.cacheChannelRecord(body);
        this.channelFetchFailedUntil.delete(channelId);
        return this.channelCache.get(channelId) ?? null;
      } catch {
        this.channelFetchFailedUntil.set(channelId, Date.now() + CHANNEL_FETCH_ERROR_BACKOFF_MS);
        return null;
      } finally {
        this.channelFetchInflight.delete(channelId);
      }
    })();

    this.channelFetchInflight.set(channelId, task);
    return task;
  }

  private async resolveChannelContext(args: {
    rawChannelId: string;
    guildId?: string;
    explicitThreadId?: string;
    explicitChannelName?: string;
    explicitThreadName?: string;
  }): Promise<{
    chatId: string;
    threadId?: string;
    channelName?: string;
    threadName?: string;
  }> {
    const { rawChannelId, guildId, explicitThreadId, explicitChannelName, explicitThreadName } = args;

    // Preserve explicit thread_id on synthetic / pre-normalized frames while enriching names from cache.
    if (explicitThreadId) {
      const parentMeta = this.channelCache.get(rawChannelId);
      const threadMeta = this.channelCache.get(explicitThreadId);
      return {
        chatId: rawChannelId,
        threadId: explicitThreadId,
        ...(explicitChannelName || parentMeta?.name
          ? { channelName: explicitChannelName || parentMeta?.name }
          : {}),
        ...(explicitThreadName || threadMeta?.name
          ? { threadName: explicitThreadName || threadMeta?.name }
          : {}),
      };
    }

    const meta = (await this.fetchChannelMeta(rawChannelId)) ?? this.channelCache.get(rawChannelId);
    const isThread =
      meta !== undefined &&
      meta.type !== undefined &&
      DISCORD_THREAD_TYPES.has(meta.type) &&
      Boolean(meta.parentId);

    if (isThread && meta?.parentId) {
      const parentMeta =
        this.channelCache.get(meta.parentId) ?? (await this.fetchChannelMeta(meta.parentId));
      return {
        chatId: meta.parentId,
        threadId: rawChannelId,
        ...(explicitChannelName || parentMeta?.name
          ? { channelName: explicitChannelName || parentMeta?.name }
          : {}),
        ...(explicitThreadName || meta.name
          ? { threadName: explicitThreadName || meta.name }
          : {}),
      };
    }

    const channelName = explicitChannelName || meta?.name;
    return {
      chatId: rawChannelId,
      ...(channelName ? { channelName } : {}),
      ...(guildId ? {} : {}),
    };
  }

  private async deferInteractionImmediate(interactionId: string, interactionToken: string): Promise<void> {
    try {
      await fetch(
        `${this.apiBaseUrl}/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: 5 }), // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
          signal: AbortSignal.timeout(INTERACTION_ACK_TIMEOUT_MS),
        },
      );
    } catch (err) {
      this.opts.callbacks.log?.(
        `[world-transport:discord:${this.botId}] interaction ACK failed: ${sanitizeErrorText(err, this.secrets)}`,
      );
    }
  }

  private async handleGatewayMessage(socket: WebSocket, rawData: unknown): Promise<void> {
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
      const hbMs = typeof d.heartbeat_interval === "number" && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
      this.startHeartbeat(socket, hbMs);
      if (this.sessionId && this.seq !== null) {
        socket.send(
          JSON.stringify({
            op: OP.RESUME,
            d: { token: this.botToken, session_id: this.sessionId, seq: this.seq },
          }),
        );
      } else {
        socket.send(
          JSON.stringify({
            op: OP.IDENTIFY,
            d: {
              token: this.botToken,
              intents: DEFAULT_DISCORD_INTENTS,
              properties: {
                os: process.platform,
                browser: "penguin-world",
                device: "penguin-world",
              },
            },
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
        socket.close(4007, "invalid_session");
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
        if (typeof user.id === "string") this.selfId = user.id;
        const appObj = isRecord(d.application) ? d.application : {};
        if (typeof appObj.id === "string" && appObj.id.trim()) {
          this.applicationId = appObj.id.trim();
        } else if (!this.applicationId && this.selfId) {
          this.applicationId = this.selfId;
        }
        const username = typeof user.username === "string" ? user.username.trim() : "";
        this.setStatus({
          state: "connected",
          reconnectAttempts: 0,
          lastConnectedAt: new Date().toISOString(),
          lastError: undefined,
          identityLabel: username
            ? `${username}${this.selfId ? ` (${this.selfId})` : ""}`
            : `Discord Bot (${this.selfId ?? this.botId})`,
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

      if (t === "GUILD_CREATE") {
        const guildId = d.id !== undefined && d.id !== null ? String(d.id) : undefined;
        if (guildId) {
          if (Array.isArray(d.roles)) {
            const rolesMap = new Map<string, bigint>();
            for (const role of d.roles) {
              if (!isRecord(role) || role.id === undefined || role.id === null) continue;
              rolesMap.set(String(role.id), parsePermissionBits(role.permissions));
            }
            this.guildRolesCache.set(guildId, rolesMap);
          }
          if (Array.isArray(d.members)) {
            const selfIds = new Set([this.selfId, this.applicationId, this.botId].filter(Boolean));
            for (const mem of d.members) {
              if (!isRecord(mem)) continue;
              const u = isRecord(mem.user) ? mem.user : null;
              const uid = u?.id !== undefined && u?.id !== null ? String(u.id) : "";
              if (uid && selfIds.has(uid) && Array.isArray(mem.roles)) {
                this.guildBotRolesCache.set(
                  guildId,
                  mem.roles.map((r) => String(r)).filter(Boolean),
                );
              }
            }
          }
        }
        if (Array.isArray(d.channels)) {
          for (const ch of d.channels) this.cacheChannelRecord(ch, guildId);
        }
        if (Array.isArray(d.threads)) {
          for (const th of d.threads) this.cacheChannelRecord(th, guildId, true);
        }
        return;
      }

      if (t === "CHANNEL_CREATE" || t === "CHANNEL_UPDATE") {
        this.cacheChannelRecord(d);
        return;
      }

      if (t === "THREAD_CREATE" || t === "THREAD_UPDATE") {
        this.cacheChannelRecord(d, undefined, true);
        return;
      }

      if (t === "THREAD_LIST_SYNC") {
        const guildId = d.guild_id !== undefined && d.guild_id !== null ? String(d.guild_id) : undefined;
        if (Array.isArray(d.threads)) {
          for (const th of d.threads) this.cacheChannelRecord(th, guildId, true);
        }
        return;
      }

      if (t === "INTERACTION_CREATE") {
        const interactionId = d.id !== undefined && d.id !== null ? String(d.id) : "";
        const interactionToken = typeof d.token === "string" ? d.token : "";
        const interactionAppId =
          typeof d.application_id === "string" && d.application_id.trim()
            ? d.application_id.trim()
            : (this.applicationId ?? this.selfId ?? this.botId);
        if (typeof d.application_id === "string" && d.application_id.trim()) {
          this.applicationId = d.application_id.trim();
        }
        // Enforce Discord's hard <3s interaction deadline immediately upon receipt!
        if (interactionId && interactionToken) {
          await this.deferInteractionImmediate(interactionId, interactionToken);
        }
        const isGroup = d.guild_id !== undefined && d.guild_id !== null;
        const guildId = isGroup ? String(d.guild_id) : undefined;
        const rawChannelId =
          d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : "dc_channel";
        const explicitThreadId =
          d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
        // Cache inline channel object if Discord includes `d.channel` on INTERACTION_CREATE
        if (isRecord(d.channel)) this.cacheChannelRecord(d.channel, guildId);
        const resolved = await this.resolveChannelContext({
          rawChannelId,
          ...(guildId ? { guildId } : {}),
          ...(explicitThreadId ? { explicitThreadId } : {}),
          ...(typeof d.channel_name === "string" ? { explicitChannelName: d.channel_name } : {}),
          ...(typeof d.thread_name === "string" ? { explicitThreadName: d.thread_name } : {}),
        });
        const scopeKey = resolved.threadId
          ? `discord/${this.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}/thread/${resolved.threadId}`
          : `discord/${this.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}`;

        const dataObj = isRecord(d.data) ? d.data : {};
        const isApplicationCommand = d.type === 2;
        const commandName =
          isApplicationCommand && typeof dataObj.name === "string"
            ? dataObj.name.trim().toLowerCase()
            : undefined;
        const commandOptions: Record<string, unknown> = {};
        if (isApplicationCommand && Array.isArray(dataObj.options)) {
          for (const opt of dataObj.options) {
            if (!isRecord(opt) || typeof opt.name !== "string") continue;
            commandOptions[opt.name] = opt.value;
          }
        }
        const actor =
          isRecord(d.member) && isRecord(d.member.user)
            ? d.member.user
            : isRecord(d.user)
              ? d.user
              : {};
        const senderId =
          actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;

        const enrichedD: Record<string, unknown> = {
          ...d,
          application_id: interactionAppId,
          channel_id: resolved.chatId,
          ...(resolved.threadId ? { thread_id: resolved.threadId } : {}),
          ...(resolved.channelName ? { channel_name: resolved.channelName } : {}),
          ...(resolved.threadName ? { thread_name: resolved.threadName } : {}),
        };

        await this.opts.callbacks.onInbound({
          platform: "discord",
          botId: this.botId,
          scopeKey,
          ...(interactionId ? { interactionId } : {}),
          frame: {
            t: "INTERACTION_CREATE",
            d: enrichedD,
            ...(payload.s !== undefined ? { s: payload.s } : {}),
            ...(commandName
              ? {
                  commandName,
                  options: commandOptions,
                  interactionToken,
                  applicationId: interactionAppId,
                  ...(senderId ? { senderId } : {}),
                  channelId: resolved.chatId,
                  ...(guildId ? { guildId } : {}),
                }
              : {}),
          },
        });
        return;
      }

      if (t === "MESSAGE_CREATE") {
        const author = isRecord(d.author) ? d.author : {};
        const authorId = author.id !== undefined && author.id !== null ? String(author.id) : "";
        if (
          author.bot === true ||
          author.system === true ||
          (this.selfId !== null && authorId === this.selfId) ||
          (authorId !== "" && authorId === this.botId)
        ) {
          return;
        }

        const isGroup = d.guild_id !== undefined && d.guild_id !== null;
        const guildId = isGroup ? String(d.guild_id) : undefined;
        const rawChannelId =
          d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : "dc_channel";
        const explicitThreadId =
          d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
        const resolved = await this.resolveChannelContext({
          rawChannelId,
          ...(guildId ? { guildId } : {}),
          ...(explicitThreadId ? { explicitThreadId } : {}),
          ...(typeof d.channel_name === "string" ? { explicitChannelName: d.channel_name } : {}),
          ...(typeof d.thread_name === "string" ? { explicitThreadName: d.thread_name } : {}),
        });
        const scopeKey = resolved.threadId
          ? `discord/${this.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}/thread/${resolved.threadId}`
          : `discord/${this.botId}/${isGroup ? "group" : "private"}/${resolved.chatId}`;

        const attachments: WorldHistoryAttachment[] = [];
        const rawAtts = Array.isArray(d.attachments) ? d.attachments : [];
        const retain = this.opts.mediaStager?.shouldRetainScopeMedia(scopeKey) ?? true;
        for (const item of rawAtts) {
          if (!isRecord(item)) continue;
          const url = typeof item.url === "string" ? item.url.trim() : "";
          if (!url) continue;
          const contentType = typeof item.content_type === "string" ? item.content_type : "";
          const kind: WorldHistoryAttachment["kind"] = contentType.startsWith("image/")
            ? "image"
            : contentType.startsWith("audio/")
              ? "voice"
              : "file";
          const staged = await this.downloadAttachment({
            scopeKey,
            mediaId: typeof item.id === "string" ? item.id : undefined,
            url,
            fileName: typeof item.filename === "string" ? item.filename : undefined,
            kind,
            retain,
          }).catch(() => null);
          if (staged) attachments.push(staged);
        }

        const quotedMessage = extractDiscordQuotedMessage(d);
        const enrichedD: Record<string, unknown> = {
          ...d,
          channel_id: resolved.chatId,
          ...(resolved.threadId ? { thread_id: resolved.threadId } : {}),
          ...(resolved.channelName ? { channel_name: resolved.channelName } : {}),
          ...(resolved.threadName ? { thread_name: resolved.threadName } : {}),
        };

        await this.opts.callbacks.onInbound({
          platform: "discord",
          botId: this.botId,
          scopeKey,
          frame: {
            t: "MESSAGE_CREATE",
            d: enrichedD,
            ...(payload.s !== undefined ? { s: payload.s } : {}),
            ...(quotedMessage ? { quotedMessage } : {}),
          },
          ...(quotedMessage ? { quotedMessage } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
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
    const res = await fetch(req.url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() ||
      guessMimeType(req.fileName, req.kind);
    const fileName = sanitizeFileName(
      req.fileName,
      req.kind === "image" ? "discord_image.png" : "discord_file.bin",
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
    const targetChannel = req.threadId ?? req.chatId;
    if (!targetChannel) return;
    try {
      await fetch(`${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/typing`, {
        method: "POST",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort typing indicator
    }
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const targetChannel = req.threadId ?? req.chatId;
    const url = `${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages`;
    const chunks = req.text.trim() === "" ? [""] : splitDiscordMessage(req.text, DISCORD_DEFAULT_CHUNK_LIMIT);

    try {
      let firstMessageId: string | undefined;
      const sentAttachments: WorldHistoryAttachment[] = [];

      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const chunkText = chunks[chunkIdx]!;
        const isFirst = chunkIdx === 0;
        const isLast = chunkIdx === chunks.length - 1;
        const components =
          isLast && req.buttons && req.buttons.length > 0
            ? req.buttons.slice(0, 5).map((row) => ({
                type: 1,
                components: row.slice(0, 5).map((btn) => ({
                  type: 2,
                  style:
                    btn.style === "success"
                      ? 3
                      : btn.style === "danger"
                        ? 4
                        : btn.style === "secondary"
                          ? 2
                          : 1,
                  label: btn.label.slice(0, 80),
                  custom_id: btn.callbackData.slice(0, 100),
                })),
              }))
            : undefined;
        const payloadObj: Record<string, unknown> = {
          ...(chunkText.trim() !== "" ? { content: chunkText } : {}),
          ...(isFirst && req.mode === "reply" && req.replyToMessageId
            ? {
                message_reference: {
                  message_id: req.replyToMessageId,
                  fail_if_not_exists: false,
                },
              }
            : {}),
          ...(components ? { components } : {}),
        };

        let res: Response;
        if (isFirst && req.attachments && req.attachments.length > 0) {
          const form = new FormData();
          const attDescriptors: Array<{ id: number; filename: string }> = [];
          for (let i = 0; i < req.attachments.length; i++) {
            const att = req.attachments[i]!;
            const bytes = await fs.readFile(att.filePath);
            const fileName = sanitizeFileName(att.fileName ?? path.basename(att.filePath), `file_${i}.bin`);
            const mimeType = att.mimeType ?? guessMimeType(fileName, att.kind);
            attDescriptors.push({ id: i, filename: fileName });
            form.append(`files[${i}]`, new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
            sentAttachments.push({
              kind: att.kind,
              label: fileName,
              fileName,
              mimeType,
              sizeBytes: bytes.length,
            });
          }
          payloadObj.attachments = attDescriptors;
          form.append("payload_json", JSON.stringify(payloadObj));

          res = await fetch(url, {
            method: "POST",
            headers: this.authHeaders(),
            body: form,
            signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
          });
        } else {
          res = await fetch(url, {
            method: "POST",
            headers: this.authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify(payloadObj),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          });
        }

        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            errorCode: `discord_send_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        if (firstMessageId === undefined && body?.id !== undefined) {
          firstMessageId = String(body.id);
        }
      }

      return {
        ok: true,
        ...(firstMessageId !== undefined ? { remoteMessageId: firstMessageId } : {}),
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
    const targetChannel = req.threadId ?? req.chatId;
    const limit = Math.max(1, Math.min(100, Math.floor(req.limit || 20)));
    try {
      const res = await fetch(
        `${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages?limit=${limit}`,
        {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        },
      );
      const parsed: unknown = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(parsed)) {
        const errMsg =
          isRecord(parsed) && typeof parsed.message === "string"
            ? parsed.message
            : `拉取 Discord 频道历史失败 (HTTP ${res.status})`;
        return {
          ok: false,
          supported: true,
          source: "none",
          messages: [],
          errorCode: `discord_history_${res.status}`,
          notice: redactSecrets(errMsg, this.secrets),
        };
      }

      const mapped: WorldHistoryMessage[] = [];
      let seqId = 1;
      for (const item of parsed) {
        if (!isRecord(item)) continue;
        const author = isRecord(item.author) ? item.author : {};
        const authorId = author.id !== undefined && author.id !== null ? String(author.id) : "dc_user";
        const authorLabel =
          typeof author.username === "string"
            ? author.username
            : typeof author.global_name === "string"
              ? author.global_name
              : undefined;
        const tsMs =
          typeof item.timestamp === "string" && !Number.isNaN(Date.parse(item.timestamp))
            ? Date.parse(item.timestamp)
            : Date.now();
        const isBotSelf = author.bot === true || (this.selfId !== null && authorId === this.selfId);
        const rawAtts = Array.isArray(item.attachments) ? item.attachments.filter(isRecord) : [];
        const rawContent = typeof item.content === "string" ? item.content : "";
        const attNames = rawAtts
          .map((a) => (typeof a.filename === "string" && a.filename.trim() ? a.filename.trim() : "附件"))
          .filter(Boolean);
        const body =
          rawContent || (attNames.length > 0 ? `[附件: ${attNames.join(", ")}]` : "");
        mapped.push({
          id: seqId++,
          scopeKey: req.scopeKey,
          eventId: item.id !== undefined ? String(item.id) : `dc_hist_${seqId}`,
          platform: "discord",
          senderId: authorId,
          ...(authorLabel ? { senderLabel: authorLabel } : {}),
          direction: isBotSelf ? "outbound" : "inbound",
          body,
          createdAtMs: tsMs,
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
      if (req.action === "reaction.add") {
        const targetChannel = req.threadId ?? req.chatId;
        const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const emoji = String(req.args?.emoji ?? "👍").trim();
        if (!messageId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法添加 Discord 表情回应。",
          };
        }
        const encodedEmoji = normalizeDiscordEmojiForUrl(emoji);
        const res = await fetch(
          `${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}/reactions/${encodedEmoji}/@me`,
          {
            method: "PUT",
            headers: this.authHeaders(),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_reaction_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { channelId: targetChannel, messageId, emoji },
        };
      }

      if (req.action === "discord.channel.info") {
        const targetChannel = req.threadId ?? req.chatId;
        const res = await fetch(`${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}`, {
          method: "GET",
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_channel_info_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        this.cacheChannelRecord(body);
        const typeNum = typeof body.type === "number" ? body.type : undefined;
        const isThread = typeNum !== undefined && DISCORD_THREAD_TYPES.has(typeNum);
        const threadMeta = isRecord(body.thread_metadata) ? body.thread_metadata : null;
        const permissions = this.computeChannelPermissions({
          channelBody: body,
          chatKind: req.chatKind,
          isThread,
        });
        return {
          ok: true,
          action: req.action,
          result: {
            channelId: String(body.id ?? targetChannel),
            name: typeof body.name === "string" ? body.name : undefined,
            type: typeNum,
            isThread,
            ...(body.parent_id !== undefined && body.parent_id !== null
              ? { parentId: String(body.parent_id) }
              : {}),
            ...(body.guild_id !== undefined && body.guild_id !== null
              ? { guildId: String(body.guild_id) }
              : {}),
            ...(typeof body.topic === "string" && body.topic.trim() ? { topic: body.topic.trim() } : {}),
            ...(typeof body.rate_limit_per_user === "number"
              ? { rateLimitPerUserSec: body.rate_limit_per_user }
              : {}),
            ...(threadMeta
              ? {
                  archived: Boolean(threadMeta.archived),
                  locked: Boolean(threadMeta.locked),
                  autoArchiveDurationMin:
                    typeof threadMeta.auto_archive_duration === "number"
                      ? threadMeta.auto_archive_duration
                      : undefined,
                }
              : {}),
            ...(typeof body.message_count === "number" ? { messageCount: body.message_count } : {}),
            ...(typeof body.member_count === "number" ? { memberCount: body.member_count } : {}),
            permissions,
            scopeKey: req.scopeKey,
          },
        };
      }

      if (req.action === "discord.commands.sync") {
        const explicitAppId = String(req.args?.applicationId ?? req.args?.appId ?? "").trim();
        const appId = explicitAppId || (await this.resolveApplicationId());
        const forceGlobal = req.args?.global === true;
        let guildId = forceGlobal
          ? ""
          : String(req.args?.guildId ?? req.args?.guild_id ?? "").trim();
        if (!forceGlobal && !guildId) {
          const cached =
            (req.threadId ? this.channelCache.get(req.threadId) : undefined) ??
            this.channelCache.get(req.chatId);
          guildId = cached?.guildId ?? "";
        }
        if (!forceGlobal && !guildId && req.chatKind === "group" && req.chatId) {
          const meta = await this.fetchChannelMeta(req.chatId).catch(() => null);
          guildId = meta?.guildId ?? "";
        }

        const endpoint = guildId
          ? `${this.apiBaseUrl}/applications/${encodeURIComponent(appId)}/guilds/${encodeURIComponent(guildId)}/commands`
          : `${this.apiBaseUrl}/applications/${encodeURIComponent(appId)}/commands`;
        const res = await fetch(endpoint, {
          method: "PUT",
          headers: this.authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(DEFAULT_DISCORD_SLASH_COMMANDS),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as unknown;
        if (!res.ok) {
          const msg =
            isRecord(body) && typeof body.message === "string"
              ? body.message
              : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_commands_sync_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        const registered = Array.isArray(body)
          ? body
              .filter(isRecord)
              .map((c) => (typeof c.name === "string" ? c.name : ""))
              .filter(Boolean)
          : DEFAULT_DISCORD_SLASH_COMMANDS.map((c) => c.name);
        return {
          ok: true,
          action: req.action,
          result: {
            applicationId: appId,
            scope: guildId ? "guild" : "global",
            ...(guildId ? { guildId } : {}),
            commands: registered,
            count: registered.length,
          },
        };
      }

      if (req.action === "discord.interaction.followup") {
        const appId =
          String(req.args?.applicationId ?? req.args?.appId ?? "").trim() ||
          (await this.resolveApplicationId());
        const interactionToken = String(req.args?.interactionToken ?? req.args?.token ?? "").trim();
        const content = String(req.args?.content ?? req.args?.text ?? "").trim();
        if (!interactionToken || !content) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_interaction_followup_args",
            errorMessage: "缺少 interactionToken 或回复内容，无法更新 Discord 交互响应。",
          };
        }
        const editRes = await this.editInteractionOriginalResponse(appId, interactionToken, content);
        if (!editRes.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_interaction_followup_${editRes.status}`,
            errorMessage: editRes.errorMessage ?? `HTTP ${editRes.status}`,
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { applicationId: appId, updated: true },
        };
      }

      if (req.action === "discord.thread.create") {
        if (req.chatKind !== "group") {
          return {
            ok: false,
            action: req.action,
            errorCode: "discord_thread_group_only",
            errorMessage: "仅 Discord 服务器频道支持创建子线程（Thread）。",
          };
        }
        const parentChannelId = req.chatId;
        const rawName = String(req.args?.name ?? req.args?.title ?? "新子帖").trim() || "新子帖";
        const name = rawName.slice(0, 100);
        const rawAutoArchive = Number(req.args?.autoArchiveDuration ?? req.args?.auto_archive_duration ?? 1440);
        const autoArchiveDuration = [60, 1440, 4320, 10080].includes(rawAutoArchive) ? rawAutoArchive : 1440;
        const sourceMessageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const isPrivate = req.args?.private === true;

        const endpoint = sourceMessageId
          ? `${this.apiBaseUrl}/channels/${encodeURIComponent(parentChannelId)}/messages/${encodeURIComponent(sourceMessageId)}/threads`
          : `${this.apiBaseUrl}/channels/${encodeURIComponent(parentChannelId)}/threads`;
        const payloadBody: Record<string, unknown> = sourceMessageId
          ? { name, auto_archive_duration: autoArchiveDuration }
          : {
              name,
              auto_archive_duration: autoArchiveDuration,
              type: isPrivate ? 12 : 11,
            };

        const res = await fetch(endpoint, {
          method: "POST",
          headers: this.authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(payloadBody),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body || body.id === undefined || body.id === null) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_thread_create_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        const threadId = String(body.id);
        this.cacheChannelRecord(
          {
            ...body,
            id: threadId,
            parent_id: body.parent_id ?? parentChannelId,
            name: body.name ?? name,
            type: typeof body.type === "number" ? body.type : isPrivate ? 12 : 11,
          },
          undefined,
          true,
        );
        return {
          ok: true,
          action: req.action,
          result: {
            threadId,
            parentChannelId,
            name: typeof body.name === "string" ? body.name : name,
            type: typeof body.type === "number" ? body.type : isPrivate ? 12 : 11,
            scopeKey: `discord/${this.botId}/group/${parentChannelId}/thread/${threadId}`,
          },
        };
      }

      if (req.action === "discord.message.edit") {
        const targetChannel = req.threadId ?? req.chatId;
        const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        const content = String(req.args?.content ?? req.args?.text ?? "").trim();
        if (!messageId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法编辑 Discord 消息。",
          };
        }
        if (!content) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_content",
            errorMessage: "缺少修改后的消息内容（text / content）。",
          };
        }
        const clipped = content.slice(0, DISCORD_MAX_MESSAGE_CHARS);
        const editPayload: Record<string, unknown> = {
          content: clipped,
          ...(req.args?.clearButtons === true
            ? { components: [] }
            : Array.isArray(req.args?.components)
              ? { components: req.args.components }
              : {}),
        };
        const res = await fetch(
          `${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}`,
          {
            method: "PATCH",
            headers: this.authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify(editPayload),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_edit_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: {
            channelId: targetChannel,
            messageId,
            edited: true,
            content: typeof body?.content === "string" ? body.content : clipped,
          },
        };
      }

      if (req.action === "discord.message.delete") {
        const targetChannel = req.threadId ?? req.chatId;
        const messageId = String(req.args?.messageId ?? req.eventId ?? "").trim();
        if (!messageId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "missing_message_id",
            errorMessage: "缺少目标消息 ID，无法撤回 Discord 消息。",
          };
        }
        const res = await fetch(
          `${this.apiBaseUrl}/channels/${encodeURIComponent(targetChannel)}/messages/${encodeURIComponent(messageId)}`,
          {
            method: "DELETE",
            headers: this.authHeaders(),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `discord_delete_${res.status}`,
            errorMessage: redactSecrets(msg, this.secrets),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: { channelId: targetChannel, messageId, deleted: true },
        };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `Discord 平台暂不支持动作 ${req.action}`,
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
