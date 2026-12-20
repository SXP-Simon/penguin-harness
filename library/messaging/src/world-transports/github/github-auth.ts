/**
 * GitHub App Authentication, RS256 JWT Signing, Installation Token Cache & Secret-Free Probe.
 *
 * ZERO imports from `../github-transport.js`.
 */
import { createSign } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectCredentialSecrets,
  isRecord,
  redactSecrets,
  sanitizeErrorText,
  type WorldTransportCredentials,
  type WorldTransportProbeResult,
} from "../types.js";

export const GITHUB_CALL_TIMEOUT_MS = 15_000;
export const GITHUB_TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;
export const GITHUB_DEFAULT_TOKEN_TTL_MS = 55 * 60_000;
export const GITHUB_MAX_SEEN_IDS = 5_000;
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_USER_AGENT = "penguin-world-github";
export const GITHUB_MAX_DIFF_HUNK_CHARS = 600;

export interface CachedGitHubIssueMeta {
  title: string;
  isPullRequest: boolean;
  htmlUrl?: string;
}

export function normalizePem(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("\\n") && !trimmed.includes("\n")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  return trimmed;
}

export function resolveKeyPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function parseRepoSlug(
  raw: string,
): { owner: string; repo: string; fullName: string } | null {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!owner || !repo) return null;
  return { owner, repo, fullName: `${owner}/${repo}` };
}

export function parseIssueNumber(raw: unknown): number | null {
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

export function extractIssueNumberFromUrl(issueUrl: unknown): number | null {
  if (typeof issueUrl !== "string") return null;
  const m = /\/(?:issues|pulls|pull)\/(\d+)(?:[/?#]|$)/.exec(issueUrl);
  return m ? parseIssueNumber(m[1]) : null;
}

export function formatPrReviewCommentBody(input: {
  path?: string;
  line?: number;
  diffHunk?: string;
  body: string;
  prNumber: number;
}): string {
  const location = input.path
    ? input.line !== undefined
      ? `${input.path}:${input.line}`
      : input.path
    : `PR #${input.prNumber}`;
  const parts = [`[PR 代码行评 ${location}]`];
  if (input.diffHunk) {
    parts.push(`\`\`\`diff\n${input.diffHunk}\n\`\`\``);
  }
  if (input.body) {
    parts.push(input.body);
  }
  return parts.join("\n");
}

export function detectGitHubMention(body: string, selfSlug?: string): boolean {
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

export function pruneSet(set: Set<string>, maxSize = GITHUB_MAX_SEEN_IDS): void {
  if (set.size <= maxSize) return;
  const excess = set.size - maxSize;
  let removed = 0;
  for (const item of set) {
    set.delete(item);
    removed++;
    if (removed >= excess) break;
  }
}

export function buildGitHubHeaders(
  bearerToken: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    Authorization: `Bearer ${bearerToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": GITHUB_USER_AGENT,
    ...(extra ?? {}),
  };
}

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

export interface GitHubGraphQLResult<T = Record<string, unknown>> {
  ok: boolean;
  httpStatus: number;
  data?: T;
  errors?: Array<{ type?: string; message: string }>;
  errorCode?: string;
  errorMessage?: string;
}

export class GitHubAuthClient {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPath: string;
  readonly privateKeyPemInline: string;
  readonly directToken: string;
  readonly apiBaseUrl: string;

  private readonly baseSecrets: string[];
  private readonly runtimeSecrets = new Set<string>();
  private loadedPemCache: string | null = null;
  private cachedInstallToken: string | null = null;
  private cachedInstallTokenExpiresAtMs = 0;
  private installTokenInflight: Promise<string> | null = null;
  private selfSlug: string | null = null;

  constructor(input: { credentials: WorldTransportCredentials; apiBaseUrl: string }) {
    const creds = input.credentials;
    this.appId = (creds.appId ?? "").trim();
    this.installationId = (creds.installationId ?? "").trim();
    this.privateKeyPath = (creds.privateKeyPath ?? "").trim();
    this.privateKeyPemInline = normalizePem(creds.privateKeyPem);
    this.directToken = (creds.token ?? creds.botToken ?? "").trim();
    this.apiBaseUrl = input.apiBaseUrl;
    this.baseSecrets = [
      ...collectCredentialSecrets(creds),
      ...(creds.webhookSecret?.trim() ? [creds.webhookSecret.trim()] : []),
    ];
    if (this.privateKeyPemInline) {
      this.runtimeSecrets.add(this.privateKeyPemInline);
    }
  }

  isAppAuthMode(): boolean {
    return Boolean(this.privateKeyPemInline || this.privateKeyPath);
  }

  getSecrets(): string[] {
    if (this.runtimeSecrets.size === 0) return this.baseSecrets;
    return [...this.baseSecrets, ...this.runtimeSecrets];
  }

  redact(text: string): string {
    return redactSecrets(text, this.getSecrets());
  }

  sanitizeError(err: unknown): string {
    return sanitizeErrorText(err, this.getSecrets());
  }

  getSelfSlug(): string | null {
    return this.selfSlug;
  }

  setSelfSlug(slug: string): void {
    if (slug.trim()) this.selfSlug = slug.trim();
  }

  isBotOrSelfUser(user: unknown): boolean {
    if (!isRecord(user)) return false;
    const userType =
      typeof user.type === "string"
        ? user.type
        : typeof user.__typename === "string"
          ? user.__typename
          : "";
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

  async loadPrivateKeyPem(): Promise<string> {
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

  async createAppJwt(): Promise<string> {
    const pem = await this.loadPrivateKeyPem();
    const jwt = signGitHubAppJwt(this.appId, pem);
    this.runtimeSecrets.add(jwt);
    return jwt;
  }

  async fetchAppIdentity(
    jwt: string,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    status: number;
    slug?: string;
    name?: string;
    errorMessage?: string;
  }> {
    const timeoutSignal = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.apiBaseUrl}/app`, {
      method: "GET",
      headers: buildGitHubHeaders(jwt),
      signal: mergedSignal,
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const rawMsg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        errorMessage: this.redact(rawMsg),
      };
    }
    const slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : undefined;
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
    if (slug) this.selfSlug = slug;
    return { ok: true, status: res.status, ...(slug ? { slug } : {}), ...(name ? { name } : {}) };
  }

  async exchangeInstallationToken(
    jwt: string,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    status: number;
    token?: string;
    expiresAtMs?: number;
    errorMessage?: string;
  }> {
    const timeoutSignal = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(
      `${this.apiBaseUrl}/app/installations/${encodeURIComponent(this.installationId)}/access_tokens`,
      {
        method: "POST",
        headers: buildGitHubHeaders(jwt),
        signal: mergedSignal,
      },
    );
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body || typeof body.token !== "string" || body.token.trim() === "") {
      const rawMsg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        errorMessage: this.redact(rawMsg),
      };
    }
    const token = body.token.trim();
    this.runtimeSecrets.add(token);
    const parsedExp =
      typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
    const expiresAtMs =
      Number.isFinite(parsedExp) && parsedExp > Date.now()
        ? parsedExp
        : Date.now() + GITHUB_DEFAULT_TOKEN_TTL_MS;
    this.cachedInstallToken = token;
    this.cachedInstallTokenExpiresAtMs = expiresAtMs;
    return { ok: true, status: res.status, token, expiresAtMs };
  }

  async getAuthToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
    if (!this.isAppAuthMode()) {
      if (!this.directToken) {
        throw new Error("缺少 GitHub 访问凭据（需要 GitHub App 私钥或访问令牌）");
      }
      return this.directToken;
    }

    if (
      !forceRefresh &&
      this.cachedInstallToken &&
      Date.now() < this.cachedInstallTokenExpiresAtMs - GITHUB_TOKEN_REFRESH_MARGIN_MS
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

  async fetchWithAuth(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const token = await this.getAuthToken(false, init.signal);
    const timeoutSignal = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

    let res = await fetch(url, {
      method: init.method ?? "GET",
      headers: buildGitHubHeaders(token, init.headers),
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal,
    });

    // Retry once on 401 when using cached GitHub App installation token
    if (res.status === 401 && this.isAppAuthMode()) {
      this.cachedInstallToken = null;
      this.cachedInstallTokenExpiresAtMs = 0;
      const refreshedToken = await this.getAuthToken(true, init.signal);
      const retryTimeout = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
      const retrySignal = init.signal
        ? AbortSignal.any([init.signal, retryTimeout])
        : retryTimeout;
      res = await fetch(url, {
        method: init.method ?? "GET",
        headers: buildGitHubHeaders(refreshedToken, init.headers),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: retrySignal,
      });
    }

    return res;
  }

  async callGraphQL<T = Record<string, unknown>>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<GitHubGraphQLResult<T>> {
    const res = await this.fetchWithAuth(`${this.apiBaseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const rawMsg =
        typeof raw?.message === "string"
          ? raw.message
          : Array.isArray(raw?.errors) &&
              isRecord(raw.errors[0]) &&
              typeof raw.errors[0].message === "string"
            ? raw.errors[0].message
            : `HTTP ${res.status}`;
      const errorCode =
        res.status === 403 ? "FORBIDDEN" : res.status === 404 ? "NOT_FOUND" : `HTTP_${res.status}`;
      return {
        ok: false,
        httpStatus: res.status,
        errorCode,
        errorMessage: this.redact(rawMsg),
      };
    }

    const rawErrors = Array.isArray(raw?.errors) ? raw.errors : [];
    const parsedErrors = rawErrors
      .filter((e): e is Record<string, unknown> => isRecord(e))
      .map((e) => ({
        ...(typeof e.type === "string" ? { type: e.type } : {}),
        message: this.redact(typeof e.message === "string" ? e.message : "GraphQL error"),
      }));

    if (parsedErrors.length > 0) {
      const first = parsedErrors[0]!;
      return {
        ok: false,
        httpStatus: res.status,
        ...(raw && "data" in raw ? { data: raw.data as T } : {}),
        errors: parsedErrors,
        errorCode: first.type || "GRAPHQL_ERROR",
        errorMessage: first.message,
      };
    }

    return {
      ok: true,
      httpStatus: res.status,
      ...(raw && "data" in raw ? { data: raw.data as T } : {}),
    };
  }
}

/** Secret-free live credential & repo access probe for GitHub App or PAT mode. */
export async function probeGitHubCredentials(
  auth: GitHubAuthClient,
  opts: { botId: string; configuredRepos: readonly string[] },
): Promise<WorldTransportProbeResult> {
  if (!auth.isAppAuthMode() && !auth.directToken) {
    return {
      ok: false,
      stage: "credential.verify",
      detail: "缺少 GitHub App 私钥（privateKeyPath / privateKeyPem）或访问令牌（token）。",
      fixHint: "请填写 GitHub App ID、Installation ID 和 .pem 私钥路径（或直接粘贴 PEM 私钥内容）。",
    };
  }

  if (auth.isAppAuthMode()) {
    if (!auth.appId) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 GitHub App ID，无法签发 RS256 App JWT。",
        fixHint: "请在 GitHub App 设置页顶部复制 App ID 后填入。",
      };
    }
    if (!auth.installationId) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: "缺少 GitHub App Installation ID，无法换取仓库访问令牌。",
        fixHint: "请打开已安装应用的 URL（.../installations/<数字ID>）复制 Installation ID。",
      };
    }

    let jwt: string;
    try {
      jwt = await auth.createAppJwt();
    } catch (err) {
      return {
        ok: false,
        stage: "credential.verify",
        detail: `GitHub App 私钥读取或 RS256 签名失败：${auth.sanitizeError(err)}`,
        fixHint: "请检查 .pem 私钥文件路径是否存在、可读，且为有效的 GitHub App RSA 私钥。",
      };
    }

    try {
      const appInfo = await auth.fetchAppIdentity(jwt);
      if (!appInfo.ok) {
        return {
          ok: false,
          stage: "credential.verify",
          detail: `GitHub App 身份校验失败（GET /app -> HTTP ${appInfo.status}）：${appInfo.errorMessage ?? "认证被拒绝"}`,
          fixHint: "请核对 App ID 与 .pem 私钥是否属于同一个 GitHub App，并检查本机系统时间是否准确。",
          httpStatus: appInfo.status,
        };
      }

      const tokenRes = await auth.exchangeInstallationToken(jwt);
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
      for (const repoFull of opts.configuredRepos) {
        const parsed = parseRepoSlug(repoFull);
        if (!parsed) continue;
        const repoRes = await fetch(
          `${auth.apiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
          {
            method: "GET",
            headers: buildGitHubHeaders(tokenRes.token),
            signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
          },
        );
        if (!repoRes.ok) {
          const errBody = (await repoRes.json().catch(() => null)) as Record<string, unknown> | null;
          const msg = typeof errBody?.message === "string" ? errBody.message : `HTTP ${repoRes.status}`;
          return {
            ok: false,
            stage: "permission.check",
            detail: `仓库 ${parsed.fullName} 访问失败（HTTP ${repoRes.status}）：${auth.redact(msg)}`,
            fixHint: "请确认仓库名 owner/repo 拼写正确，并在 GitHub App Installation 设置中勾选该仓库的访问权限。",
            httpStatus: repoRes.status,
          };
        }
        verifiedRepos.push(parsed.fullName);
      }

      const slug = appInfo.slug || auth.getSelfSlug() || opts.botId;
      const identityLabel = `${slug}[bot] (${auth.appId})`;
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
        detail: `无法连接到 GitHub API：${auth.sanitizeError(err)}`,
        fixHint: "请检查本机网络与 GitHub API 地址是否可达。",
      };
    }
  }

  // Optional PAT fallback probe
  try {
    const userRes = await fetch(`${auth.apiBaseUrl}/user`, {
      method: "GET",
      headers: buildGitHubHeaders(auth.directToken),
      signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
    });
    const userBody = (await userRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (!userRes.ok || !userBody) {
      const msg = typeof userBody?.message === "string" ? userBody.message : `HTTP ${userRes.status}`;
      return {
        ok: false,
        stage: "credential.verify",
        detail: `GitHub 令牌校验失败（HTTP ${userRes.status}）：${auth.redact(msg)}`,
        fixHint: "请检查 GitHub Token 是否有效或已过期。",
        httpStatus: userRes.status,
      };
    }
    const login =
      typeof userBody.login === "string" && userBody.login.trim()
        ? userBody.login.trim()
        : opts.botId;
    auth.setSelfSlug(login);

    for (const repoFull of opts.configuredRepos) {
      const parsed = parseRepoSlug(repoFull);
      if (!parsed) continue;
      const repoRes = await fetch(
        `${auth.apiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
        {
          method: "GET",
          headers: buildGitHubHeaders(auth.directToken),
          signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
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
      detail: `无法连接到 GitHub API：${auth.sanitizeError(err)}`,
      fixHint: "请检查本机网络与 GitHub API 地址是否可达。",
    };
  }
}
