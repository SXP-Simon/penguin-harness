/**
 * GitHub App Live Transport (`GitHubWorldTransport`):
 * - Zero extra npm dependencies — pure Node `node:crypto` RS256 JWT signing (`signGitHubAppJwt`)
 * - First-class GitHub App authentication (`appId` + `installationId` + `privateKeyPath`/`privateKeyPem`)
 *   with automatic Installation Access Token caching & proactive refresh 2 minutes before `expires_at`,
 *   plus optional direct PAT (`credentials.token`) fallback
 * - ETag (`If-None-Match` -> `304 Not Modified`) incremental polling across configured `repos`
 *   (or auto-discovered via `GET /installation/repositories`)
 * - Startup baseline seed scan so historical comments are NEVER replayed
 * - Strict bot / self-echo filtering (`user.type === "Bot"`, `${selfSlug}[bot]`, `seenCommentIds`)
 * - Outbound Issue/PR comments (`sendMessage`), remote chronological history (`fetchHistory`),
 *   and GitHub actions (`github.issue.info`, `github.label.add`, `reaction.add`)
 * - Zero secret/PEM/token leakage across status, probe, logs, and errors
 */
import { createSign } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  WorldChatKind,
  WorldHistoryMessage,
  WorldTransportStatusInfo,
} from "../world-vocabulary.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  collectCredentialSecrets,
  computeReconnectDelayMs,
  isAbortError,
  isRecord,
  normalizeBaseUrl,
  redactSecrets,
  sanitizeErrorText,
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
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;
const DEFAULT_TOKEN_TTL_MS = 55 * 60_000;
const MAX_SEEN_IDS = 5_000;
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "penguin-world-github";

const VALID_GITHUB_REACTIONS = new Set([
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
]);

const EMOJI_TO_GITHUB_REACTION: Readonly<Record<string, string>> = {
  "👍": "+1",
  "👍🏻": "+1",
  "👍🏼": "+1",
  "👍🏽": "+1",
  "👍🏾": "+1",
  "👍🏿": "+1",
  "thumbs_up": "+1",
  "thumbsup": "+1",
  "✅": "+1",
  "👎": "-1",
  "thumbs_down": "-1",
  "thumbsdown": "-1",
  "😄": "laugh",
  "😀": "laugh",
  "😆": "laugh",
  "😂": "laugh",
  "😕": "confused",
  "❤️": "heart",
  "❤": "heart",
  "♥": "heart",
  "🎉": "hooray",
  "🎊": "hooray",
  "tada": "hooray",
  "🚀": "rocket",
  "🔥": "rocket",
  "👀": "eyes",
};

/**
 * Signs a GitHub App RS256 JWT using pure Node `node:crypto` (`RSA-SHA256`).
 * Payload uses `iat = nowSec - 60`, `exp = nowSec + 540`, `iss = appId`.
 */
export function signGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec?: number,
): string {
  const issuer = appId.trim();
  if (!issuer) {
    throw new Error("GitHub App ID is required to sign JWT");
  }
  const pem = normalizePem(privateKeyPem);
  if (!pem) {
    throw new Error("GitHub App private key PEM is required to sign JWT");
  }

  const now = nowSec !== undefined ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iat: now - 60,
      exp: now + 540,
      iss: issuer,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signatureB64 = signer.sign(pem).toString("base64url");
  return `${signingInput}.${signatureB64}`;
}

/** Normalizes emoji or GitHub reaction keyword into a valid GitHub Reactions API `content` value. */
export function normalizeGitHubReaction(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "+1";
  const mappedExact = EMOJI_TO_GITHUB_REACTION[trimmed];
  if (mappedExact) return mappedExact;
  const lower = trimmed.toLowerCase();
  const mappedLower = EMOJI_TO_GITHUB_REACTION[lower];
  if (mappedLower) return mappedLower;
  if (VALID_GITHUB_REACTIONS.has(lower)) return lower;
  return "+1";
}

function normalizePem(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("\\n") && !trimmed.includes("\n")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  return trimmed;
}

function resolveKeyPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function parseRepoSlug(raw: string): { owner: string; repo: string; fullName: string } | null {
  const cleaned = raw.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!owner || !repo) return null;
  return { owner, repo, fullName: `${owner}/${repo}` };
}

function parseIssueNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/^#/, "");
    if (/^\d+$/.test(cleaned)) {
      const n = Number(cleaned);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

/** Parses `{ owner, repo, issueNumber }` from `args`, `chatId`/`threadId`, or `scopeKey`. */
export function parseGitHubTarget(input: {
  scopeKey?: string;
  chatId?: string;
  threadId?: string;
  args?: Record<string, unknown>;
}): { owner: string; repo: string; issueNumber: number } | null {
  let owner = typeof input.args?.owner === "string" ? input.args.owner.trim() : "";
  let repo = typeof input.args?.repo === "string" ? input.args.repo.trim() : "";
  let issueNumber =
    parseIssueNumber(input.args?.issueNumber) ??
    parseIssueNumber(input.args?.number) ??
    parseIssueNumber(input.threadId);

  if ((!owner || !repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

  if (input.chatId) {
    const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(input.chatId.trim());
    if (hashMatch) {
      const parsed = parseRepoSlug(hashMatch[1]!);
      if (parsed && (!owner || !repo)) {
        owner = parsed.owner;
        repo = parsed.repo;
      }
      if (!issueNumber) issueNumber = parseIssueNumber(hashMatch[2]);
    } else if (!owner || !repo) {
      const parsed = parseRepoSlug(input.chatId);
      if (parsed) {
        owner = parsed.owner;
        repo = parsed.repo;
      }
    }
  }

  if (input.scopeKey) {
    const scopeMatch = /\/repo\/([^/]+)\/([^/]+)\/(?:issue|pr)\/(\d+)(?:\/|$)/.exec(input.scopeKey);
    if (scopeMatch) {
      if (!owner) owner = scopeMatch[1]!;
      if (!repo) repo = scopeMatch[2]!;
      if (!issueNumber) issueNumber = parseIssueNumber(scopeMatch[3]);
    }
  }

  if (!owner || !repo || !issueNumber) return null;
  return { owner, repo, issueNumber };
}

function extractIssueNumberFromUrl(issueUrl: unknown): number | null {
  if (typeof issueUrl !== "string") return null;
  const m = /\/(?:issues|pulls)\/(\d+)(?:[/?#]|$)/.exec(issueUrl);
  return m ? parseIssueNumber(m[1]) : null;
}

function detectGitHubMention(body: string, selfSlug?: string): boolean {
  if (!body) return false;
  const lower = body.toLowerCase();
  if (selfSlug) {
    const slugLower = selfSlug.toLowerCase();
    if (lower.includes(`@${slugLower}`)) return true;
  }
  if (/@penguin(?:\b|[-_])/i.test(body)) return true;
  if (/(?:^|\s)\/new(?:\s|$)/i.test(body)) return true;
  return false;
}

function pruneSet(set: Set<string>, maxSize = MAX_SEEN_IDS): void {
  if (set.size <= maxSize) return;
  const excess = set.size - maxSize;
  let removed = 0;
  for (const item of set) {
    set.delete(item);
    removed++;
    if (removed >= excess) break;
  }
}

interface CachedIssueMeta {
  title: string;
  isPullRequest: boolean;
  htmlUrl?: string;
}

export class GitHubWorldTransport implements WorldPlatformTransport {
  readonly platform = "github" as const;
  readonly botId: string;

  private readonly appId: string;
  private readonly installationId: string;
  private readonly privateKeyPath: string;
  private readonly privateKeyPemInline: string;
  private readonly directToken: string;
  private readonly configuredRepos: string[];
  private readonly apiBaseUrl: string;
  private readonly baseSecrets: string[];
  private readonly runtimeSecrets = new Set<string>();
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private loadedPemCache: string | null = null;
  private cachedInstallToken: string | null = null;
  private cachedInstallTokenExpiresAtMs = 0;
  private installTokenInflight: Promise<string> | null = null;
  private selfSlug: string | null = null;

  private watchedRepos: string[] = [];
  private readonly seenCommentIds = new Set<string>();
  private readonly seenIssueIds = new Set<string>();
  private readonly commentEtagByRepo = new Map<string, string>();
  private readonly issueEtagByRepo = new Map<string, string>();
  private readonly lastPollSinceByRepo = new Map<string, string>();
  private readonly issueMetaCache = new Map<string, CachedIssueMeta>();

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    const creds = opts.credentials;
    this.appId = (creds.appId ?? "").trim();
    this.installationId = (creds.installationId ?? "").trim();
    this.privateKeyPath = (creds.privateKeyPath ?? "").trim();
    this.privateKeyPemInline = normalizePem(creds.privateKeyPem);
    this.directToken = (creds.token ?? creds.botToken ?? "").trim();
    this.configuredRepos = Array.isArray(creds.repos)
      ? [
          ...new Set(
            creds.repos
              .map((r) => parseRepoSlug(String(r))?.fullName ?? "")
              .filter(Boolean),
          ),
        ]
      : [];
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.github);
    this.baseSecrets = collectCredentialSecrets(creds);
    if (this.privateKeyPemInline) {
      this.runtimeSecrets.add(this.privateKeyPemInline);
    }
    this.pollIntervalMs = Math.max(20, opts.endpoints?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.reconnectBaseMs = opts.endpoints?.reconnectBaseMs ?? 500;
    this.reconnectMaxMs = opts.endpoints?.reconnectMaxMs ?? 30_000;

    this.status = {
      platform: "github",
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

  private getSecrets(): string[] {
    if (this.runtimeSecrets.size === 0) return this.baseSecrets;
    return [...this.baseSecrets, ...this.runtimeSecrets];
  }

  private isAppAuthMode(): boolean {
    return Boolean(this.privateKeyPemInline || this.privateKeyPath);
  }

  private setStatus(patch: Partial<WorldTransportStatusInfo>): void {
    const secrets = this.getSecrets();
    const nextState = patch.state ?? this.status.state;
    const nextError =
      patch.lastError !== undefined
        ? redactSecrets(patch.lastError, secrets)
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

  private githubHeaders(bearerToken: string, extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${bearerToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": GITHUB_USER_AGENT,
      ...(extra ?? {}),
    };
  }

  private async loadPrivateKeyPem(): Promise<string> {
    if (this.loadedPemCache) return this.loadedPemCache;
    if (this.privateKeyPemInline) {
      this.loadedPemCache = this.privateKeyPemInline;
      this.runtimeSecrets.add(this.privateKeyPemInline);
      return this.loadedPemCache;
    }
    if (this.privateKeyPath) {
      const resolved = resolveKeyPath(this.privateKeyPath);
      const raw = await fsp.readFile(resolved, "utf8");
      const pem = normalizePem(raw);
      if (!pem) {
        throw new Error("GitHub App 私钥文件为空");
      }
      this.loadedPemCache = pem;
      this.runtimeSecrets.add(pem);
      return pem;
    }
    throw new Error("缺少 GitHub App PEM 私钥");
  }

  private async createAppJwt(): Promise<string> {
    const pem = await this.loadPrivateKeyPem();
    const jwt = signGitHubAppJwt(this.appId, pem);
    this.runtimeSecrets.add(jwt);
    return jwt;
  }

  private async exchangeInstallationToken(jwt: string, signal?: AbortSignal): Promise<{
    ok: boolean;
    status: number;
    token?: string;
    expiresAtMs?: number;
    errorMessage?: string;
  }> {
    const timeoutSignal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(
      `${this.apiBaseUrl}/app/installations/${encodeURIComponent(this.installationId)}/access_tokens`,
      {
        method: "POST",
        headers: this.githubHeaders(jwt),
        signal: mergedSignal,
      },
    );
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body || typeof body.token !== "string" || body.token.trim() === "") {
      const rawMsg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        errorMessage: redactSecrets(rawMsg, this.getSecrets()),
      };
    }
    const token = body.token.trim();
    this.runtimeSecrets.add(token);
    const parsedExp =
      typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
    const expiresAtMs =
      Number.isFinite(parsedExp) && parsedExp > Date.now()
        ? parsedExp
        : Date.now() + DEFAULT_TOKEN_TTL_MS;
    this.cachedInstallToken = token;
    this.cachedInstallTokenExpiresAtMs = expiresAtMs;
    return { ok: true, status: res.status, token, expiresAtMs };
  }

  private async getAuthToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
    if (!this.isAppAuthMode()) {
      if (!this.directToken) {
        throw new Error("缺少 GitHub 访问凭据（需要 GitHub App 私钥或访问令牌）");
      }
      return this.directToken;
    }

    if (
      !forceRefresh &&
      this.cachedInstallToken &&
      Date.now() < this.cachedInstallTokenExpiresAtMs - TOKEN_REFRESH_MARGIN_MS
    ) {
      return this.cachedInstallToken;
    }

    if (!forceRefresh && this.installTokenInflight) {
      return this.installTokenInflight;
    }

    const task = (async () => {
      const jwt = await this.createAppJwt();
      const exchanged = await this.exchangeInstallationToken(jwt, signal);
      if (!exchanged.ok || !exchanged.token) {
        throw new Error(
          `获取 GitHub Installation Access Token 失败 (HTTP ${exchanged.status}): ${exchanged.errorMessage ?? "unknown"}`,
        );
      }
      return exchanged.token;
    })();

    this.installTokenInflight = task;
    try {
      return await task;
    } finally {
      if (this.installTokenInflight === task) {
        this.installTokenInflight = null;
      }
    }
  }

  private async fetchWithAuth(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const token = await this.getAuthToken(false, init.signal);
    const timeoutSignal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

    let res = await fetch(url, {
      method: init.method ?? "GET",
      headers: this.githubHeaders(token, init.headers),
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal,
    });

    // Retry once on 401 when using cached GitHub App installation token
    if (res.status === 401 && this.isAppAuthMode()) {
      this.cachedInstallToken = null;
      this.cachedInstallTokenExpiresAtMs = 0;
      const refreshedToken = await this.getAuthToken(true, init.signal);
      const retryTimeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      const retrySignal = init.signal ? AbortSignal.any([init.signal, retryTimeout]) : retryTimeout;
      res = await fetch(url, {
        method: init.method ?? "GET",
        headers: this.githubHeaders(refreshedToken, init.headers),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: retrySignal,
      });
    }

    return res;
  }

  private isBotOrSelfUser(user: unknown): boolean {
    if (!isRecord(user)) return false;
    const userType = typeof user.type === "string" ? user.type : "";
    if (userType === "Bot") return true;
    const login = typeof user.login === "string" ? user.login.trim().toLowerCase() : "";
    if (!login) return false;
    if (this.selfSlug) {
      const slugLower = this.selfSlug.toLowerCase();
      if (login === `${slugLower}[bot]` || login === slugLower) return true;
    }
    if (login.endsWith("[bot]")) return true;
    return false;
  }

  private async fetchAppIdentity(jwt: string, signal?: AbortSignal): Promise<{
    ok: boolean;
    status: number;
    slug?: string;
    name?: string;
    errorMessage?: string;
  }> {
    const timeoutSignal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.apiBaseUrl}/app`, {
      method: "GET",
      headers: this.githubHeaders(jwt),
      signal: mergedSignal,
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const rawMsg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        errorMessage: redactSecrets(rawMsg, this.getSecrets()),
      };
    }
    const slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : undefined;
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
    if (slug) this.selfSlug = slug;
    return { ok: true, status: res.status, ...(slug ? { slug } : {}), ...(name ? { name } : {}) };
  }

  async probe(): Promise<WorldTransportProbeResult> {
    if (!this.isAppAuthMode() && !this.directToken) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 GitHub App 私钥（privateKeyPath / privateKeyPem）或访问令牌（token）。",
        fixHint: "请填写 GitHub App ID、Installation ID 和 .pem 私钥路径（或直接粘贴 PEM 私钥内容）。",
      };
    }

    if (this.isAppAuthMode()) {
      if (!this.appId) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: "缺少 GitHub App ID，无法签发 RS256 App JWT。",
          fixHint: "请在 GitHub App 设置页顶部复制 App ID 后填入。",
        };
      }
      if (!this.installationId) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: "缺少 GitHub App Installation ID，无法换取仓库访问令牌。",
          fixHint: "请打开已安装应用的 URL（.../installations/<数字ID>）复制 Installation ID。",
        };
      }

      let jwt: string;
      try {
        jwt = await this.createAppJwt();
      } catch (err) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `GitHub App 私钥读取或 RS256 签名失败：${sanitizeErrorText(err, this.getSecrets())}`,
          fixHint: "请检查 .pem 私钥文件路径是否存在、可读，且为有效的 GitHub App RSA 私钥。",
        };
      }

      try {
        const appInfo = await this.fetchAppIdentity(jwt);
        if (!appInfo.ok) {
          return {
            ok: false,
            stage: "credential.verify",
            detail: `GitHub App 身份校验失败（GET /app -> HTTP ${appInfo.status}）：${appInfo.errorMessage ?? "认证被拒绝"}`,
            fixHint: "请核对 App ID 与 .pem 私钥是否属于同一个 GitHub App，并检查本机系统时间是否准确。",
            httpStatus: appInfo.status,
          };
        }

        const tokenRes = await this.exchangeInstallationToken(jwt);
        if (!tokenRes.ok || !tokenRes.token) {
          return {
            ok: false,
            stage: "credential.verify",
            detail: `GitHub Installation Token 换取失败（HTTP ${tokenRes.status}）：${tokenRes.errorMessage ?? "安装授权失败"}`,
            fixHint: "请确认 Installation ID 正确，且该 GitHub App 已安装到对应账号或组织。",
            httpStatus: tokenRes.status,
          };
        }

        const verifiedRepos: string[] = [];
        for (const repoFull of this.configuredRepos) {
          const parsed = parseRepoSlug(repoFull);
          if (!parsed) continue;
          const repoRes = await fetch(
            `${this.apiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
            {
              method: "GET",
              headers: this.githubHeaders(tokenRes.token),
              signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
            },
          );
          if (!repoRes.ok) {
            const errBody = (await repoRes.json().catch(() => null)) as Record<string, unknown> | null;
            const msg = typeof errBody?.message === "string" ? errBody.message : `HTTP ${repoRes.status}`;
            return {
              ok: false,
              stage: "permission.check",
              detail: `仓库 ${parsed.fullName} 访问失败（HTTP ${repoRes.status}）：${redactSecrets(msg, this.getSecrets())}`,
              fixHint: "请确认仓库名 owner/repo 拼写正确，并在 GitHub App Installation 设置中勾选该仓库的访问权限。",
              httpStatus: repoRes.status,
            };
          }
          verifiedRepos.push(parsed.fullName);
        }

        const slug = appInfo.slug || this.selfSlug || this.botId;
        const identityLabel = `${slug}[bot] (${this.appId})`;
        return {
          ok: true,
          stage: "connection.start",
          identityLabel,
          detail:
            verifiedRepos.length > 0
              ? `GitHub App 认证通过：${identityLabel}，已验证监听仓库 ${verifiedRepos.join(", ")}。`
              : `GitHub App 认证通过：${identityLabel}。`,
          httpStatus: 200,
        };
      } catch (err) {
        return {
          ok: false,
          stage: "connection.start",
          detail: `无法连接到 GitHub API：${sanitizeErrorText(err, this.getSecrets())}`,
          fixHint: "请检查本机网络与 GitHub API 地址是否可达。",
        };
      }
    }

    // Optional PAT fallback probe
    try {
      const userRes = await fetch(`${this.apiBaseUrl}/user`, {
        method: "GET",
        headers: this.githubHeaders(this.directToken),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const userBody = (await userRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!userRes.ok || !userBody) {
        const msg = typeof userBody?.message === "string" ? userBody.message : `HTTP ${userRes.status}`;
        return {
          ok: false,
          stage: "credential.verify",
          detail: `GitHub 令牌校验失败（HTTP ${userRes.status}）：${redactSecrets(msg, this.getSecrets())}`,
          fixHint: "请检查 GitHub Token 是否有效或已过期。",
          httpStatus: userRes.status,
        };
      }
      const login = typeof userBody.login === "string" && userBody.login.trim() ? userBody.login.trim() : this.botId;
      this.selfSlug = login;

      for (const repoFull of this.configuredRepos) {
        const parsed = parseRepoSlug(repoFull);
        if (!parsed) continue;
        const repoRes = await fetch(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
          {
            method: "GET",
            headers: this.githubHeaders(this.directToken),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          },
        );
        if (!repoRes.ok) {
          return {
            ok: false,
            stage: "permission.check",
            detail: `仓库 ${parsed.fullName} 访问失败（HTTP ${repoRes.status}）。`,
            fixHint: "请确认仓库名拼写正确且令牌具有 repo / issues 权限。",
            httpStatus: repoRes.status,
          };
        }
      }

      const identityLabel = `${login} (GitHub PAT)`;
      return {
        ok: true,
        stage: "connection.start",
        identityLabel,
        detail: `GitHub 访问令牌认证通过：${identityLabel}。`,
        httpStatus: 200,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "connection.start",
        detail: `无法连接到 GitHub API：${sanitizeErrorText(err, this.getSecrets())}`,
        fixHint: "请检查本机网络与 GitHub API 地址是否可达。",
      };
    }
  }

  private async discoverWatchedRepos(signal?: AbortSignal): Promise<string[]> {
    if (this.configuredRepos.length > 0) {
      return [...this.configuredRepos];
    }
    try {
      const res = await this.fetchWithAuth(`${this.apiBaseUrl}/installation/repositories?per_page=50`, {
        signal,
      });
      if (!res.ok) return [];
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const list = Array.isArray(body?.repositories) ? body.repositories : [];
      const found: string[] = [];
      for (const item of list) {
        if (!isRecord(item)) continue;
        const fullName = typeof item.full_name === "string" ? parseRepoSlug(item.full_name)?.fullName : null;
        if (fullName && !found.includes(fullName)) found.push(fullName);
      }
      return found;
    } catch {
      return [];
    }
  }

  private async seedBaselineForRepo(repoFullName: string, signal?: AbortSignal): Promise<void> {
    const parsed = parseRepoSlug(repoFullName);
    if (!parsed) return;
    const { owner, repo } = parsed;
    const baseSince = new Date(Date.now() - 2_000).toISOString();
    this.lastPollSinceByRepo.set(repoFullName, baseSince);

    // 1. Seed existing comments so startup NEVER replays historical comments
    try {
      const histRes = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments?sort=updated&direction=desc&per_page=50`,
        { signal },
      );
      if (histRes.ok) {
        const items = (await histRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenCommentIds.add(String(item.id));
          }
          pruneSet(this.seenCommentIds);
        }
      }
    } catch {
      // Best-effort baseline comment scan
    }

    // Prime incremental ETag on the exact polling URL
    try {
      const primeRes = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments?since=${encodeURIComponent(baseSince)}&sort=updated&direction=asc&per_page=30`,
        { signal },
      );
      if (primeRes.ok) {
        const etag = primeRes.headers.get("etag");
        if (etag) this.commentEtagByRepo.set(repoFullName, etag);
        const items = (await primeRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenCommentIds.add(String(item.id));
          }
          pruneSet(this.seenCommentIds);
        }
      }
    } catch {
      // Will retry in poll loop
    }

    // 2. Seed open issues metadata cache & seenIssueIds
    try {
      const issuesRes = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&sort=updated&direction=desc&per_page=30`,
        { signal },
      );
      if (issuesRes.ok) {
        const etag = issuesRes.headers.get("etag");
        if (etag) this.issueEtagByRepo.set(repoFullName, etag);
        const items = (await issuesRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item)) continue;
            if (item.id !== undefined && item.id !== null) {
              this.seenIssueIds.add(String(item.id));
            }
            const num = parseIssueNumber(item.number);
            if (num) {
              this.issueMetaCache.set(`${repoFullName}#${num}`, {
                title: typeof item.title === "string" ? item.title : "",
                isPullRequest: Boolean(item.pull_request),
                ...(typeof item.html_url === "string" ? { htmlUrl: item.html_url } : {}),
              });
            }
          }
          pruneSet(this.seenIssueIds);
        }
      }
    } catch {
      // Best-effort baseline issue scan
    }
  }

  private async getOrFetchIssueMeta(
    owner: string,
    repo: string,
    issueNumber: number,
    signal?: AbortSignal,
  ): Promise<CachedIssueMeta> {
    const cacheKey = `${owner}/${repo}#${issueNumber}`;
    const cached = this.issueMetaCache.get(cacheKey);
    if (cached) return cached;

    try {
      const res = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
        { signal },
      );
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body) {
          const meta: CachedIssueMeta = {
            title: typeof body.title === "string" ? body.title : "",
            isPullRequest: Boolean(body.pull_request),
            ...(typeof body.html_url === "string" ? { htmlUrl: body.html_url } : {}),
          };
          this.issueMetaCache.set(cacheKey, meta);
          return meta;
        }
      }
    } catch {
      // Fall back to empty metadata cleanly
    }

    return { title: "", isPullRequest: false };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollAbort = new AbortController();
    const signal = this.pollAbort.signal;

    this.setStatus({ state: "connecting", lastError: undefined });

    let identityLabel = `GitHub App (${this.appId || this.botId})`;
    try {
      if (this.isAppAuthMode()) {
        const jwt = await this.createAppJwt();
        const appInfo = await this.fetchAppIdentity(jwt, signal);
        if (appInfo.ok && appInfo.slug) {
          identityLabel = `${appInfo.slug}[bot] (${this.appId})`;
        } else if (this.selfSlug) {
          identityLabel = `${this.selfSlug}[bot] (${this.appId})`;
        }
        // Prime installation access token
        await this.getAuthToken(false, signal);
      } else if (this.directToken) {
        identityLabel = `GitHub Bot (${this.botId})`;
      }

      this.watchedRepos = await this.discoverWatchedRepos(signal);
      for (const repoFull of this.watchedRepos) {
        if (this.stopped || signal.aborted) return;
        await this.seedBaselineForRepo(repoFull, signal);
      }

      this.setStatus({
        state: "connected",
        reconnectAttempts: 0,
        lastConnectedAt: new Date().toISOString(),
        identityLabel,
        lastError: undefined,
      });
    } catch (err) {
      if (this.stopped || signal.aborted) return;
      this.setStatus({
        state: "reconnecting",
        reconnectAttempts: 1,
        identityLabel,
        lastError: sanitizeErrorText(err, this.getSecrets()),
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

  private async pollRepoOnce(repoFullName: string, signal: AbortSignal): Promise<void> {
    const parsed = parseRepoSlug(repoFullName);
    if (!parsed) return;
    const { owner, repo } = parsed;
    const sinceIso =
      this.lastPollSinceByRepo.get(repoFullName) ?? new Date(Date.now() - 2_000).toISOString();

    // 1. Incremental Issue/PR comments poll with ETag (`If-None-Match` -> 304 Not Modified)
    const commentHeaders: Record<string, string> = {};
    const prevCommentEtag = this.commentEtagByRepo.get(repoFullName);
    if (prevCommentEtag) {
      commentHeaders["If-None-Match"] = prevCommentEtag;
    }

    const commentsUrl =
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
      `/issues/comments?since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=30`;
    const commentsRes = await this.fetchWithAuth(commentsUrl, {
      headers: commentHeaders,
      signal,
    });

    if (commentsRes.status === 304) {
      // Zero quota cost — nothing modified since last ETag
    } else if (!commentsRes.ok) {
      const body = (await commentsRes.json().catch(() => null)) as Record<string, unknown> | null;
      const msg = typeof body?.message === "string" ? body.message : `HTTP ${commentsRes.status}`;
      throw new Error(`GitHub comments poll failed for ${repoFullName}: ${msg}`);
    } else {
      const nextEtag = commentsRes.headers.get("etag");
      if (nextEtag) this.commentEtagByRepo.set(repoFullName, nextEtag);
      const rawComments = (await commentsRes.json().catch(() => null)) as unknown;
      if (Array.isArray(rawComments)) {
        for (const comment of rawComments) {
          if (this.stopped || signal.aborted) break;
          if (!isRecord(comment) || comment.id === undefined || comment.id === null) continue;
          const commentId = String(comment.id);
          if (this.seenCommentIds.has(commentId)) continue;
          this.seenCommentIds.add(commentId);
          pruneSet(this.seenCommentIds);

          if (this.isBotOrSelfUser(comment.user)) continue;

          const issueNumber = extractIssueNumberFromUrl(comment.issue_url);
          if (!issueNumber) continue;

          const meta = await this.getOrFetchIssueMeta(owner, repo, issueNumber, signal);
          const user = isRecord(comment.user) ? comment.user : {};
          const authorLogin = typeof user.login === "string" ? user.login : "unknown";
          const authorId =
            user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
          const bodyText = typeof comment.body === "string" ? comment.body : "";
          const mentioned = detectGitHubMention(bodyText, this.selfSlug ?? undefined);
          const scopeKey = `github/${this.botId}/repo/${owner}/${repo}/issue/${issueNumber}`;

          await this.opts.callbacks.onInbound({
            platform: "github",
            botId: this.botId,
            scopeKey,
            chatLabel: `${owner}/${repo}`,
            frame: {
              owner,
              repo,
              number: issueNumber,
              isPullRequest: meta.isPullRequest,
              issueTitle: meta.title,
              commentId,
              authorLogin,
              authorId,
              body: bodyText,
              mentioned,
              url: typeof comment.html_url === "string" ? comment.html_url : "",
              createdAt:
                typeof comment.created_at === "string"
                  ? comment.created_at
                  : new Date().toISOString(),
            },
          });
        }
      }
    }

    // 2. Incremental open issues poll with ETag for brand-new issues & metadata refresh
    const issueHeaders: Record<string, string> = {};
    const prevIssueEtag = this.issueEtagByRepo.get(repoFullName);
    if (prevIssueEtag) {
      issueHeaders["If-None-Match"] = prevIssueEtag;
    }
    const issuesUrl =
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
      `/issues?state=open&since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=20`;
    try {
      const issuesRes = await this.fetchWithAuth(issuesUrl, {
        headers: issueHeaders,
        signal,
      });
      if (issuesRes.status === 200) {
        const nextEtag = issuesRes.headers.get("etag");
        if (nextEtag) this.issueEtagByRepo.set(repoFullName, nextEtag);
        const rawIssues = (await issuesRes.json().catch(() => null)) as unknown;
        if (Array.isArray(rawIssues)) {
          for (const issue of rawIssues) {
            if (this.stopped || signal.aborted) break;
            if (!isRecord(issue)) continue;
            const num = parseIssueNumber(issue.number);
            if (!num) continue;
            const title = typeof issue.title === "string" ? issue.title : "";
            const isPullRequest = Boolean(issue.pull_request);
            this.issueMetaCache.set(`${repoFullName}#${num}`, {
              title,
              isPullRequest,
              ...(typeof issue.html_url === "string" ? { htmlUrl: issue.html_url } : {}),
            });

            const issueId = issue.id !== undefined && issue.id !== null ? String(issue.id) : `num_${num}`;
            if (this.seenIssueIds.has(issueId)) continue;
            this.seenIssueIds.add(issueId);
            pruneSet(this.seenIssueIds);

            if (this.isBotOrSelfUser(issue.user)) continue;

            const user = isRecord(issue.user) ? issue.user : {};
            const authorLogin = typeof user.login === "string" ? user.login : "unknown";
            const authorId =
              user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
            const rawBody = typeof issue.body === "string" ? issue.body : "";
            const combinedBody = rawBody || title;
            const mentioned = detectGitHubMention(`${title}\n${rawBody}`, this.selfSlug ?? undefined);
            const scopeKey = `github/${this.botId}/repo/${owner}/${repo}/issue/${num}`;

            await this.opts.callbacks.onInbound({
              platform: "github",
              botId: this.botId,
              scopeKey,
              chatLabel: `${owner}/${repo}`,
              frame: {
                owner,
                repo,
                number: num,
                isPullRequest,
                issueTitle: title,
                commentId: `issue_${issueId}`,
                authorLogin,
                authorId,
                body: combinedBody,
                mentioned,
                url: typeof issue.html_url === "string" ? issue.html_url : "",
                createdAt:
                  typeof issue.created_at === "string"
                    ? issue.created_at
                    : new Date().toISOString(),
              },
            });
          }
        }
      }
    } catch {
      // Non-fatal: issues list endpoint failure should never break comment polling
    }
  }

  private async runPollLoop(): Promise<void> {
    while (!this.stopped) {
      const signal = this.pollAbort?.signal;
      if (!signal || signal.aborted) break;

      await sleepAbortable(this.pollIntervalMs, signal);
      if (this.stopped || signal.aborted) break;

      try {
        if (this.watchedRepos.length === 0) {
          this.watchedRepos = await this.discoverWatchedRepos(signal);
          for (const repoFull of this.watchedRepos) {
            if (this.stopped || signal.aborted) break;
            await this.seedBaselineForRepo(repoFull, signal);
          }
        }

        for (const repoFull of this.watchedRepos) {
          if (this.stopped || signal.aborted) break;
          await this.pollRepoOnce(repoFull, signal);
        }

        if (this.status.state !== "connected" || this.status.reconnectAttempts > 0) {
          this.setStatus({
            state: "connected",
            reconnectAttempts: 0,
            lastConnectedAt: new Date().toISOString(),
            lastError: undefined,
          });
        }
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.status.reconnectAttempts + 1;
        this.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: sanitizeErrorText(err, this.getSecrets()),
        });
        const delayMs = computeReconnectDelayMs(attempts, this.reconnectBaseMs, this.reconnectMaxMs);
        await sleepAbortable(delayMs, signal);
      }
    }
  }

  async sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult> {
    const target = parseGitHubTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      threadId: req.threadId,
    });
    if (!target) {
      return {
        ok: false,
        errorCode: "invalid_github_target",
        errorMessage: "无法解析 GitHub 仓库与 Issue/PR 编号，请提供 owner/repo 与 Issue 编号。",
      };
    }

    const { owner, repo, issueNumber } = target;
    try {
      const res = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: req.text }),
        },
      );
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body || body.id === undefined || body.id === null) {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          errorCode: `github_send_${res.status}`,
          errorMessage: redactSecrets(msg, this.getSecrets()),
        };
      }
      const remoteMessageId = String(body.id);
      // Immediately record our own comment ID so the poller NEVER echoes it back!
      this.seenCommentIds.add(remoteMessageId);
      pruneSet(this.seenCommentIds);
      return {
        ok: true,
        remoteMessageId,
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
        errorMessage: sanitizeErrorText(err, this.getSecrets()),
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
    const target = parseGitHubTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      threadId: req.threadId,
    });
    if (!target) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "invalid_github_target",
        notice: "无法解析 GitHub 仓库与 Issue/PR 编号，无法拉取远端讨论记录。",
      };
    }

    const { owner, repo, issueNumber } = target;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(req.limit || 30)));
    try {
      const [issueRes, commentsRes] = await Promise.all([
        this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
        ),
        this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=${safeLimit}`,
        ),
      ]);

      if (!issueRes.ok && !commentsRes.ok) {
        return {
          ok: false,
          supported: true,
          source: "none",
          messages: [],
          errorCode: `github_history_${commentsRes.status}`,
          notice: `拉取 GitHub Issue #${issueNumber} 讨论历史失败（HTTP ${commentsRes.status}）。`,
        };
      }

      const mapped: WorldHistoryMessage[] = [];
      let seqId = 1;

      if (issueRes.ok) {
        const issue = (await issueRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (issue) {
          const title = typeof issue.title === "string" ? issue.title.trim() : "";
          const rawBody = typeof issue.body === "string" ? issue.body.trim() : "";
          const opBody = title && rawBody ? `${title}\n\n${rawBody}` : rawBody || title;
          const user = isRecord(issue.user) ? issue.user : {};
          const authorLogin = typeof user.login === "string" ? user.login : "unknown";
          const authorId =
            user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
          const tsMs =
            typeof issue.created_at === "string" && Number.isFinite(Date.parse(issue.created_at))
              ? Date.parse(issue.created_at)
              : Date.now();
          if (opBody) {
            mapped.push({
              id: seqId++,
              scopeKey: req.scopeKey,
              eventId: `issue_${issueNumber}`,
              platform: "github",
              senderId: authorId,
              senderLabel: authorLogin,
              direction: this.isBotOrSelfUser(user) ? "outbound" : "inbound",
              body: opBody,
              createdAtMs: tsMs,
            });
          }
        }
      }

      if (commentsRes.ok) {
        const comments = (await commentsRes.json().catch(() => null)) as unknown;
        if (Array.isArray(comments)) {
          for (const item of comments) {
            if (!isRecord(item)) continue;
            const user = isRecord(item.user) ? item.user : {};
            const authorLogin = typeof user.login === "string" ? user.login : "unknown";
            const authorId =
              user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
            const tsMs =
              typeof item.created_at === "string" && Number.isFinite(Date.parse(item.created_at))
                ? Date.parse(item.created_at)
                : Date.now();
            mapped.push({
              id: seqId++,
              scopeKey: req.scopeKey,
              eventId: item.id !== undefined && item.id !== null ? String(item.id) : `gh_hist_${seqId}`,
              platform: "github",
              senderId: authorId,
              senderLabel: authorLogin,
              direction: this.isBotOrSelfUser(user) ? "outbound" : "inbound",
              body: typeof item.body === "string" ? item.body : "",
              createdAtMs: tsMs,
            });
          }
        }
      }

      mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
      const trimmed = mapped.length > safeLimit ? mapped.slice(mapped.length - safeLimit) : mapped;

      return {
        ok: true,
        supported: true,
        source: "remote",
        messages: trimmed,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "transport_error",
        notice: sanitizeErrorText(err, this.getSecrets()),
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
    const target = parseGitHubTarget({
      scopeKey: req.scopeKey,
      chatId: req.chatId,
      threadId: req.threadId,
      args: req.args,
    });
    if (!target) {
      return {
        ok: false,
        action: req.action,
        errorCode: "invalid_github_target",
        errorMessage: "无法解析 GitHub 仓库与 Issue/PR 编号。",
      };
    }
    const { owner, repo, issueNumber } = target;

    try {
      if (req.action === "github.issue.info") {
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_issue_info_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }

        const title = typeof body.title === "string" ? body.title : "";
        const isPullRequest = Boolean(body.pull_request);
        const htmlUrl = typeof body.html_url === "string" ? body.html_url : "";
        this.issueMetaCache.set(`${owner}/${repo}#${issueNumber}`, {
          title,
          isPullRequest,
          ...(htmlUrl ? { htmlUrl } : {}),
        });

        const labels = Array.isArray(body.labels)
          ? body.labels
              .map((l) => (isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : ""))
              .filter(Boolean)
          : [];
        const assignees = Array.isArray(body.assignees)
          ? body.assignees
              .map((a) => (isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : ""))
              .filter(Boolean)
          : [];
        const author = isRecord(body.user) && typeof body.user.login === "string" ? body.user.login : "";
        const commentsCount = typeof body.comments === "number" ? body.comments : 0;

        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            title,
            state: typeof body.state === "string" ? body.state : "open",
            isPullRequest,
            labels,
            assignees,
            author,
            commentsCount,
            htmlUrl,
            scopeKey: `github/${this.botId}/repo/${owner}/${repo}/issue/${issueNumber}`,
          },
        };
      }

      if (req.action === "github.label.add") {
        const requestedLabels = Array.isArray(req.args?.labels)
          ? req.args.labels.map((l) => String(l).trim()).filter(Boolean)
          : [String(req.args?.label ?? "world-triaged").trim()].filter(Boolean);
        const labels = requestedLabels.length > 0 ? requestedLabels : ["world-triaged"];

        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ labels }),
          },
        );
        const body = (await res.json().catch(() => null)) as unknown;
        if (!res.ok) {
          const msg =
            isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_label_add_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const returnedLabels = Array.isArray(body)
          ? body
              .map((l) => (isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : ""))
              .filter(Boolean)
          : labels;
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            labels: returnedLabels,
          },
        };
      }

      if (req.action === "reaction.add") {
        const rawReaction = String(
          req.args?.content ?? req.args?.reaction ?? req.args?.emoji ?? "👍",
        );
        const content = normalizeGitHubReaction(rawReaction);
        const rawCommentId = String(req.args?.commentId ?? req.eventId ?? "").trim();
        const isCommentTarget = rawCommentId !== "" && /^\d+$/.test(rawCommentId);

        const endpoint = isCommentTarget
          ? `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${encodeURIComponent(rawCommentId)}/reactions`
          : `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/reactions`;

        const res = await this.fetchWithAuth(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content }),
        });
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_reaction_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            ...(isCommentTarget ? { commentId: rawCommentId } : {}),
            content,
          },
        };
      }

      return {
        ok: false,
        action: req.action,
        errorCode: "unsupported_action",
        errorMessage: `GitHub 平台暂不支持动作 ${req.action}`,
      };
    } catch (err) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_error",
        errorMessage: sanitizeErrorText(err, this.getSecrets()),
      };
    }
  }
}
