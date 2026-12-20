/**
 * World Auth Vault, One-Time Submit Tokens, First-Owner Claim & Staged Diagnostics.
 *
 * Responsibilities:
 * - Credential vault file persistence (`0o600` atomic write, load, legacy merge, secret masking)
 * - `getWorldAuthChallengeKind`, `buildWorldAuthChallenge` (CLI-first three-surface guides)
 * - 5-minute single-use `OneTimeAuthTokenManager` (zero secrets stored)
 * - First-message pending owner claims (`listPendingOwnerClaims`, `claimFirstOwner`)
 * - Staged 5-step diagnostics (`testAccountConnection`, `testAccountConnectionLive`)
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorldState } from "../messaging.js";
import {
  DIAGNOSTIC_STAGE_LABELS,
  diagnoseBotSetupFallback,
  extractKnownSecrets,
  PLATFORM_SETUP_GUIDES,
  redactDiagnosticSecrets,
  sanitizeDiagnosticResult,
} from "../world-capabilities.js";
import type {
  WorldTransportCredentials,
  WorldTransportProbeResult,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldSessionGranularity,
  type WorldAccountTestRequest,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldAuthChallengeKind,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDiagnosticResult,
  type WorldDiagnosticStage,
  type WorldDiagnosticStep,
  type WorldOneTimeAuthSubmit,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldTransportStatusInfo,
  type WorldTrustedControllerRecord,
} from "../world-vocabulary.js";
import {
  isRecord,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  STEP_STATUS_LABELS,
  WorldControllerError,
  type MountedReceiverEntry,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldImModule,
  type WorldSessionRecord,
} from "./runtime-bridge.js";

export const ONETIME_AUTH_TTL_MS = 5 * 60_000;

export const WORLD_AUTH_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

export interface WorldAuthPlatformSummary {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  qrSupported: boolean;
  accountCount: number;
  connectedCount: number;
}

export interface WorldAuthStatusResponse {
  accounts: WorldAuthAccountSummary[];
  pendingOwners: WorldPendingOwnerClaim[];
  platforms: WorldAuthPlatformSummary[];
  [key: string]: unknown;
}

export interface WorldStartAuthFlowResult extends WorldAuthChallenge {
  challenge: WorldAuthChallenge;
  existingAccounts: WorldAuthAccountSummary[];
}

export interface WorldClaimFirstOwnerInput {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface WorldClaimFirstOwnerResult {
  ok: true;
  accountName: string;
  controller: WorldTrustedControllerRecord;
  binding?: WorldBindingRecord;
  sessionId?: string;
  summary: string;
  [key: string]: unknown;
}

// ---- Isolated Credential Vault Persistence Helpers (0o600 atomic write + masking) ----

export function maskSecretValue(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length <= 6) return "***";
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function redactCredentialRecord(
  creds: WorldTransportCredentials | undefined,
): Record<string, unknown> {
  if (!creds) return {};
  return {
    ...(creds.appId ? { appId: creds.appId } : {}),
    ...(creds.appSecret ? { appSecret: maskSecretValue(creds.appSecret) } : {}),
    ...(creds.token ? { token: maskSecretValue(creds.token) } : {}),
    ...(creds.botToken ? { botToken: maskSecretValue(creds.botToken) } : {}),
    ...(creds.installationId ? { installationId: creds.installationId } : {}),
    ...(creds.privateKeyPath ? { privateKeyPath: "[configured]" } : {}),
    ...(creds.privateKeyPem ? { privateKeyPem: "[REDACTED_PEM]" } : {}),
    ...(creds.webhookSecret ? { webhookSecret: maskSecretValue(creds.webhookSecret) } : {}),
    ...(Array.isArray(creds.repos) && creds.repos.length > 0 ? { repos: [...creds.repos] } : {}),
  };
}

// ---- Isolated Webhook Secret Vault (0o600 file + per-WorldState WeakMap, NEVER SQLite) ----

const webhookSecretsByState = new WeakMap<WorldState, Map<string, string>>();

export function resolveWebhookSecretVaultPath(credentialStorePath?: string): string | undefined {
  const trimmed = credentialStorePath?.trim();
  if (!trimmed) return undefined;
  const resolved = path.resolve(trimmed);
  return path.join(path.dirname(resolved), "world-webhook-secrets.json");
}

function getStateWebhookMap(worldState: WorldState): Map<string, string> {
  let map = webhookSecretsByState.get(worldState);
  if (!map) {
    map = new Map<string, string>();
    webhookSecretsByState.set(worldState, map);
  }
  return map;
}

/**
 * Persists a GitHub/platform webhook signing secret into the in-memory vault and
 * (when `credentialStorePath` is configured) atomically into the `0o600` sibling vault file.
 * NEVER writes to SQLite and NEVER logs plaintext.
 */
export function saveWebhookSecret(
  worldState: WorldState,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    webhookSecret: string;
    credentialStorePath?: string;
  },
): void {
  const secret = input.webhookSecret.trim();
  if (!secret) return;
  const botKey = `${input.platform}:${input.botId}`;
  const stateMap = getStateWebhookMap(worldState);
  stateMap.set(botKey, secret);
  if (input.accountName?.trim()) {
    stateMap.set(`account:${input.accountName.trim()}`, secret);
  }

  const vaultPath = resolveWebhookSecretVaultPath(input.credentialStorePath);
  if (vaultPath) {
    const diskMap = loadCredentialVaultFile(vaultPath);
    diskMap.set(botKey, { ...(diskMap.get(botKey) ?? {}), webhookSecret: secret });
    if (input.accountName?.trim()) {
      const accKey = `account:${input.accountName.trim()}`;
      diskMap.set(accKey, { ...(diskMap.get(accKey) ?? {}), webhookSecret: secret });
    }
    saveCredentialVaultFile(vaultPath, diskMap);
  }
}

/**
 * Reads a webhook signing secret from the in-memory vault or `0o600` vault file.
 * Returns `undefined` when unconfigured; NEVER logs or returns masked placeholder.
 */
export function getWebhookSecret(
  worldState: WorldState,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    credentialStorePath?: string;
  },
): string | undefined {
  const botKey = `${input.platform}:${input.botId}`;
  const accKey = input.accountName?.trim() ? `account:${input.accountName.trim()}` : undefined;
  const stateMap = webhookSecretsByState.get(worldState);
  const memSecret = (accKey ? stateMap?.get(accKey) : undefined) ?? stateMap?.get(botKey);
  if (memSecret) return memSecret;

  const vaultPath = resolveWebhookSecretVaultPath(input.credentialStorePath);
  if (vaultPath) {
    const diskMap = loadCredentialVaultFile(vaultPath);
    const diskSecret =
      (accKey ? diskMap.get(accKey)?.webhookSecret : undefined) ??
      diskMap.get(botKey)?.webhookSecret;
    if (typeof diskSecret === "string" && diskSecret.trim() !== "") {
      const trimmed = diskSecret.trim();
      const targetMap = getStateWebhookMap(worldState);
      targetMap.set(botKey, trimmed);
      if (accKey) targetMap.set(accKey, trimmed);
      return trimmed;
    }
  }
  return undefined;
}

export function hasWebhookSecret(
  worldState: WorldState,
  input: {
    platform: WorldPlatform;
    botId: string;
    accountName?: string;
    credentialStorePath?: string;
  },
): boolean {
  return Boolean(getWebhookSecret(worldState, input));
}

export function loadCredentialVaultFile(
  filePath: string,
): Map<string, WorldTransportCredentials> {
  const out = new Map<string, WorldTransportCredentials>();
  if (!filePath || !fs.existsSync(filePath)) return out;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return out;
    const entries = isRecord(parsed.credentials) ? parsed.credentials : parsed;
    for (const [k, v] of Object.entries(entries)) {
      if (isRecord(v)) {
        out.set(k, { ...(v as WorldTransportCredentials) });
      }
    }
  } catch {
    // Corrupted or unreadable vault returns empty map; never throws raw file contents.
  }
  return out;
}

export function saveCredentialVaultFile(
  filePath: string,
  credentials: ReadonlyMap<string, WorldTransportCredentials>,
): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const payload: Record<string, WorldTransportCredentials> = {};
  for (const [k, v] of credentials.entries()) {
    payload[k] = v;
  }
  const serialized = JSON.stringify({ version: 1, credentials: payload }, null, 2);
  const tmpPath = `${resolved}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows chmod is best-effort.
  }
  fs.renameSync(tmpPath, resolved);
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Windows chmod is best-effort.
  }
}

export function mergeLegacyCredentials(
  vault: ReadonlyMap<string, WorldTransportCredentials>,
  legacy?: ReadonlyMap<string, WorldTransportCredentials>,
): Map<string, WorldTransportCredentials> {
  const merged = new Map<string, WorldTransportCredentials>();
  if (legacy) {
    for (const [k, v] of legacy.entries()) {
      merged.set(k, { ...v });
    }
  }
  for (const [k, v] of vault.entries()) {
    const prev = merged.get(k);
    merged.set(k, prev ? { ...prev, ...v } : { ...v });
  }
  return merged;
}

// ---- Auth Challenges ----

export function getWorldAuthChallengeKind(platform: WorldPlatform): WorldAuthChallengeKind {
  if (platform === "qq" || platform === "wechat") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

/**
 * Builds a CLI-first, three-surface-compatible auth challenge for `platform` (ZERO secrets).
 * Guides Desktop WebUI, pure IM fallback, and local CLI without ever placing raw tokens in prompts.
 */
export function buildWorldAuthChallenge(
  platform: WorldPlatform,
  opts?: { serverUrl?: string },
): WorldAuthChallenge {
  const serverBase = (opts?.serverUrl?.trim() || "http://127.0.0.1:4096").replace(/\/+$/, "");
  const webUrl = `${serverBase}/session-tools/messaging`;
  const guide = PLATFORM_SETUP_GUIDES[platform];
  const platformLabel = PLATFORM_LABELS[platform];
  const fields = (guide?.fields ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    required: f.required,
    ...(f.secret !== undefined ? { secret: f.secret } : {}),
    ...(f.hint ? { hint: f.hint } : {}),
  }));

  if (platform === "qq") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入 QQ 机器人（支持扫码或开放平台凭证）",
      summary: "桌面端/WebUI 支持扫码登录，也支持通过本机 CLI 提交 QQ 开放平台 App ID 与 App Secret。",
      steps: [
        `方式 A（扫码）：在桌面端或浏览器打开 ${webUrl}，启动 QQ 扫码绑定（接口 /api/sessions/:sessionId/messaging/qq/scan）。`,
        "方式 B（正式开放平台 Bot）：在终端执行下方 CLI 命令安全提交 App ID 与 App Secret。",
        "接入上线后，向机器人发一句「你好」，随后即可通过首消息一键认主，无需手抄 OpenID。",
      ],
      cliCommand: "penguin world --server auth set qq --bot-id <appId> --app-secret <secret>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/sessions/:sessionId/messaging/qq/scan",
      fields,
      securityNotice:
        "安全提示：严禁将 App Secret、Bot Token 或私钥直接粘贴进第三方聊天记录或大模型对话中；请始终通过本机终端 CLI 或本机 WebUI 保险库提交。",
    };
  }

  if (platform === "wechat") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入微信机器人（支持扫码登录或本机凭证）",
      summary: "支持通过本机扫码流程连接微信，或通过本机 CLI 提交 Bot Token，凭证仅存本机 0o600 保险库。",
      steps: [
        `方式 A（扫码）：在桌面端或浏览器打开 ${webUrl}，发起微信扫码登录（接口 /api/sessions/:sessionId/messaging/wechat/scan）。`,
        "方式 B（CLI 提交）：在终端运行下方命令写入本机凭证保险库并自动探活。",
        "连上后在手机端发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
      ],
      cliCommand: "penguin world --server auth set wechat --bot-id <botId> --token <token>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/sessions/:sessionId/messaging/wechat/scan",
      fields,
      securityNotice:
        "安全提示：严禁将微信 Token 或扫码凭证发到第三方群聊或大模型上下文中；请在终端或本机 WebUI 完成授权。",
    };
  }

  if (platform === "github") {
    return {
      platform,
      platformLabel,
      kind: "app_key",
      title: "接入 GitHub App（本地 .pem 私钥 RS256 签发）",
      summary: "只需提供 GitHub App ID、Installation ID、本机 .pem 私钥路径与目标仓库，私钥绝不离开本机。",
      steps: [
        "在 GitHub Settings → Developer settings → GitHub Apps 创建或选择应用，记录 App ID、Installation ID 并下载 .pem 私钥文件到本地。",
        "在终端执行下方 CLI 命令（传入本地 --private-key-path），系统会自动验签并探活目标仓库权限。",
        "上线后可配置 per_account 作为轻量 Router，配合精确 PR Scope 绑定实现 Worker 直通。",
      ],
      cliCommand:
        "penguin world --server auth set github --app-id <appId> --installation-id <installationId> --private-key-path <pemPath> --repos owner/repo",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 .pem 私钥明文粘贴进任何聊天窗口或大模型 Prompt 中；请仅传递本机文件路径 --private-key-path 或在本机 WebUI 提交。",
    };
  }

  if (platform === "telegram") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Telegram 机器人（BotFather Token）",
      summary: "2 步完成接入：获取 BotFather Token 后通过本机 CLI 或本机 WebUI 安全提交，自动识别 Bot ID 与身份。",
      steps: [
        "在 Telegram 中找到 @BotFather，发送 /newbot 创建机器人并复制 Bot Token（如需群内全量旁听，再执行 /setprivacy → Disable）。",
        `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 提交 Token。`,
        "上线后给机器人私聊发一句「你好」，即可通过首消息自动认主并绑定私聊。",
      ],
      cliCommand: "penguin world --server auth set telegram",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Telegram Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 安全表单提交。",
    };
  }

  if (platform === "discord") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Discord 机器人（Bot Token）",
      summary: "开启 Message Content Intent 后通过本机 CLI 或 WebUI 提交 Bot Token，自动解析 Bot ID 并检测权限。",
      steps: [
        "在 Discord Developer Portal 创建应用，打开 Bot → Privileged Gateway Intents → 启用 Message Content Intent，复制 Bot Token。",
        `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 安全保存 Token。`,
        "邀请机器人进服务器并在频道或私聊发一句「你好」，随后可一键认主。",
      ],
      cliCommand: "penguin world --server auth set discord",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Discord Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 提交。",
    };
  }

  // feishu
  return {
    platform: "feishu",
    platformLabel,
    kind: "credential_input",
    title: "接入飞书应用机器人（App ID + App Secret）",
    summary: "开启飞书长连接订阅后，通过本机 CLI 或本机 WebUI 提交 App ID 与 App Secret，自动换令牌探活。",
    steps: [
      "在飞书开放平台创建企业自建应用，开启「机器人」能力与「长连接接收事件（im.message.receive_v1）」，发布版本并复制 App ID 与 App Secret。",
      `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 安全提交凭证。`,
      "上线后给飞书机器人私聊发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
    ],
    cliCommand: "penguin world --server auth set feishu",
    webUrl,
    qrSupported: false,
    fields,
    securityNotice:
      "安全提示：严禁将飞书 App Secret 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 保险库提交。",
  };
}

// ---- 5-Minute Single-Use One-Time Auth Token Manager ----

export interface OneTimeAuthTokenEntry {
  platform: WorldPlatform;
  createdAtMs: number;
  expiresAtMs: number;
}

export class OneTimeAuthTokenManager {
  private readonly tokens = new Map<string, OneTimeAuthTokenEntry>();

  constructor(private readonly now: () => number) {}

  purgeExpired(): void {
    const nowMs = this.now();
    for (const [code, entry] of this.tokens.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.tokens.delete(code);
      }
    }
  }

  create(
    platform: WorldPlatform,
    opts?: { serverUrl?: string; observedServerOrigin?: string },
  ): WorldOneTimeAuthSubmit {
    if (!isWorldPlatform(platform)) {
      throw new WorldControllerError(
        400,
        "invalid_platform",
        "platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
      );
    }
    this.purgeExpired();
    const code = randomBytes(24).toString("base64url");
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + ONETIME_AUTH_TTL_MS;
    this.tokens.set(code, { platform, createdAtMs, expiresAtMs });
    const base = (
      opts?.serverUrl?.trim() ||
      opts?.observedServerOrigin ||
      "http://127.0.0.1:4096"
    ).replace(/\/+$/, "");
    return {
      code,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      url: `${base}/api/world/auth/onetime/${code}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      securityNotice:
        "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
    };
  }

  peek(code: string): OneTimeAuthTokenEntry | null {
    this.purgeExpired();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.tokens.get(trimmed);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.tokens.delete(trimmed);
      return null;
    }
    return entry;
  }

  consume(code: string): OneTimeAuthTokenEntry | null {
    this.purgeExpired();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.tokens.get(trimmed);
    if (!entry) return null;
    this.tokens.delete(trimmed);
    if (this.now() >= entry.expiresAtMs) {
      return null;
    }
    return entry;
  }
}

// ---- Auth Status, First-Owner Claim & Staged Diagnostics ----

export interface AuthVaultHost {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  botDiagnostics: Map<string, WorldDiagnosticResult>;
  getWorldMod: () => WorldImModule | null;
  isOnline: () => boolean;
  now: () => number;
  getObservedServerOrigin: () => string | undefined;
  hasBotCredentials: (platform: WorldPlatform, botId: string) => boolean;
  getTransportStatus: (platform: WorldPlatform, botId: string) => WorldTransportStatusInfo;
  listBotControllers: (platform: WorldPlatform, botId: string) => WorldTrustedControllerRecord[];
  grantAccountController: (
    accountName: string,
    input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string },
  ) => { controllers: WorldTrustedControllerRecord[] };
  createOneTimeAuthSubmit: (platform: WorldPlatform, opts?: { serverUrl?: string }) => WorldOneTimeAuthSubmit;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  sync: () => void;
}

export function listPendingOwnerClaimsFromHost(host: AuthVaultHost): WorldPendingOwnerClaim[] {
  const accounts = host.worldState.listAccounts();
  const discoveredByScope = new Map(
    host.worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
  );
  const out: WorldPendingOwnerClaim[] = [];
  const seenKeys = new Set<string>();

  for (const acc of accounts) {
    if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
    if (host.listBotControllers(acc.platform, acc.botId).length > 0) continue;

    const speakers = host.worldState.listRecentSpeakers({
      platform: acc.platform,
      botId: acc.botId,
    });

    for (const sp of speakers) {
      const sid = sp.senderId.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const dedupeKey = `${acc.platform}:${acc.botId}:${sid}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const discovered = discoveredByScope.get(sp.scopeKey);
      const parsed = parseScopeKey(sp.scopeKey, acc.platform, acc.botId);
      const chatKind: WorldChatKind = discovered?.chatKind ?? parsed.chatKind;
      out.push({
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        accountName: acc.name,
        botLabel: acc.botLabel,
        senderId: sid,
        ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
        scopeKey: sp.scopeKey,
        chatKind,
        chatLabel: sp.chatLabel || discovered?.chatLabel || (chatKind === "private" ? "私聊" : "群聊"),
        ...(discovered?.firstMessagePreview
          ? { firstMessagePreview: discovered.firstMessagePreview }
          : {}),
        messageCount: sp.messageCount,
        lastSeenAt: sp.lastSeenAt,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.chatKind !== b.chatKind) {
      return a.chatKind === "private" ? -1 : 1;
    }
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

export function getAuthStatusFromHost(host: AuthVaultHost): WorldAuthStatusResponse {
  const accounts: WorldAuthAccountSummary[] = host.worldState.listAccounts().map((acc) => {
    const ts = host.getTransportStatus(acc.platform, acc.botId);
    const controllers = host.listBotControllers(acc.platform, acc.botId);
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    return {
      name: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      botId: acc.botId,
      botLabel: acc.botLabel,
      enabled: acc.enabled,
      hasCredentials: host.hasBotCredentials(acc.platform, acc.botId),
      connected: ts.state === "connected",
      transportState: ts.state,
      ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
      controllerCount: controllers.length,
      sessionGranularity,
    };
  });

  const pendingOwners = listPendingOwnerClaimsFromHost(host);
  const platforms: WorldAuthPlatformSummary[] = WORLD_AUTH_PLATFORMS.map((platform) => {
    const matching = accounts.filter((a) => a.platform === platform);
    return {
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      kind: getWorldAuthChallengeKind(platform),
      qrSupported: platform === "qq" || platform === "wechat",
      accountCount: matching.length,
      connectedCount: matching.filter((a) => a.connected).length,
    };
  });

  return { accounts, pendingOwners, platforms };
}

export function startAuthFlowFromHost(
  host: AuthVaultHost,
  platform: WorldPlatform,
  opts?: { serverUrl?: string },
): WorldStartAuthFlowResult {
  const observed = host.getObservedServerOrigin();
  const effectiveOpts = opts?.serverUrl?.trim()
    ? opts
    : observed
      ? { ...opts, serverUrl: observed }
      : opts;
  const baseChallenge = buildWorldAuthChallenge(platform, effectiveOpts);
  const oneTime = host.createOneTimeAuthSubmit(platform, effectiveOpts);
  const challenge: WorldAuthChallenge = {
    ...baseChallenge,
    oneTimeUrl: oneTime.url,
  };
  const existingAccounts = getAuthStatusFromHost(host).accounts.filter(
    (a) => a.platform === platform,
  );
  return {
    ...challenge,
    challenge,
    existingAccounts,
  };
}

export async function claimFirstOwnerWithHost(
  host: AuthVaultHost,
  input: WorldClaimFirstOwnerInput,
): Promise<WorldClaimFirstOwnerResult> {
  const senderId = input.senderId.trim();
  if (!senderId) {
    throw new WorldControllerError(400, "invalid_sender_id", "senderId 不能为空。");
  }
  const matchingAccounts = host.worldState
    .listAccounts()
    .filter((a) => a.platform === input.platform && a.botId === input.botId);
  const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
  if (!account) {
    throw new WorldControllerError(
      404,
      "world_account_not_found",
      `未找到 ${PLATFORM_LABELS[input.platform]} 机器人账号（botId=${input.botId}）。`,
    );
  }

  const recentSpeaker = host.worldState
    .listRecentSpeakers({ platform: account.platform, botId: account.botId })
    .find((sp) => sp.senderId === senderId);
  const label = input.label?.trim() || recentSpeaker?.senderLabel;
  const sourceScopeKey = recentSpeaker?.scopeKey;
  const sourceChatLabel = recentSpeaker?.chatLabel;

  const granted = host.grantAccountController(account.name, {
    senderId,
    ...(label ? { label } : {}),
    ...(sourceScopeKey ? { sourceScopeKey } : {}),
    ...(sourceChatLabel ? { sourceChatLabel } : {}),
  });
  const controller =
    granted.controllers.find((c) => c.senderId === senderId) ??
    granted.controllers[granted.controllers.length - 1]!;

  let binding: WorldBindingRecord | undefined;
  let sessionId: string | undefined;

  if (input.bindPrivateChat !== false) {
    const parsedSource = sourceScopeKey
      ? parseScopeKey(sourceScopeKey, account.platform, account.botId)
      : null;
    const privateScopeKey =
      parsedSource && parsedSource.chatKind === "private"
        ? sourceScopeKey!
        : `${account.platform}/${account.botId}/private/${senderId}`;

    const existingPrivate = host.worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === privateScopeKey);

    if (existingPrivate) {
      binding = existingPrivate;
      sessionId = existingPrivate.sessionId;
    } else {
      const chatLabel = label
        ? `${label}（主人私聊）`
        : `${PLATFORM_LABELS[account.platform]} 主人私聊`;
      if (host.createSession) {
        const defaults = await host.resolveDefaultProjectAgent?.(account.agentId);
        const created = await host.createSession({
          projectId: defaults?.projectId ?? "default_project",
          agentId: account.agentId || defaults?.agentId || "default_agent",
          ...(defaults?.provider && defaults?.modelId
            ? { provider: defaults.provider, modelId: defaults.modelId }
            : {}),
          ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
          title: `${PLATFORM_LABELS[account.platform]} · ${chatLabel}`,
        });
        sessionId = created.sessionId;
      } else {
        sessionId = `sess_owner_${sanitizeSlug(`${account.platform}-${account.botId}`)}`;
      }

      const bindingName = sanitizeSlug(
        `owner-${account.platform}-${account.botId.slice(-8)}-${sha256Hex(privateScopeKey).slice(0, 6)}`,
      );
      binding = host.worldState.upsertBinding({
        name: bindingName,
        scopeKey: privateScopeKey,
        sessionId,
        botId: account.botId,
        platform: account.platform,
        chatKind: "private",
        chatLabel,
        on: "all",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: account.retainHistory,
        allowProactiveTool: true,
        enabled: true,
      });
      host.worldState.deleteDiscoveredScope(privateScopeKey);
      host.sync();
    }
  }

  const displayName = label ? `${label} (${senderId})` : senderId;
  const summary = binding
    ? `已将「${displayName}」设为「${account.botLabel}」的可信主人，并自动绑定私聊会话（${sessionId}），现在可直接从手机私聊指挥 Penguin。`
    : `已将「${displayName}」设为「${account.botLabel}」的可信主人。`;

  return {
    ok: true,
    accountName: account.name,
    controller,
    ...(binding ? { binding } : {}),
    ...(sessionId ? { sessionId } : {}),
    summary,
  };
}

export function testAccountConnectionWithHost(
  host: AuthVaultHost,
  req: WorldAccountTestRequest,
): WorldDiagnosticResult {
  const key = `${req.platform}:${req.botId}`;
  const hasCredentials = host.hasBotCredentials(req.platform, req.botId);
  const receiverEntry = host.mounted.get(key);
  const receiverReady = Boolean(host.isOnline() && receiverEntry?.connection === "ready");
  const hasBindings = host.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
  const discoveredCount = host.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === req.platform && d.botId === req.botId).length;
  const knownSecrets = [
    ...extractKnownSecrets(req.credentials),
    ...(req.credentials?.privateKeyPem ? [req.credentials.privateKeyPem] : []),
    ...(req.credentials?.webhookSecret ? [req.credentials.webhookSecret] : []),
  ];

  const worldMod = host.getWorldMod();
  let result: WorldDiagnosticResult | null = null;
  const hasWorldImManifest = Boolean(
    worldMod?.getManifest?.(req.platform) ?? worldMod?.manifests?.[req.platform],
  );
  if (typeof worldMod?.diagnoseBotSetup === "function" && hasWorldImManifest) {
    try {
      const external = worldMod.diagnoseBotSetup({
        platform: req.platform,
        botId: req.botId,
        ...(req.credentials ? { credentials: req.credentials } : {}),
        hasCredentials,
        receiverReady,
        now: host.now,
      });
      if (
        external &&
        typeof external === "object" &&
        Array.isArray(external.steps) &&
        external.steps.length > 0 &&
        typeof external.copyText === "string"
      ) {
        result = sanitizeDiagnosticResult(
          {
            ...external,
            platform: req.platform,
            botId: req.botId,
          },
          knownSecrets,
        );
      }
    } catch {
      // Fall back to deterministic built-in 5-stage diagnostic cleanly.
    }
  }

  if (!result) {
    result = diagnoseBotSetupFallback(req, {
      hasCredentials,
      receiverReady,
      hasBindings,
      discoveredCount,
      now: host.now,
    });
  }

  host.botDiagnostics.set(key, result);
  return result;
}

export async function testAccountConnectionLiveWithHost(
  host: AuthVaultHost,
  req: WorldAccountTestRequest,
): Promise<WorldDiagnosticResult> {
  const key = `${req.platform}:${req.botId}`;
  const savedAccount = host.worldState
    .listAccounts()
    .find((a) => a.platform === req.platform && a.botId === req.botId);
  const savedCfg = savedAccount?.config ?? {};
  const apiBaseUrl =
    req.apiBaseUrl?.trim() ||
    (typeof savedCfg.apiBaseUrl === "string" && savedCfg.apiBaseUrl.trim() !== ""
      ? savedCfg.apiBaseUrl.trim()
      : undefined);
  const gatewayUrl =
    req.gatewayUrl?.trim() ||
    (typeof savedCfg.gatewayUrl === "string" && savedCfg.gatewayUrl.trim() !== ""
      ? savedCfg.gatewayUrl.trim()
      : undefined);

  const shouldLiveProbe =
    req.liveProbe === true ||
    savedCfg.liveTransport === true ||
    Boolean(req.apiBaseUrl?.trim() || req.gatewayUrl?.trim());

  if (!shouldLiveProbe) {
    const localRes: WorldDiagnosticResult = {
      ...testAccountConnectionWithHost(host, req),
      probeMode: "local",
    };
    host.botDiagnostics.set(key, localRes);
    return localRes;
  }

  const probe: WorldTransportProbeResult = await host.transportSupervisor.probeAccount({
    ...req,
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
  });

  const knownSecrets = [
    ...extractKnownSecrets(req.credentials),
    ...(req.credentials?.privateKeyPem ? [req.credentials.privateKeyPem] : []),
    ...(req.credentials?.webhookSecret ? [req.credentials.webhookSecret] : []),
  ];
  const nowMs = host.now();
  const checkedAt = new Date(nowMs).toISOString();
  const referenceId = `diag_${nowMs.toString(36)}_${randomUUID().slice(0, 6)}`;
  const hasBindings = host.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
  const discoveredCount = host.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === req.platform && d.botId === req.botId).length;
  const liveStatus = host.transportSupervisor.getStatus(req.platform, req.botId);

  const permWarnings = probe.permissionWarnings ?? [];
  let credStep: WorldDiagnosticStep;
  let permStep: WorldDiagnosticStep;
  let connStep: WorldDiagnosticStep;
  let recvStep: WorldDiagnosticStep;
  let sendStep: WorldDiagnosticStep;

  if (!probe.ok) {
    if (probe.stage === "credential.verify") {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: probe.detail,
        ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
      };
      permStep = {
        stage: "permission.check",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
        status: "skipped",
        detail: "远端密钥校验未通过，已跳过权限检查。",
      };
      connStep = {
        stage: "connection.start",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
        status: "skipped",
        detail: "等待远端密钥校验通过后再连接平台服务。",
      };
      recvStep = {
        stage: "message.receive",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
        status: "skipped",
        detail: "等待前序步骤通过后再检查消息接收。",
      };
      sendStep = {
        stage: "message.send",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
        status: "skipped",
        detail: "等待前序步骤通过后再检查消息发送。",
      };
    } else if (probe.stage === "permission.check") {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: probe.identityLabel
          ? `远端凭证认证通过（${probe.identityLabel}）。`
          : "远端凭证认证通过。",
      };
      permStep = {
        stage: "permission.check",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
        status: "failed",
        detail: probe.detail,
        ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
      };
      connStep = {
        stage: "connection.start",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
        status: "skipped",
        detail: "权限检查未通过，暂未启动实时连接。",
      };
      recvStep = {
        stage: "message.receive",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
        status: "skipped",
        detail: "等待权限检查通过后再检查消息接收。",
      };
      sendStep = {
        stage: "message.send",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
        status: "skipped",
        detail: "等待权限检查通过后再检查消息发送。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: probe.identityLabel
          ? `远端凭证认证通过（${probe.identityLabel}）。`
          : "远端凭证认证通过。",
      };
      permStep = {
        stage: "permission.check",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
        status: permWarnings.length > 0 ? "warning" : "passed",
        detail: permWarnings.length > 0 ? permWarnings.join(" ") : "基础平台权限探测通过。",
      };
      connStep = {
        stage: "connection.start",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
        status: "failed",
        detail: probe.detail,
        ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
      };
      recvStep = {
        stage: "message.receive",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
        status: "skipped",
        detail: "等待连接探测通过后再检查消息接收。",
      };
      sendStep = {
        stage: "message.send",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
        status: "skipped",
        detail: "等待连接探测通过后再检查消息发送。",
      };
    }
  } else {
    credStep = {
      stage: "credential.verify",
      stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
      status: "passed",
      detail: probe.identityLabel
        ? `远端协议认证通过，机器人身份：${probe.identityLabel}。`
        : probe.detail,
    };
    permStep =
      permWarnings.length > 0
        ? {
            stage: "permission.check",
            stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
            status: "warning",
            detail: permWarnings.join(" "),
            ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
          }
        : {
            stage: "permission.check",
            stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
            status: "passed",
            detail: "平台权限检查通过。",
          };
    connStep = {
      stage: "connection.start",
      stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
      status: "passed",
      detail:
        liveStatus.mode === "live" && liveStatus.state === "connected"
          ? "实时长连接/轮询通道已在线运行。"
          : probe.detail,
    };
    recvStep = {
      stage: "message.receive",
      stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
      status: "passed",
      detail: hasBindings
        ? "实时入站通道已就绪，已关联的群聊/私聊可正常接收消息。"
        : discoveredCount > 0
          ? `实时入站通道已就绪，已自动发现 ${discoveredCount} 个待关联聊天。`
          : "实时入站探测通过：保存并上线后，去群里发一句话即可自动发现聊天。",
    };
    sendStep = {
      stage: "message.send",
      stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
      status: "passed",
      detail:
        req.platform === "qq" || req.platform === "wechat"
          ? "实时回发接口探测就绪（受平台窗口限制，默认原处安全回复）。"
          : "实时回发接口探测就绪，关联 AI 对话后即可按规则回复或主动发送。",
    };
  }

  const steps: WorldDiagnosticStep[] = [credStep, permStep, connStep, recvStep, sendStep];
  const firstFailed = steps.find((s) => s.status === "failed");
  const firstWarning = steps.find((s) => s.status === "warning");

  let ok: boolean;
  let status: WorldDiagnosticResult["status"];
  let statusLabel: string;
  let stage: WorldDiagnosticStage;
  let stageLabel: string;
  let title: string;
  let summary: string;
  let fixHint: string | undefined;

  if (firstFailed) {
    ok = false;
    status = "error";
    statusLabel = "需要处理";
    stage = firstFailed.stage;
    stageLabel = firstFailed.stageLabel;
    title = `${firstFailed.stageLabel}未通过`;
    summary = firstFailed.detail;
    fixHint = firstFailed.fixHint;
  } else if (firstWarning) {
    ok = true;
    status = "warning";
    statusLabel = "配置待完善";
    stage = firstWarning.stage;
    stageLabel = firstWarning.stageLabel;
    title = `${firstWarning.stageLabel}待确认`;
    summary = firstWarning.detail;
    fixHint = firstWarning.fixHint;
  } else {
    ok = true;
    status = "healthy";
    statusLabel = "连接健康";
    stage = "message.send";
    stageLabel = DIAGNOSTIC_STAGE_LABELS["message.send"];
    title = "5 项实网探测全部通过";
    summary = probe.identityLabel
      ? `已通过远端协议实测（${probe.identityLabel}），密钥、权限与实时收发通道均就绪。`
      : "已通过远端协议实测，密钥、权限与实时收发通道均就绪。";
  }

  const probedIdentityId = probe.identityLabel
    ? /\((\d{6,22})\)\s*$/.exec(probe.identityLabel.trim())?.[1]
    : undefined;
  const effectiveBotId =
    (!req.botId || req.botId === "discord-pending") && probedIdentityId
      ? probedIdentityId
      : req.botId;
  const effectiveKey = `${req.platform}:${effectiveBotId}`;

  const lines = [
    `[Penguin 机器人实时协议诊断]`,
    `诊断编号: ${referenceId}`,
    `探测模式: 实网协议探测 (live)`,
    `平台: ${PLATFORM_SETUP_GUIDES[req.platform]?.displayName ?? PLATFORM_LABELS[req.platform]} (${req.platform})`,
    `机器人编号: ${effectiveBotId}`,
    ...(probe.identityLabel ? [`机器人身份: ${probe.identityLabel}`] : []),
    `结果: ${statusLabel} · ${title}`,
    `检查时间: ${checkedAt}`,
    ...steps.map(
      (s, i) => `${i + 1}. [${STEP_STATUS_LABELS[s.status]}] ${s.stageLabel}：${s.detail}`,
    ),
    ...(fixHint ? [`建议处理: ${fixHint}`] : []),
  ];

  const sanitized = sanitizeDiagnosticResult(
    {
      ok,
      platform: req.platform,
      botId: effectiveBotId,
      status,
      statusLabel,
      stage,
      stageLabel,
      title,
      summary,
      ...(fixHint ? { fixHint } : {}),
      checkedAt,
      referenceId,
      steps,
      copyText: lines.join("\n"),
      probeMode: "live",
      ...(probe.identityLabel
        ? { identityLabel: redactDiagnosticSecrets(probe.identityLabel, knownSecrets) }
        : {}),
    },
    knownSecrets,
  );

  host.botDiagnostics.set(effectiveKey, sanitized);
  if (effectiveKey !== key) {
    host.botDiagnostics.set(key, sanitized);
  }
  return sanitized;
}
