/**
 * WorldTransportSupervisor — Connection Supervisor, Secret Vault, and Ephemeral Media Stager.
 *
 * Design principles (dsh-im Connection Supervisor + AstrBot media safety):
 * 1. Secret isolation: credentials are persisted ONLY in `credentialStorePath` (0o600 JSON) or
 *    in-memory Map — NEVER stored in SQLite `world_accounts.config_json` and NEVER returned in
 *    `getStatus()`, `listStatuses()`, `probeAccount()`, logs, or error strings.
 * 2. Controlled media staging: inbound attachments are written under `<mediaStagingDir>/<scopeHash>/`.
 *    When `retain === false` (i.e. `retainHistory === false`), files are tracked as ephemeral and
 *    deleted cleanly by `cleanupEphemeralMedia(scopeKey)`.
 * 3. Unified lifecycle: manages `Map<string, WorldPlatformTransport>` keyed by `${platform}:${botId}`
 *    with `syncAccounts`, `startTransport`, `stopTransport`, `stopAll`, `probeAccount`,
 *    `sendMessage`, `fetchRemoteHistory`, `callAction`, `getStatus`, and `listStatuses`.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  WorldAccountRecord,
  WorldAccountTestRequest,
  WorldChatKind,
  WorldHistoryAttachment,
  WorldPlatform,
  WorldTransportStatusInfo,
} from "../world-vocabulary.js";
import { DiscordWorldTransport } from "./discord-transport.js";
import { FeishuWorldTransport } from "./feishu-transport.js";
import { GitHubWorldTransport } from "./github-transport.js";
import { QQWorldTransport } from "./qq-transport.js";
import { TelegramWorldTransport } from "./telegram-transport.js";
import {
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  isRecord,
  redactSecrets,
  sanitizeFileName,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportCredentials,
  type WorldTransportEndpointConfig,
  type WorldTransportHistoryResult,
  type WorldTransportInboundPayload,
  type WorldTransportMediaStager,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
} from "./types.js";
import { WeChatWorldTransport } from "./wechat-transport.js";

export interface WorldTransportSupervisorOptions {
  /** Optional JSON file path (mode 0o600) for persisting bot credentials outside SQLite. */
  credentialStorePath?: string;
  /** Controlled base directory for staging downloaded inbound attachments. */
  mediaStagingDir?: string;
  /** Callback fired when any active transport receives a live inbound event. */
  onInbound?: (payload: WorldTransportInboundPayload) => void | Promise<void>;
  /** Callback fired whenever any managed transport changes connection state. */
  onStatusChange?: (status: WorldTransportStatusInfo) => void;
  /** Policy lookup determining whether inbound media for `scopeKey` should be retained or ephemeral. */
  shouldRetainScopeMedia?: (scopeKey: string) => boolean;
  /** Optional diagnostic logger (all output is secret-redacted). */
  log?: (line: string) => void;
}

function botKey(platform: WorldPlatform, botId: string): string {
  return `${platform}:${botId}`;
}

function hasAnySecret(creds: WorldTransportCredentials | undefined): boolean {
  if (!creds) return false;
  return Boolean(
    creds.appSecret?.trim() ||
      creds.botToken?.trim() ||
      creds.token?.trim() ||
      creds.privateKeyPem?.trim() ||
      creds.privateKeyPath?.trim(),
  );
}

function normalizeRepoList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = [
    ...new Set(
      raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractEndpointsFromConfig(
  config: Record<string, unknown> | undefined,
): WorldTransportEndpointConfig {
  if (!config) return {};
  const out: WorldTransportEndpointConfig = {};
  if (typeof config.apiBaseUrl === "string" && config.apiBaseUrl.trim() !== "") {
    out.apiBaseUrl = config.apiBaseUrl.trim();
  }
  if (typeof config.gatewayUrl === "string" && config.gatewayUrl.trim() !== "") {
    out.gatewayUrl = config.gatewayUrl.trim();
  }
  if (typeof config.pollIntervalMs === "number" && Number.isFinite(config.pollIntervalMs)) {
    out.pollIntervalMs = config.pollIntervalMs;
  }
  if (typeof config.heartbeatMs === "number" && Number.isFinite(config.heartbeatMs)) {
    out.heartbeatMs = config.heartbeatMs;
  }
  if (typeof config.reconnectBaseMs === "number" && Number.isFinite(config.reconnectBaseMs)) {
    out.reconnectBaseMs = config.reconnectBaseMs;
  }
  if (typeof config.reconnectMaxMs === "number" && Number.isFinite(config.reconnectMaxMs)) {
    out.reconnectMaxMs = config.reconnectMaxMs;
  }
  if (typeof config.liveTransport === "boolean") {
    out.liveTransport = config.liveTransport;
  }
  return out;
}

function fingerprintConfig(
  creds: WorldTransportCredentials,
  endpoints: WorldTransportEndpointConfig,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        appId: creds.appId ?? "",
        appSecret: creds.appSecret ?? "",
        token: creds.token ?? "",
        botToken: creds.botToken ?? "",
        installationId: creds.installationId ?? "",
        privateKeyPath: creds.privateKeyPath ?? "",
        privateKeyPem: creds.privateKeyPem ?? "",
        repos: creds.repos ?? [],
        apiBaseUrl: endpoints.apiBaseUrl ?? "",
        gatewayUrl: endpoints.gatewayUrl ?? "",
        pollIntervalMs: endpoints.pollIntervalMs ?? null,
        heartbeatMs: endpoints.heartbeatMs ?? null,
        reconnectBaseMs: endpoints.reconnectBaseMs ?? null,
        reconnectMaxMs: endpoints.reconnectMaxMs ?? null,
      }),
    )
    .digest("hex");
}

/** Factory instantiating the concrete real protocol transport for a platform. */
export function createPlatformTransport(
  platform: WorldPlatform,
  opts: WorldTransportOptions,
): WorldPlatformTransport {
  switch (platform) {
    case "qq":
      return new QQWorldTransport(opts);
    case "feishu":
      return new FeishuWorldTransport(opts);
    case "telegram":
      return new TelegramWorldTransport(opts);
    case "discord":
      return new DiscordWorldTransport(opts);
    case "wechat":
      return new WeChatWorldTransport(opts);
    case "github":
      return new GitHubWorldTransport(opts);
  }
}

export class WorldTransportSupervisor {
  private readonly credentialStorePath?: string;
  private readonly mediaStagingDir: string;
  private readonly credentialVault = new Map<string, WorldTransportCredentials>();
  private readonly transports = new Map<string, WorldPlatformTransport>();
  private readonly transportFingerprints = new Map<string, string>();
  private readonly statuses = new Map<string, WorldTransportStatusInfo>();
  private readonly ephemeralMediaByScope = new Map<string, Set<string>>();

  private readonly mediaStager: WorldTransportMediaStager;

  constructor(private readonly opts: WorldTransportSupervisorOptions = {}) {
    this.credentialStorePath = opts.credentialStorePath?.trim() || undefined;
    this.mediaStagingDir =
      opts.mediaStagingDir?.trim() ||
      path.join(os.tmpdir(), "penguin-world-media-staging");

    this.loadCredentialVault();

    this.mediaStager = {
      shouldRetainScopeMedia: (scopeKey: string) =>
        this.opts.shouldRetainScopeMedia ? this.opts.shouldRetainScopeMedia(scopeKey) : true,
      stageInboundMedia: async (input) => {
        const scopeHash = createHash("sha256").update(input.scopeKey).digest("hex").slice(0, 16);
        const scopeDir = path.join(this.mediaStagingDir, scopeHash);
        await fsp.mkdir(scopeDir, { recursive: true });
        const safeName = sanitizeFileName(input.fileName, `${input.kind}.bin`);
        const filePath = path.join(scopeDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`);
        await fsp.writeFile(filePath, input.data);

        if (!input.retain) {
          let set = this.ephemeralMediaByScope.get(input.scopeKey);
          if (!set) {
            set = new Set<string>();
            this.ephemeralMediaByScope.set(input.scopeKey, set);
          }
          set.add(filePath);
        }

        return {
          kind: input.kind,
          label: input.label ?? safeName,
          fileName: safeName,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          sizeBytes: input.data.length,
          localPath: filePath,
          ...(input.mediaId ? { mediaId: input.mediaId } : {}),
        };
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Credential Vault (0o600 isolated JSON / in-memory Map — zero secret leaks)
  // ---------------------------------------------------------------------------

  private allKnownSecrets(extra?: WorldTransportCredentials): string[] {
    const out: string[] = [];
    for (const creds of this.credentialVault.values()) {
      out.push(...collectCredentialSecrets(creds));
    }
    if (extra) out.push(...collectCredentialSecrets(extra));
    return out;
  }

  private redact(text: string, extra?: WorldTransportCredentials): string {
    return redactSecrets(text, this.allKnownSecrets(extra));
  }

  private sanitizeStatus(
    status: WorldTransportStatusInfo,
    extra?: WorldTransportCredentials,
  ): WorldTransportStatusInfo {
    return {
      ...status,
      ...(status.identityLabel ? { identityLabel: this.redact(status.identityLabel, extra) } : {}),
      ...(status.lastError ? { lastError: this.redact(status.lastError, extra) } : {}),
      ...(status.apiBaseUrl ? { apiBaseUrl: this.redact(status.apiBaseUrl, extra) } : {}),
      ...(status.gatewayUrl ? { gatewayUrl: this.redact(status.gatewayUrl, extra) } : {}),
    };
  }

  private loadCredentialVault(): void {
    if (!this.credentialStorePath) return;
    try {
      if (!fs.existsSync(this.credentialStorePath)) return;
      const raw = fs.readFileSync(this.credentialStorePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      for (const [key, val] of Object.entries(parsed)) {
        if (!isRecord(val)) continue;
        const creds: WorldTransportCredentials = {};
        if (typeof val.appId === "string" && val.appId.trim() !== "") creds.appId = val.appId.trim();
        if (typeof val.appSecret === "string" && val.appSecret.trim() !== "") {
          creds.appSecret = val.appSecret.trim();
        }
        if (typeof val.token === "string" && val.token.trim() !== "") creds.token = val.token.trim();
        if (typeof val.botToken === "string" && val.botToken.trim() !== "") {
          creds.botToken = val.botToken.trim();
        }
        if (typeof val.installationId === "string" && val.installationId.trim() !== "") {
          creds.installationId = val.installationId.trim();
        }
        if (typeof val.privateKeyPath === "string" && val.privateKeyPath.trim() !== "") {
          creds.privateKeyPath = val.privateKeyPath.trim();
        }
        if (typeof val.privateKeyPem === "string" && val.privateKeyPem.trim() !== "") {
          creds.privateKeyPem = val.privateKeyPem.trim();
        }
        const repos = normalizeRepoList(val.repos);
        if (repos) creds.repos = repos;
        if (hasAnySecret(creds) || creds.appId || creds.installationId) {
          this.credentialVault.set(key, creds);
        }
      }
    } catch {
      // Ignore corrupt/unreadable vault file on startup
    }
  }

  private persistCredentialVault(): void {
    if (!this.credentialStorePath) return;
    const dir = path.dirname(this.credentialStorePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized: Record<string, WorldTransportCredentials> = {};
    for (const [k, v] of this.credentialVault.entries()) {
      serialized[k] = { ...v };
    }
    const tmpPath = `${this.credentialStorePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(serialized, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.credentialStorePath);
    try {
      fs.chmodSync(this.credentialStorePath, 0o600);
    } catch {
      // Best-effort chmod on Windows
    }
  }

  setCredentials(
    platform: WorldPlatform,
    botId: string,
    credentials: WorldTransportCredentials,
  ): void {
    const key = botKey(platform, botId);
    const cleaned: WorldTransportCredentials = {};
    if (credentials.appId?.trim()) cleaned.appId = credentials.appId.trim();
    if (credentials.appSecret?.trim()) cleaned.appSecret = credentials.appSecret.trim();
    if (credentials.token?.trim()) cleaned.token = credentials.token.trim();
    if (credentials.botToken?.trim()) cleaned.botToken = credentials.botToken.trim();
    if (credentials.installationId?.trim()) cleaned.installationId = credentials.installationId.trim();
    if (credentials.privateKeyPath?.trim()) cleaned.privateKeyPath = credentials.privateKeyPath.trim();
    if (credentials.privateKeyPem?.trim()) cleaned.privateKeyPem = credentials.privateKeyPem.trim();
    const repos = normalizeRepoList(credentials.repos);
    if (repos) cleaned.repos = repos;
    this.credentialVault.set(key, cleaned);
    this.persistCredentialVault();
  }

  hasCredentials(platform: WorldPlatform, botId: string): boolean {
    return hasAnySecret(this.credentialVault.get(botKey(platform, botId)));
  }

  deleteCredentials(platform: WorldPlatform, botId: string): void {
    const key = botKey(platform, botId);
    if (this.credentialVault.delete(key)) {
      this.persistCredentialVault();
    }
  }

  // ---------------------------------------------------------------------------
  // Controlled Ephemeral Media Cleanup
  // ---------------------------------------------------------------------------

  getEphemeralMediaPaths(scopeKey: string): string[] {
    return [...(this.ephemeralMediaByScope.get(scopeKey) ?? [])];
  }

  async cleanupEphemeralMedia(scopeKey: string): Promise<number> {
    const paths = this.ephemeralMediaByScope.get(scopeKey);
    if (!paths || paths.size === 0) return 0;
    let deleted = 0;
    for (const filePath of [...paths]) {
      try {
        await fsp.unlink(filePath);
        deleted++;
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") {
          // already removed
        }
      }
      paths.delete(filePath);
    }
    this.ephemeralMediaByScope.delete(scopeKey);
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Transport Lifecycle & Supervision
  // ---------------------------------------------------------------------------

  private recordStatus(status: WorldTransportStatusInfo): void {
    const sanitized = this.sanitizeStatus(status);
    this.statuses.set(botKey(sanitized.platform, sanitized.botId), sanitized);
    this.opts.onStatusChange?.(sanitized);
  }

  async startTransport(
    platform: WorldPlatform,
    botId: string,
    opts?: {
      credentials?: WorldTransportCredentials;
      endpoints?: WorldTransportEndpointConfig;
    },
  ): Promise<WorldTransportStatusInfo> {
    const key = botKey(platform, botId);
    if (opts?.credentials) {
      this.setCredentials(platform, botId, opts.credentials);
    }
    const creds = this.credentialVault.get(key) ?? {};
    const endpoints = opts?.endpoints ?? {};

    await this.stopTransport(platform, botId);

    const transport = createPlatformTransport(platform, {
      botId,
      credentials: creds,
      endpoints,
      mediaStager: this.mediaStager,
      callbacks: {
        onInbound: async (payload) => {
          await this.opts.onInbound?.(payload);
        },
        onStatusChange: (st) => {
          this.recordStatus(st);
        },
        log: (line) => {
          this.opts.log?.(this.redact(line, creds));
        },
      },
    });

    this.transports.set(key, transport);
    this.transportFingerprints.set(key, fingerprintConfig(creds, endpoints));
    await transport.start();
    const current = this.sanitizeStatus(transport.getStatus(), creds);
    this.statuses.set(key, current);
    return current;
  }

  async stopTransport(platform: WorldPlatform, botId: string): Promise<void> {
    const key = botKey(platform, botId);
    const existing = this.transports.get(key);
    this.transports.delete(key);
    this.transportFingerprints.delete(key);
    if (existing) {
      try {
        await existing.stop();
      } catch {
        // ignore teardown errors
      }
    }
  }

  async stopAll(): Promise<void> {
    const running = [...this.transports.entries()];
    this.transports.clear();
    this.transportFingerprints.clear();
    await Promise.all(
      running.map(async ([key, transport]) => {
        try {
          await transport.stop();
        } catch {
          // ignore
        }
        const prev = this.statuses.get(key);
        if (prev) {
          this.statuses.set(key, {
            ...prev,
            state: "disconnected",
            stateLabel: TRANSPORT_STATE_LABELS.disconnected,
          });
        }
      }),
    );
  }

  async syncAccounts(
    accounts: readonly WorldAccountRecord[],
    legacyCredentials?:
      | ReadonlyMap<string, WorldTransportCredentials>
      | Readonly<Record<string, WorldTransportCredentials>>,
  ): Promise<void> {
    const activeKeys = new Set<string>();

    for (const acc of accounts) {
      const key = botKey(acc.platform, acc.botId);
      activeKeys.add(key);

      // Hydrate credentials from legacyCredentials if not already in vault
      if (!this.hasCredentials(acc.platform, acc.botId) && legacyCredentials) {
        const legacy =
          legacyCredentials instanceof Map
            ? legacyCredentials.get(key)
            : (legacyCredentials as Record<string, WorldTransportCredentials>)[key];
        if (legacy && hasAnySecret(legacy)) {
          this.setCredentials(acc.platform, acc.botId, legacy);
        }
      }

      const endpoints = extractEndpointsFromConfig(acc.config);
      const vaultedCreds = this.credentialVault.get(key);
      const configRepos = normalizeRepoList(acc.config?.repos);
      const creds: WorldTransportCredentials | undefined = vaultedCreds
        ? {
            ...vaultedCreds,
            ...(!vaultedCreds.repos && configRepos ? { repos: configRepos } : {}),
          }
        : undefined;
      const shouldRunLive =
        acc.enabled && endpoints.liveTransport === true && hasAnySecret(creds);

      if (shouldRunLive && creds) {
        const nextFp = fingerprintConfig(creds, endpoints);
        const existingFp = this.transportFingerprints.get(key);
        if (this.transports.has(key) && existingFp === nextFp) {
          continue;
        }
        await this.startTransport(acc.platform, acc.botId, {
          credentials: !vaultedCreds?.repos && configRepos ? creds : undefined,
          endpoints,
        });
      } else {
        if (this.transports.has(key)) {
          await this.stopTransport(acc.platform, acc.botId);
        }
        const mode = !acc.enabled ? "disabled" : "demo";
        const state = !acc.enabled ? "disconnected" : "demo";
        this.recordStatus({
          platform: acc.platform,
          botId: acc.botId,
          mode,
          state,
          stateLabel: TRANSPORT_STATE_LABELS[state],
          reconnectAttempts: 0,
          ...(endpoints.apiBaseUrl ? { apiBaseUrl: endpoints.apiBaseUrl } : {}),
          ...(endpoints.gatewayUrl ? { gatewayUrl: endpoints.gatewayUrl } : {}),
        });
      }
    }

    // Tear down any transports whose account was removed
    for (const key of [...this.transports.keys()]) {
      if (!activeKeys.has(key)) {
        const [platform, ...rest] = key.split(":");
        await this.stopTransport(platform as WorldPlatform, rest.join(":"));
        this.statuses.delete(key);
      }
    }
  }

  async probeAccount(req: WorldAccountTestRequest): Promise<WorldTransportProbeResult> {
    const key = botKey(req.platform, req.botId);
    const stored = this.credentialVault.get(key);
    const mergedCreds: WorldTransportCredentials = {
      ...(stored ?? {}),
      ...(req.credentials ?? {}),
    };
    const temp = createPlatformTransport(req.platform, {
      botId: req.botId,
      credentials: mergedCreds,
      endpoints: {
        ...(req.apiBaseUrl ? { apiBaseUrl: req.apiBaseUrl } : {}),
        ...(req.gatewayUrl ? { gatewayUrl: req.gatewayUrl } : {}),
      },
      callbacks: {
        onInbound: () => {},
      },
    });
    const raw = await temp.probe();
    return {
      ...raw,
      detail: this.redact(raw.detail, mergedCreds),
      ...(raw.fixHint ? { fixHint: this.redact(raw.fixHint, mergedCreds) } : {}),
      ...(raw.identityLabel ? { identityLabel: this.redact(raw.identityLabel, mergedCreds) } : {}),
      ...(raw.permissionWarnings
        ? { permissionWarnings: raw.permissionWarnings.map((w) => this.redact(w, mergedCreds)) }
        : {}),
    };
  }

  getTransport(platform: WorldPlatform, botId: string): WorldPlatformTransport | undefined {
    return this.transports.get(botKey(platform, botId));
  }

  getStatus(platform: WorldPlatform, botId: string): WorldTransportStatusInfo {
    const key = botKey(platform, botId);
    const active = this.transports.get(key);
    if (active) {
      return this.sanitizeStatus(active.getStatus());
    }
    const cached = this.statuses.get(key);
    if (cached) {
      return this.sanitizeStatus(cached);
    }
    return {
      platform,
      botId,
      mode: "demo",
      state: "demo",
      stateLabel: TRANSPORT_STATE_LABELS.demo,
      reconnectAttempts: 0,
    };
  }

  listStatuses(): WorldTransportStatusInfo[] {
    const out = new Map<string, WorldTransportStatusInfo>();
    for (const [k, st] of this.statuses.entries()) {
      out.set(k, this.sanitizeStatus(st));
    }
    for (const [k, tr] of this.transports.entries()) {
      out.set(k, this.sanitizeStatus(tr.getStatus()));
    }
    return [...out.values()];
  }

  async sendMessage(
    platform: WorldPlatform,
    botId: string,
    req: WorldTransportOutboundRequest,
  ): Promise<WorldTransportOutboundResult> {
    const transport = this.transports.get(botKey(platform, botId));
    if (!transport) {
      return {
        ok: false,
        errorCode: "transport_not_connected",
        errorMessage: `机器人 ${platform}:${botId} 当前未启动实时传输连接。`,
      };
    }
    const res = await transport.sendMessage(req);
    return {
      ...res,
      ...(res.errorMessage ? { errorMessage: this.redact(res.errorMessage) } : {}),
    };
  }

  async fetchRemoteHistory(
    platform: WorldPlatform,
    botId: string,
    req: {
      scopeKey: string;
      chatId: string;
      chatKind: WorldChatKind;
      threadId?: string;
      limit: number;
    },
  ): Promise<WorldTransportHistoryResult> {
    const transport = this.transports.get(botKey(platform, botId));
    if (!transport || !transport.fetchHistory) {
      return {
        ok: true,
        supported: false,
        source: "none",
        messages: [],
        notice: "当前机器人未启用实时远端历史拉取能力。",
      };
    }
    const res = await transport.fetchHistory(req);
    return {
      ...res,
      ...(res.notice ? { notice: this.redact(res.notice) } : {}),
    };
  }

  async downloadAttachment(
    platform: WorldPlatform,
    botId: string,
    req: {
      scopeKey: string;
      mediaId?: string;
      url?: string;
      fileName?: string;
      kind: WorldHistoryAttachment["kind"];
      retain: boolean;
    },
  ): Promise<WorldHistoryAttachment | null> {
    const transport = this.transports.get(botKey(platform, botId));
    if (!transport || !transport.downloadAttachment) return null;
    return transport.downloadAttachment(req);
  }

  async sendTyping(
    platform: WorldPlatform,
    botId: string,
    req: {
      scopeKey: string;
      chatId: string;
      chatKind: WorldChatKind;
      threadId?: string;
    },
  ): Promise<void> {
    const transport = this.transports.get(botKey(platform, botId));
    if (!transport?.sendTyping) return;
    try {
      await transport.sendTyping(req);
    } catch {
      // Typing indicator is best-effort and must never interrupt replies.
    }
  }

  async callAction(
    platform: WorldPlatform,
    botId: string,
    req: {
      scopeKey: string;
      chatId: string;
      chatKind: WorldChatKind;
      threadId?: string;
      action: string;
      args?: Record<string, unknown>;
      eventId?: string;
    },
  ): Promise<WorldTransportActionResult> {
    const transport = this.transports.get(botKey(platform, botId));
    if (!transport || !transport.callAction) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_not_connected",
        errorMessage: `机器人 ${platform}:${botId} 未启用实时传输连接，无法执行远端动作 ${req.action}。`,
      };
    }
    const res = await transport.callAction(req);
    return {
      ...res,
      ...(res.errorMessage ? { errorMessage: this.redact(res.errorMessage) } : {}),
    };
  }
}
