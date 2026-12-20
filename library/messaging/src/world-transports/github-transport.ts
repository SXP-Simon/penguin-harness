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
import {
  buildGitHubScopeKey,
  parseGitHubScopePath,
  type WorldChatKind,
  type WorldGitHubResourceKind,
  type WorldHistoryMessage,
  type WorldTransportStatusInfo,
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
const MAX_DIFF_HUNK_CHARS = 600;
const MAX_PR_FILE_PATCH_CHARS = 1_500;
const MAX_PR_TOTAL_PATCH_CHARS = 18_000;

const VALID_PR_REVIEW_EVENTS = new Set(["COMMENT", "APPROVE", "REQUEST_CHANGES"]);
const VALID_PR_MERGE_METHODS = new Set(["merge", "squash", "rebase"]);
const VALID_ISSUE_STATE_REASONS = new Set(["completed", "not_planned", "reopened"]);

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

export interface ParsedGitHubTarget {
  owner: string;
  repo: string;
  issueNumber: number;
  number: number;
  resourceKind: WorldGitHubResourceKind;
}

function normalizeGitHubResourceKind(raw: unknown): WorldGitHubResourceKind | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "pr" || lower === "pull" || lower === "pull_request") return "pr";
  if (lower === "discussion") return "discussion";
  if (lower === "issue") return "issue";
  return null;
}

/** Parses `{ owner, repo }` without requiring a specific Issue/PR/Discussion number. */
export function parseGitHubRepoTarget(input: {
  scopeKey?: string;
  chatId?: string;
  args?: Record<string, unknown>;
}): { owner: string; repo: string } | null {
  let owner = typeof input.args?.owner === "string" ? input.args.owner.trim() : "";
  let repo = typeof input.args?.repo === "string" ? input.args.repo.trim() : "";

  if ((!owner || !repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

  if ((!owner || !repo) && input.scopeKey) {
    const parsedScope = parseGitHubScopePath(input.scopeKey);
    if (parsedScope) {
      owner = owner || parsedScope.owner;
      repo = repo || parsedScope.repo;
    } else {
      const repoMatch = /\/repo\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(input.scopeKey);
      if (repoMatch) {
        owner = owner || repoMatch[1]!;
        repo = repo || repoMatch[2]!;
      }
    }
  }

  if ((!owner || !repo) && input.chatId) {
    const trimmed = input.chatId.trim();
    const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(trimmed);
    const slugSource = hashMatch ? hashMatch[1]! : trimmed;
    const pathMatch = /^([^/]+)\/([^/]+)\/(?:issue|pr|discussion)\/\d+$/i.exec(trimmed);
    if (pathMatch) {
      owner = owner || pathMatch[1]!;
      repo = repo || pathMatch[2]!;
    } else {
      const parsed = parseRepoSlug(slugSource);
      if (parsed) {
        owner = owner || parsed.owner;
        repo = repo || parsed.repo;
      }
    }
  }

  if (!owner || !repo) return null;
  return { owner, repo };
}

/** Parses `{ owner, repo, issueNumber, number, resourceKind }` from `args`, `chatId`/`threadId`, or `scopeKey`. */
export function parseGitHubTarget(input: {
  scopeKey?: string;
  chatId?: string;
  threadId?: string;
  args?: Record<string, unknown>;
}): ParsedGitHubTarget | null {
  let owner = typeof input.args?.owner === "string" ? input.args.owner.trim() : "";
  let repo = typeof input.args?.repo === "string" ? input.args.repo.trim() : "";
  let resourceKind: WorldGitHubResourceKind | null = normalizeGitHubResourceKind(
    input.args?.resourceKind,
  );
  const prArgNum = parseIssueNumber(input.args?.prNumber);
  const discArgNum = parseIssueNumber(input.args?.discussionNumber);
  let issueNumber =
    parseIssueNumber(input.args?.issueNumber) ??
    prArgNum ??
    discArgNum ??
    parseIssueNumber(input.args?.number) ??
    parseIssueNumber(input.threadId);

  if (!resourceKind && prArgNum) resourceKind = "pr";
  if (!resourceKind && discArgNum) resourceKind = "discussion";

  if ((!owner || !repo) && typeof input.args?.repository === "string") {
    const parsed = parseRepoSlug(input.args.repository);
    if (parsed) {
      owner = parsed.owner;
      repo = parsed.repo;
    }
  }

  if (input.scopeKey) {
    const parsedScope = parseGitHubScopePath(input.scopeKey);
    if (parsedScope) {
      if (!owner) owner = parsedScope.owner;
      if (!repo) repo = parsedScope.repo;
      if (!issueNumber) issueNumber = parsedScope.number;
      if (!resourceKind) resourceKind = parsedScope.resourceKind;
    } else {
      const scopeMatch = /\/repo\/([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)(?:\/|$)/i.exec(
        input.scopeKey,
      );
      if (scopeMatch) {
        if (!owner) owner = scopeMatch[1]!;
        if (!repo) repo = scopeMatch[2]!;
        if (!issueNumber) issueNumber = parseIssueNumber(scopeMatch[4]);
        if (!resourceKind) {
          resourceKind = normalizeGitHubResourceKind(scopeMatch[3]);
        }
      }
    }
  }

  if (input.chatId) {
    const trimmed = input.chatId.trim();
    const pathMatch = /^([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)$/i.exec(trimmed);
    if (pathMatch) {
      if (!owner) owner = pathMatch[1]!;
      if (!repo) repo = pathMatch[2]!;
      if (!issueNumber) issueNumber = parseIssueNumber(pathMatch[4]);
      if (!resourceKind) resourceKind = normalizeGitHubResourceKind(pathMatch[3]);
    } else {
      const hashMatch = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(trimmed);
      if (hashMatch) {
        const parsed = parseRepoSlug(hashMatch[1]!);
        if (parsed && (!owner || !repo)) {
          owner = parsed.owner;
          repo = parsed.repo;
        }
        if (!issueNumber) issueNumber = parseIssueNumber(hashMatch[2]);
      } else if (!owner || !repo) {
        const parsed = parseRepoSlug(trimmed);
        if (parsed) {
          owner = parsed.owner;
          repo = parsed.repo;
        }
      }
    }
  }

  if (!owner || !repo || !issueNumber) return null;
  const finalKind: WorldGitHubResourceKind = resourceKind ?? "issue";
  return { owner, repo, issueNumber, number: issueNumber, resourceKind: finalKind };
}

function extractIssueNumberFromUrl(issueUrl: unknown): number | null {
  if (typeof issueUrl !== "string") return null;
  const m = /\/(?:issues|pulls|pull)\/(\d+)(?:[/?#]|$)/.exec(issueUrl);
  return m ? parseIssueNumber(m[1]) : null;
}

function extractReviewCommentReplyId(req: WorldTransportOutboundRequest): string | null {
  const metaVal = req.metadata?.reviewCommentId;
  if (typeof metaVal === "number" && Number.isInteger(metaVal) && metaVal > 0) {
    return String(metaVal);
  }
  if (typeof metaVal === "string" && metaVal.trim() !== "") {
    const cleaned = metaVal.trim().replace(/^pr_review_comment:/i, "").trim();
    if (/^\d+$/.test(cleaned)) return cleaned;
  }
  const replyTo = typeof req.replyToMessageId === "string" ? req.replyToMessageId.trim() : "";
  if (/^pr_review_comment:/i.test(replyTo)) {
    const cleaned = replyTo.replace(/^pr_review_comment:/i, "").trim();
    if (/^\d+$/.test(cleaned)) return cleaned;
  }
  return null;
}

function formatPrReviewCommentBody(input: {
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
  private readonly seenReviewCommentIds = new Set<string>();
  private readonly seenDiscussionIds = new Set<string>();
  private readonly seenDiscussionCommentIds = new Set<string>();
  private readonly commentEtagByRepo = new Map<string, string>();
  private readonly issueEtagByRepo = new Map<string, string>();
  private readonly reviewCommentEtagByRepo = new Map<string, string>();
  private readonly lastPollSinceByRepo = new Map<string, string>();
  private readonly issueMetaCache = new Map<string, CachedIssueMeta>();
  private readonly discussionNodeIdCache = new Map<string, string>();
  private readonly discussionsUnavailableByRepo = new Map<string, string>();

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

  /** Returns clean diagnostic notes for repos where GitHub Discussions are disabled or lack permission. */
  getDiscussionsDiagnostics(): Record<string, string> {
    return Object.fromEntries(this.discussionsUnavailableByRepo.entries());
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

  private async callGitHubGraphQL<T = Record<string, unknown>>(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    httpStatus: number;
    data?: T;
    errors?: Array<{ type?: string; message: string }>;
    errorCode?: string;
    errorMessage?: string;
  }> {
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
          : Array.isArray(raw?.errors) && isRecord(raw.errors[0]) && typeof raw.errors[0].message === "string"
            ? raw.errors[0].message
            : `HTTP ${res.status}`;
      const errorCode =
        res.status === 403 ? "FORBIDDEN" : res.status === 404 ? "NOT_FOUND" : `HTTP_${res.status}`;
      return {
        ok: false,
        httpStatus: res.status,
        errorCode,
        errorMessage: redactSecrets(rawMsg, this.getSecrets()),
      };
    }

    const rawErrors = Array.isArray(raw?.errors) ? raw.errors : [];
    const parsedErrors = rawErrors
      .filter((e): e is Record<string, unknown> => isRecord(e))
      .map((e) => ({
        ...(typeof e.type === "string" ? { type: e.type } : {}),
        message: redactSecrets(
          typeof e.message === "string" ? e.message : "GraphQL error",
          this.getSecrets(),
        ),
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

  private isDiscussionsUnavailableError(res: {
    httpStatus: number;
    errorCode?: string;
    errorMessage?: string;
    errors?: Array<{ type?: string; message: string }>;
  }): boolean {
    if (res.httpStatus === 403 || res.httpStatus === 404) return true;
    const code = (res.errorCode ?? "").toUpperCase();
    if (code === "FORBIDDEN" || code === "NOT_FOUND" || code === "INSUFFICIENT_SCOPES") {
      return true;
    }
    const allMsgs = [
      res.errorMessage ?? "",
      ...(res.errors ?? []).map((e) => `${e.type ?? ""} ${e.message}`),
    ].join(" ");
    return /discussions?.*(?:disabled|not enabled)|resource not accessible|forbidden|not_found|insufficient|could not resolve to a repository|lack.*permission/i.test(
      allMsgs,
    );
  }

  private markDiscussionsUnavailable(repoFullName: string, note: string): void {
    const cleanNote = redactSecrets(note, this.getSecrets());
    if (!this.discussionsUnavailableByRepo.has(repoFullName)) {
      this.discussionsUnavailableByRepo.set(repoFullName, cleanNote);
      this.opts.callbacks.log?.(
        `[github:${this.botId}] Discussions unavailable for ${repoFullName}: ${cleanNote}`,
      );
    }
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

    // 3. Seed PR inline code review comments so startup NEVER replays old review comments
    try {
      const reviewRes = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments?sort=updated&direction=desc&per_page=30`,
        { signal },
      );
      if (reviewRes.ok) {
        const etag = reviewRes.headers.get("etag");
        if (etag) this.reviewCommentEtagByRepo.set(repoFullName, etag);
        const items = (await reviewRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenReviewCommentIds.add(String(item.id));
          }
          pruneSet(this.seenReviewCommentIds);
        }
      }
    } catch {
      // Best-effort baseline PR review comment scan
    }

    // 4. Seed GitHub Discussions via GraphQL (gracefully marks unavailable if disabled or 403)
    await this.seedDiscussionsBaselineForRepo(owner, repo, repoFullName, signal);
  }

  private async seedDiscussionsBaselineForRepo(
    owner: string,
    repo: string,
    repoFullName: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.discussionsUnavailableByRepo.has(repoFullName)) return;
    try {
      const gql = await this.callGitHubGraphQL<{
        repository?: {
          hasDiscussionsEnabled?: boolean;
          discussions?: {
            nodes?: Array<Record<string, unknown>>;
          };
        };
      }>(
        `query SeedRepoDiscussions($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) {
            hasDiscussionsEnabled
            discussions(first: 15, orderBy: { field: UPDATED_AT, direction: DESC }) {
              nodes {
                id
                number
                comments(last: 20) {
                  nodes {
                    id
                  }
                }
              }
            }
          }
        }`,
        { owner, repo },
        signal,
      );

      if (!gql.ok) {
        if (this.isDiscussionsUnavailableError(gql)) {
          this.markDiscussionsUnavailable(
            repoFullName,
            `仓库 ${repoFullName} 的 Discussions 不可用或缺少 Discussions 权限（${gql.errorCode ?? gql.httpStatus}：${gql.errorMessage ?? "unavailable"}）`,
          );
        }
        return;
      }

      const repoData = gql.data?.repository;
      if (!repoData || repoData.hasDiscussionsEnabled === false) {
        this.markDiscussionsUnavailable(
          repoFullName,
          `仓库 ${repoFullName} 未启用 GitHub Discussions，已自动跳过 Discussions 轮询。`,
        );
        return;
      }

      const discussions = Array.isArray(repoData.discussions?.nodes)
        ? repoData.discussions!.nodes!
        : [];
      for (const d of discussions) {
        if (!isRecord(d)) continue;
        const dId = typeof d.id === "string" ? d.id : "";
        const num = parseIssueNumber(d.number);
        if (dId) {
          this.seenDiscussionIds.add(dId);
          if (num) {
            this.discussionNodeIdCache.set(`${owner}/${repo}#${num}`, dId);
          }
        }
        const commentsObj = isRecord(d.comments) ? d.comments : null;
        const cNodes = Array.isArray(commentsObj?.nodes) ? commentsObj!.nodes : [];
        for (const c of cNodes) {
          if (isRecord(c) && typeof c.id === "string" && c.id) {
            this.seenDiscussionCommentIds.add(c.id);
          }
        }
      }
      pruneSet(this.seenDiscussionIds);
      pruneSet(this.seenDiscussionCommentIds);
    } catch {
      // Best-effort baseline Discussions scan — never blocks Issue/PR startup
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
          const resourceKind: WorldGitHubResourceKind = meta.isPullRequest ? "pr" : "issue";
          const scopeKey = buildGitHubScopeKey({
            botId: this.botId,
            owner,
            repo,
            resourceKind,
            number: issueNumber,
          });

          await this.opts.callbacks.onInbound({
            platform: "github",
            botId: this.botId,
            scopeKey,
            chatLabel: `${owner}/${repo}`,
            frame: {
              owner,
              repo,
              number: issueNumber,
              resourceKind,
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
            const resourceKind: WorldGitHubResourceKind = isPullRequest ? "pr" : "issue";
            const scopeKey = buildGitHubScopeKey({
              botId: this.botId,
              owner,
              repo,
              resourceKind,
              number: num,
            });

            await this.opts.callbacks.onInbound({
              platform: "github",
              botId: this.botId,
              scopeKey,
              chatLabel: `${owner}/${repo}`,
              frame: {
                owner,
                repo,
                number: num,
                resourceKind,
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

    // 3. Incremental PR Inline Code Review Comments poll with separate ETag
    await this.pollPrReviewCommentsOnce(owner, repo, repoFullName, signal);

    // 4. Incremental GitHub Discussions poll via GraphQL (gracefully skipped if unavailable)
    await this.pollRepoDiscussionsOnce(owner, repo, repoFullName, signal);
  }

  private async pollPrReviewCommentsOnce(
    owner: string,
    repo: string,
    repoFullName: string,
    signal: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    const prevEtag = this.reviewCommentEtagByRepo.get(repoFullName);
    if (prevEtag) {
      headers["If-None-Match"] = prevEtag;
    }
    const url =
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
      `/pulls/comments?sort=updated&direction=desc&per_page=30`;
    try {
      const res = await this.fetchWithAuth(url, { headers, signal });
      if (res.status === 304 || !res.ok) return;
      const nextEtag = res.headers.get("etag");
      if (nextEtag) this.reviewCommentEtagByRepo.set(repoFullName, nextEtag);
      const rawComments = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(rawComments)) return;

      // Process oldest-first so chronological order is preserved
      const ordered = [...rawComments].reverse();
      for (const comment of ordered) {
        if (this.stopped || signal.aborted) break;
        if (!isRecord(comment) || comment.id === undefined || comment.id === null) continue;
        const reviewCommentId = String(comment.id);
        if (this.seenReviewCommentIds.has(reviewCommentId)) continue;
        this.seenReviewCommentIds.add(reviewCommentId);
        pruneSet(this.seenReviewCommentIds);

        if (this.isBotOrSelfUser(comment.user)) continue;

        const prNumber =
          extractIssueNumberFromUrl(comment.pull_request_url) ??
          extractIssueNumberFromUrl(comment.html_url);
        if (!prNumber) continue;

        const meta = await this.getOrFetchIssueMeta(owner, repo, prNumber, signal);
        const user = isRecord(comment.user) ? comment.user : {};
        const authorLogin = typeof user.login === "string" ? user.login : "unknown";
        const authorId =
          user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
        const filePath = typeof comment.path === "string" ? comment.path : "";
        const line =
          typeof comment.line === "number"
            ? comment.line
            : typeof comment.original_line === "number"
              ? comment.original_line
              : undefined;
        const rawDiffHunk = typeof comment.diff_hunk === "string" ? comment.diff_hunk : "";
        const diffHunk =
          rawDiffHunk.length > MAX_DIFF_HUNK_CHARS
            ? `${rawDiffHunk.slice(0, MAX_DIFF_HUNK_CHARS)}…`
            : rawDiffHunk;
        const rawBody = typeof comment.body === "string" ? comment.body : "";
        const formattedText = formatPrReviewCommentBody({
          ...(filePath ? { path: filePath } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(diffHunk ? { diffHunk } : {}),
          body: rawBody,
          prNumber,
        });
        const mentioned = detectGitHubMention(rawBody, this.selfSlug ?? undefined);
        const scopeKey = buildGitHubScopeKey({
          botId: this.botId,
          owner,
          repo,
          resourceKind: "pr",
          number: prNumber,
        });

        await this.opts.callbacks.onInbound({
          platform: "github",
          botId: this.botId,
          scopeKey,
          chatLabel: `${owner}/${repo}`,
          frame: {
            owner,
            repo,
            number: prNumber,
            prNumber,
            resourceKind: "pr",
            isPullRequest: true,
            isReviewComment: true,
            issueTitle: meta.title,
            commentId: `pr_review_comment:${reviewCommentId}`,
            reviewCommentId,
            path: filePath,
            ...(line !== undefined ? { line } : {}),
            ...(diffHunk ? { diffHunk } : {}),
            authorLogin,
            authorId,
            body: formattedText,
            text: formattedText,
            rawBody,
            mentioned,
            url: typeof comment.html_url === "string" ? comment.html_url : "",
            createdAt:
              typeof comment.created_at === "string"
                ? comment.created_at
                : new Date().toISOString(),
          },
        });
      }
    } catch {
      // Non-fatal: PR review comment failure must never interrupt Issue/PR polling
    }
  }

  private async pollRepoDiscussionsOnce(
    owner: string,
    repo: string,
    repoFullName: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.discussionsUnavailableByRepo.has(repoFullName)) return;
    try {
      const gql = await this.callGitHubGraphQL<{
        repository?: {
          hasDiscussionsEnabled?: boolean;
          discussions?: {
            nodes?: Array<Record<string, unknown>>;
          };
        };
      }>(
        `query PollRepoDiscussions($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) {
            hasDiscussionsEnabled
            discussions(first: 15, orderBy: { field: UPDATED_AT, direction: DESC }) {
              nodes {
                id
                number
                title
                body
                url
                createdAt
                updatedAt
                author {
                  login
                  __typename
                }
                comments(last: 20) {
                  nodes {
                    id
                    body
                    url
                    createdAt
                    author {
                      login
                      __typename
                    }
                  }
                }
              }
            }
          }
        }`,
        { owner, repo },
        signal,
      );

      if (!gql.ok) {
        if (this.isDiscussionsUnavailableError(gql)) {
          this.markDiscussionsUnavailable(
            repoFullName,
            `仓库 ${repoFullName} 的 Discussions 不可用或缺少 Discussions 权限（${gql.errorCode ?? gql.httpStatus}：${gql.errorMessage ?? "unavailable"}）`,
          );
        }
        return;
      }

      const repoData = gql.data?.repository;
      if (!repoData || repoData.hasDiscussionsEnabled === false) {
        this.markDiscussionsUnavailable(
          repoFullName,
          `仓库 ${repoFullName} 未启用 GitHub Discussions，已自动跳过 Discussions 轮询。`,
        );
        return;
      }

      const discussions = Array.isArray(repoData.discussions?.nodes)
        ? [...repoData.discussions!.nodes!].reverse()
        : [];
      for (const d of discussions) {
        if (this.stopped || signal.aborted) break;
        if (!isRecord(d)) continue;
        const dId = typeof d.id === "string" ? d.id : "";
        const num = parseIssueNumber(d.number);
        if (!dId || !num) continue;
        this.discussionNodeIdCache.set(`${owner}/${repo}#${num}`, dId);

        const title = typeof d.title === "string" ? d.title : "";
        const scopeKey = buildGitHubScopeKey({
          botId: this.botId,
          owner,
          repo,
          resourceKind: "discussion",
          number: num,
        });

        if (!this.seenDiscussionIds.has(dId)) {
          this.seenDiscussionIds.add(dId);
          pruneSet(this.seenDiscussionIds);
          if (!this.isBotOrSelfUser(d.author)) {
            const author = isRecord(d.author) ? d.author : {};
            const authorLogin = typeof author.login === "string" ? author.login : "unknown";
            const rawBody = typeof d.body === "string" ? d.body : "";
            const combinedBody = rawBody || title;
            const mentioned = detectGitHubMention(`${title}\n${rawBody}`, this.selfSlug ?? undefined);
            await this.opts.callbacks.onInbound({
              platform: "github",
              botId: this.botId,
              scopeKey,
              chatLabel: `${owner}/${repo}`,
              frame: {
                owner,
                repo,
                number: num,
                discussionNumber: num,
                discussionId: dId,
                resourceKind: "discussion",
                isPullRequest: false,
                isDiscussion: true,
                issueTitle: title,
                title,
                commentId: dId,
                authorLogin,
                authorId: authorLogin,
                body: combinedBody,
                text: combinedBody,
                mentioned,
                url: typeof d.url === "string" ? d.url : "",
                createdAt:
                  typeof d.createdAt === "string" ? d.createdAt : new Date().toISOString(),
              },
            });
          }
        }

        const commentsObj = isRecord(d.comments) ? d.comments : null;
        const cNodes = Array.isArray(commentsObj?.nodes) ? commentsObj!.nodes : [];
        for (const c of cNodes) {
          if (this.stopped || signal.aborted) break;
          if (!isRecord(c) || typeof c.id !== "string" || !c.id) continue;
          const cId = c.id;
          if (this.seenDiscussionCommentIds.has(cId)) continue;
          this.seenDiscussionCommentIds.add(cId);
          pruneSet(this.seenDiscussionCommentIds);

          if (this.isBotOrSelfUser(c.author)) continue;
          const author = isRecord(c.author) ? c.author : {};
          const authorLogin = typeof author.login === "string" ? author.login : "unknown";
          const bodyText = typeof c.body === "string" ? c.body : "";
          const mentioned = detectGitHubMention(bodyText, this.selfSlug ?? undefined);

          await this.opts.callbacks.onInbound({
            platform: "github",
            botId: this.botId,
            scopeKey,
            chatLabel: `${owner}/${repo}`,
            frame: {
              owner,
              repo,
              number: num,
              discussionNumber: num,
              discussionId: dId,
              discussionCommentId: cId,
              resourceKind: "discussion",
              isPullRequest: false,
              isDiscussion: true,
              issueTitle: title,
              title,
              commentId: cId,
              authorLogin,
              authorId: authorLogin,
              body: bodyText,
              text: bodyText,
              mentioned,
              url: typeof c.url === "string" ? c.url : "",
              createdAt:
                typeof c.createdAt === "string" ? c.createdAt : new Date().toISOString(),
            },
          });
        }
      }
    } catch {
      // Non-fatal: Discussions GraphQL failure must NEVER interrupt Issue/PR polling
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

  private async resolveDiscussionNodeId(
    owner: string,
    repo: string,
    discussionNumber: number,
    metadata?: Record<string, unknown>,
  ): Promise<{ ok: boolean; nodeId?: string; errorCode?: string; errorMessage?: string }> {
    const metaId =
      typeof metadata?.discussionId === "string" && metadata.discussionId.trim() !== ""
        ? metadata.discussionId.trim()
        : undefined;
    if (metaId) return { ok: true, nodeId: metaId };

    const cacheKey = `${owner}/${repo}#${discussionNumber}`;
    const cached = this.discussionNodeIdCache.get(cacheKey);
    if (cached) return { ok: true, nodeId: cached };

    const gql = await this.callGitHubGraphQL<{
      repository?: {
        discussion?: { id?: string } | null;
      } | null;
    }>(
      `query ResolveDiscussionNodeId($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          discussion(number: $number) {
            id
          }
        }
      }`,
      { owner, repo, number: discussionNumber },
    );

    if (!gql.ok) {
      return {
        ok: false,
        errorCode: gql.errorCode ?? `github_graphql_${gql.httpStatus}`,
        errorMessage: gql.errorMessage ?? `HTTP ${gql.httpStatus}`,
      };
    }

    const nodeId = gql.data?.repository?.discussion?.id;
    if (typeof nodeId !== "string" || nodeId.trim() === "") {
      return {
        ok: false,
        errorCode: "discussion_not_found",
        errorMessage: `未找到仓库 ${owner}/${repo} 的 Discussion #${discussionNumber}。`,
      };
    }
    this.discussionNodeIdCache.set(cacheKey, nodeId);
    return { ok: true, nodeId };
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
        errorMessage: "无法解析 GitHub 仓库与 Issue/PR/Discussion 编号，请提供 owner/repo 与编号。",
      };
    }

    const { owner, repo, number: num, resourceKind } = target;
    try {
      // 1. GitHub Discussion comment via GraphQL `addDiscussionComment`
      if (resourceKind === "discussion") {
        const resolved = await this.resolveDiscussionNodeId(owner, repo, num, req.metadata);
        if (!resolved.ok || !resolved.nodeId) {
          return {
            ok: false,
            errorCode: resolved.errorCode ?? "discussion_resolve_failed",
            errorMessage: resolved.errorMessage ?? "无法解析 Discussion 节点 ID。",
          };
        }
        const replyToId =
          typeof req.metadata?.replyToId === "string" && req.metadata.replyToId.trim() !== ""
            ? req.metadata.replyToId.trim()
            : undefined;
        const mutation = replyToId
          ? `mutation AddDiscussionComment($discussionId: ID!, $body: String!, $replyToId: ID!) {
              addDiscussionComment(input: { discussionId: $discussionId, body: $body, replyToId: $replyToId }) {
                comment {
                  id
                  url
                }
              }
            }`
          : `mutation AddDiscussionComment($discussionId: ID!, $body: String!) {
              addDiscussionComment(input: { discussionId: $discussionId, body: $body }) {
                comment {
                  id
                  url
                }
              }
            }`;
        const gql = await this.callGitHubGraphQL<{
          addDiscussionComment?: {
            comment?: { id?: string; url?: string } | null;
          } | null;
        }>(mutation, {
          discussionId: resolved.nodeId,
          body: req.text,
          ...(replyToId ? { replyToId } : {}),
        });

        if (!gql.ok) {
          return {
            ok: false,
            errorCode: gql.errorCode ?? `github_discussion_send_${gql.httpStatus}`,
            errorMessage: gql.errorMessage ?? `HTTP ${gql.httpStatus}`,
          };
        }
        const remoteMessageId = gql.data?.addDiscussionComment?.comment?.id;
        if (typeof remoteMessageId !== "string" || remoteMessageId.trim() === "") {
          return {
            ok: false,
            errorCode: "github_discussion_send_empty",
            errorMessage: "GitHub GraphQL 未返回新建 Discussion 评论 ID。",
          };
        }
        this.seenDiscussionCommentIds.add(remoteMessageId);
        pruneSet(this.seenDiscussionCommentIds);
        return {
          ok: true,
          remoteMessageId,
        };
      }

      // 2. PR Inline Code Review Comment reply
      const reviewCommentReplyId = extractReviewCommentReplyId(req);
      if (reviewCommentReplyId) {
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${num}/comments/${encodeURIComponent(reviewCommentReplyId)}/replies`,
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
            errorCode: `github_review_reply_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const remoteMessageId = String(body.id);
        this.seenReviewCommentIds.add(remoteMessageId);
        pruneSet(this.seenReviewCommentIds);
        return {
          ok: true,
          remoteMessageId,
        };
      }

      // 3. Regular Issue / PR comment
      const res = await this.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${num}/comments`,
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
        notice: "无法解析 GitHub 仓库与 Issue/PR/Discussion 编号，无法拉取远端讨论记录。",
      };
    }

    const { owner, repo, number: issueNumber, resourceKind } = target;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(req.limit || 30)));
    try {
      // Discussion history via GraphQL
      if (resourceKind === "discussion") {
        const gql = await this.callGitHubGraphQL<{
          repository?: {
            discussion?: {
              id?: string;
              number?: number;
              title?: string;
              body?: string;
              createdAt?: string;
              author?: Record<string, unknown>;
              comments?: {
                nodes?: Array<Record<string, unknown>>;
              };
            } | null;
          } | null;
        }>(
          `query GetDiscussionHistory($owner: String!, $repo: String!, $number: Int!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
              discussion(number: $number) {
                id
                number
                title
                body
                createdAt
                author {
                  login
                  __typename
                }
                comments(last: $limit) {
                  nodes {
                    id
                    body
                    createdAt
                    isAnswer
                    author {
                      login
                      __typename
                    }
                  }
                }
              }
            }
          }`,
          { owner, repo, number: issueNumber, limit: safeLimit },
        );

        if (!gql.ok) {
          return {
            ok: false,
            supported: true,
            source: "none",
            messages: [],
            errorCode: gql.errorCode ?? `github_discussion_history_${gql.httpStatus}`,
            notice: `拉取 GitHub Discussion #${issueNumber} 历史失败：${gql.errorMessage ?? `HTTP ${gql.httpStatus}`}`,
          };
        }

        const disc = gql.data?.repository?.discussion;
        if (!disc) {
          return {
            ok: false,
            supported: true,
            source: "none",
            messages: [],
            errorCode: "discussion_not_found",
            notice: `未找到仓库 ${owner}/${repo} 的 Discussion #${issueNumber}。`,
          };
        }
        if (typeof disc.id === "string" && disc.id) {
          this.discussionNodeIdCache.set(`${owner}/${repo}#${issueNumber}`, disc.id);
        }

        const mapped: WorldHistoryMessage[] = [];
        let seqId = 1;
        const title = typeof disc.title === "string" ? disc.title.trim() : "";
        const rawBody = typeof disc.body === "string" ? disc.body.trim() : "";
        const opBody = title && rawBody ? `${title}\n\n${rawBody}` : rawBody || title;
        const opAuthor = isRecord(disc.author) ? disc.author : {};
        const opLogin = typeof opAuthor.login === "string" ? opAuthor.login : "unknown";
        const opTsMs =
          typeof disc.createdAt === "string" && Number.isFinite(Date.parse(disc.createdAt))
            ? Date.parse(disc.createdAt)
            : Date.now();
        if (opBody) {
          mapped.push({
            id: seqId++,
            scopeKey: req.scopeKey,
            eventId: typeof disc.id === "string" && disc.id ? disc.id : `discussion_${issueNumber}`,
            platform: "github",
            senderId: opLogin,
            senderLabel: opLogin,
            direction: this.isBotOrSelfUser(opAuthor) ? "outbound" : "inbound",
            body: opBody,
            createdAtMs: opTsMs,
          });
        }

        const cNodes = Array.isArray(disc.comments?.nodes) ? disc.comments!.nodes! : [];
        for (const item of cNodes) {
          if (!isRecord(item)) continue;
          const author = isRecord(item.author) ? item.author : {};
          const login = typeof author.login === "string" ? author.login : "unknown";
          const tsMs =
            typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt))
              ? Date.parse(item.createdAt)
              : Date.now();
          const answerPrefix = item.isAnswer === true ? "[最佳答案] " : "";
          mapped.push({
            id: seqId++,
            scopeKey: req.scopeKey,
            eventId: typeof item.id === "string" && item.id ? item.id : `gh_disc_hist_${seqId}`,
            platform: "github",
            senderId: login,
            senderLabel: login,
            direction: this.isBotOrSelfUser(author) ? "outbound" : "inbound",
            body: `${answerPrefix}${typeof item.body === "string" ? item.body : ""}`,
            createdAtMs: tsMs,
          });
        }

        mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
        const trimmed = mapped.length > safeLimit ? mapped.slice(mapped.length - safeLimit) : mapped;
        return {
          ok: true,
          supported: true,
          source: "remote",
          messages: trimmed,
        };
      }

      // Issue / PR history via REST (include PR inline review comments for PR scopes!)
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
      let isPullRequest = resourceKind === "pr";

      if (issueRes.ok) {
        const issue = (await issueRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (issue) {
          if (issue.pull_request) isPullRequest = true;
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

      // Include PR inline review comments chronologically when this is a PR scope
      if (isPullRequest) {
        try {
          const reviewRes = await this.fetchWithAuth(
            `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}/comments?per_page=${safeLimit}`,
          );
          if (reviewRes.ok) {
            const reviewComments = (await reviewRes.json().catch(() => null)) as unknown;
            if (Array.isArray(reviewComments)) {
              for (const item of reviewComments) {
                if (!isRecord(item)) continue;
                const user = isRecord(item.user) ? item.user : {};
                const authorLogin = typeof user.login === "string" ? user.login : "unknown";
                const authorId =
                  user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
                const tsMs =
                  typeof item.created_at === "string" && Number.isFinite(Date.parse(item.created_at))
                    ? Date.parse(item.created_at)
                    : Date.now();
                const filePath = typeof item.path === "string" ? item.path : "";
                const line =
                  typeof item.line === "number"
                    ? item.line
                    : typeof item.original_line === "number"
                      ? item.original_line
                      : undefined;
                const rawBody = typeof item.body === "string" ? item.body : "";
                const body = formatPrReviewCommentBody({
                  ...(filePath ? { path: filePath } : {}),
                  ...(line !== undefined ? { line } : {}),
                  body: rawBody,
                  prNumber: issueNumber,
                });
                mapped.push({
                  id: seqId++,
                  scopeKey: req.scopeKey,
                  eventId:
                    item.id !== undefined && item.id !== null
                      ? `pr_review_comment:${String(item.id)}`
                      : `gh_pr_rev_${seqId}`,
                  platform: "github",
                  senderId: authorId,
                  senderLabel: authorLogin,
                  direction: this.isBotOrSelfUser(user) ? "outbound" : "inbound",
                  body,
                  createdAtMs: tsMs,
                });
              }
            }
          }
        } catch {
          // Best-effort PR review comments merge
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
    try {
      // Actions that do NOT require an existing issue/PR number
      if (req.action === "github.issue.create") {
        const repoTarget = parseGitHubRepoTarget({
          scopeKey: req.scopeKey,
          chatId: req.chatId,
          args: req.args,
        });
        if (!repoTarget) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_github_target",
            errorMessage: "无法解析 GitHub 目标仓库（请提供 owner/repo 或 repository 参数）。",
          };
        }
        const title = typeof req.args?.title === "string" ? req.args.title.trim() : "";
        if (!title) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: "创建 Issue 必须提供非空标题（title）。",
          };
        }
        const payload: Record<string, unknown> = { title };
        if (typeof req.args?.body === "string") payload.body = req.args.body;
        if (Array.isArray(req.args?.labels)) {
          payload.labels = req.args.labels.map((l) => String(l).trim()).filter(Boolean);
        }
        if (Array.isArray(req.args?.assignees)) {
          payload.assignees = req.args.assignees.map((a) => String(a).trim()).filter(Boolean);
        }

        const { owner, repo } = repoTarget;
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_issue_create_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const createdNumber = parseIssueNumber(body.number) ?? 0;
        if (body.id !== undefined && body.id !== null) {
          this.seenIssueIds.add(String(body.id));
          pruneSet(this.seenIssueIds);
        }
        const createdTitle = typeof body.title === "string" ? body.title : title;
        const url = typeof body.html_url === "string" ? body.html_url : "";
        const state = typeof body.state === "string" ? body.state : "open";
        const scopeKey = buildGitHubScopeKey({
          botId: this.botId,
          owner,
          repo,
          resourceKind: "issue",
          number: createdNumber,
        });
        if (createdNumber > 0) {
          this.issueMetaCache.set(`${owner}/${repo}#${createdNumber}`, {
            title: createdTitle,
            isPullRequest: false,
            ...(url ? { htmlUrl: url } : {}),
          });
        }
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: createdNumber,
            url,
            title: createdTitle,
            state,
            scopeKey,
          },
        };
      }

      if (req.action === "github.discussion.answer") {
        const rawCommentNodeId = String(
          req.args?.commentNodeId ?? req.args?.commentId ?? req.args?.id ?? req.eventId ?? "",
        ).trim();
        if (!rawCommentNodeId) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: "请提供要标记为最佳答案的 Discussion 评论节点 ID（commentNodeId / commentId）。",
          };
        }
        const gql = await this.callGitHubGraphQL<{
          markDiscussionCommentAsAnswer?: {
            discussion?: {
              id?: string;
              number?: number;
              url?: string;
              isAnswered?: boolean;
            } | null;
          } | null;
        }>(
          `mutation MarkDiscussionCommentAsAnswer($id: ID!) {
            markDiscussionCommentAsAnswer(input: { id: $id }) {
              discussion {
                id
                number
                url
                isAnswered
              }
            }
          }`,
          { id: rawCommentNodeId },
        );
        if (!gql.ok) {
          const msg = gql.errorMessage ?? `HTTP ${gql.httpStatus}`;
          const isPerm =
            gql.httpStatus === 403 ||
            (gql.errorCode ?? "").toUpperCase() === "FORBIDDEN" ||
            /forbidden|permission|not authorized|resource not accessible/i.test(msg);
          const isCategory =
            /answerable|category|cannot be marked|not support answers/i.test(msg);
          return {
            ok: false,
            action: req.action,
            errorCode: isPerm
              ? "permission_denied"
              : isCategory
                ? "discussion_not_answerable"
                : gql.errorCode ?? `github_discussion_answer_${gql.httpStatus}`,
            errorMessage: isPerm
              ? `无权限标记 Discussion 最佳答案：请确认 GitHub App 具备 Discussions: Read and write 权限。(${msg})`
              : isCategory
                ? `当前 Discussion 分类不支持标记最佳答案（仅 Q&A 类型分类支持）：${msg}`
                : msg,
          };
        }
        const disc = gql.data?.markDiscussionCommentAsAnswer?.discussion;
        return {
          ok: true,
          action: req.action,
          result: {
            commentNodeId: rawCommentNodeId,
            isAnswered: disc?.isAnswered ?? true,
            ...(typeof disc?.number === "number" ? { number: disc.number } : {}),
            ...(typeof disc?.url === "string" ? { url: disc.url } : {}),
          },
        };
      }

      // Actions requiring `{ owner, repo, number }`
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
            scopeKey: buildGitHubScopeKey({
              botId: this.botId,
              owner,
              repo,
              resourceKind: isPullRequest ? "pr" : "issue",
              number: issueNumber,
            }),
          },
        };
      }

      if (req.action === "github.issue.state") {
        const rawState = typeof req.args?.state === "string" ? req.args.state.trim().toLowerCase() : "";
        if (rawState !== "open" && rawState !== "closed") {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: 'state 参数必须为 "open" 或 "closed"。',
          };
        }
        const rawReason = req.args?.state_reason ?? req.args?.stateReason;
        let stateReason: string | undefined;
        if (rawReason !== undefined && rawReason !== null && String(rawReason).trim() !== "") {
          const normalizedReason = String(rawReason).trim().toLowerCase();
          if (!VALID_ISSUE_STATE_REASONS.has(normalizedReason)) {
            return {
              ok: false,
              action: req.action,
              errorCode: "invalid_args",
              errorMessage: 'state_reason 必须为 "completed"、"not_planned" 或 "reopened"。',
            };
          }
          stateReason = normalizedReason;
        }
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              state: rawState,
              ...(stateReason ? { state_reason: stateReason } : {}),
            }),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_issue_state_${res.status}`,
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
            state: typeof body.state === "string" ? body.state : rawState,
            ...(typeof body.state_reason === "string"
              ? { stateReason: body.state_reason }
              : stateReason
                ? { stateReason }
                : {}),
            htmlUrl: typeof body.html_url === "string" ? body.html_url : "",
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

      if (req.action === "github.label.remove") {
        const labelsToRemove = Array.isArray(req.args?.labels)
          ? req.args.labels.map((l) => String(l).trim()).filter(Boolean)
          : typeof req.args?.label === "string" && req.args.label.trim()
            ? [req.args.label.trim()]
            : [];
        if (labelsToRemove.length === 0) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: "请提供要移除的标签名称（label 或 labels）。",
          };
        }
        const removed: string[] = [];
        const notFound: string[] = [];
        let remainingLabels: string[] | undefined;

        for (const labelName of labelsToRemove) {
          const res = await this.fetchWithAuth(
            `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels/${encodeURIComponent(labelName)}`,
            { method: "DELETE" },
          );
          if (res.status === 404) {
            notFound.push(labelName);
            continue;
          }
          const body = (await res.json().catch(() => null)) as unknown;
          if (!res.ok) {
            const msg =
              isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
            return {
              ok: false,
              action: req.action,
              errorCode: `github_label_remove_${res.status}`,
              errorMessage: redactSecrets(msg, this.getSecrets()),
            };
          }
          removed.push(labelName);
          if (Array.isArray(body)) {
            remainingLabels = body
              .map((l) => (isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : ""))
              .filter(Boolean);
          }
        }
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            removed,
            notFound,
            ...(remainingLabels !== undefined ? { labels: remainingLabels } : {}),
          },
        };
      }

      if (req.action === "github.assignees.set") {
        let assignees: string[];
        if (Array.isArray(req.args?.assignees)) {
          assignees = req.args.assignees.map((a) => String(a).trim()).filter(Boolean);
        } else if (typeof req.args?.assignee === "string") {
          const single = req.args.assignee.trim();
          assignees = single ? [single] : [];
        } else {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: "请提供 assignees 数组（传空数组 [] 可清空负责人）。",
          };
        }
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ assignees }),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_assignees_set_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const returnedAssignees = Array.isArray(body.assignees)
          ? body.assignees
              .map((a) => (isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : ""))
              .filter(Boolean)
          : assignees;
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            assignees: returnedAssignees,
          },
        };
      }

      if (req.action === "github.pr.files") {
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}/files?per_page=100`,
        );
        const body = (await res.json().catch(() => null)) as unknown;
        if (!res.ok || !Array.isArray(body)) {
          const msg =
            isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_files_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        let totalAdditions = 0;
        let totalDeletions = 0;
        let remainingPatchBudget = MAX_PR_TOTAL_PATCH_CHARS;
        let truncated = false;
        const files: Array<{
          filename: string;
          status: string;
          additions: number;
          deletions: number;
          changes: number;
          patch?: string;
        }> = [];

        for (const item of body) {
          if (!isRecord(item)) continue;
          const additions = typeof item.additions === "number" ? item.additions : 0;
          const deletions = typeof item.deletions === "number" ? item.deletions : 0;
          const changes = typeof item.changes === "number" ? item.changes : additions + deletions;
          totalAdditions += additions;
          totalDeletions += deletions;

          let patch: string | undefined;
          if (typeof item.patch === "string") {
            let p = item.patch;
            if (p.length > MAX_PR_FILE_PATCH_CHARS) {
              p = `${p.slice(0, MAX_PR_FILE_PATCH_CHARS)}\n... [truncated]`;
              truncated = true;
            }
            if (remainingPatchBudget <= 0) {
              p = "[truncated: total patch size limit reached]";
              truncated = true;
            } else if (p.length > remainingPatchBudget) {
              p = `${p.slice(0, remainingPatchBudget)}\n... [truncated]`;
              remainingPatchBudget = 0;
              truncated = true;
            } else {
              remainingPatchBudget -= p.length;
            }
            patch = p;
          }

          files.push({
            filename: typeof item.filename === "string" ? item.filename : "",
            status: typeof item.status === "string" ? item.status : "modified",
            additions,
            deletions,
            changes,
            ...(patch !== undefined ? { patch } : {}),
          });
        }

        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            fileCount: files.length,
            totalAdditions,
            totalDeletions,
            truncated,
            files,
          },
        };
      }

      if (req.action === "github.pr.checks") {
        const prRes = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}`,
        );
        const prBody = (await prRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (!prRes.ok || !prBody) {
          const msg = typeof prBody?.message === "string" ? prBody.message : `HTTP ${prRes.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_checks_${prRes.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const head = isRecord(prBody.head) ? prBody.head : null;
        const sha = typeof head?.sha === "string" ? head.sha.trim() : "";
        if (!sha) {
          return {
            ok: false,
            action: req.action,
            errorCode: "github_pr_checks_no_sha",
            errorMessage: `无法获取 PR #${issueNumber} 的 head commit SHA。`,
          };
        }

        const [checkRunsRes, statusRes] = await Promise.all([
          this.fetchWithAuth(
            `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=50`,
          ),
          this.fetchWithAuth(
            `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/status`,
          ),
        ]);

        const checkRunsBody = checkRunsRes.ok
          ? ((await checkRunsRes.json().catch(() => null)) as Record<string, unknown> | null)
          : null;
        const statusBody = statusRes.ok
          ? ((await statusRes.json().catch(() => null)) as Record<string, unknown> | null)
          : null;

        if (!checkRunsRes.ok && !statusRes.ok) {
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_checks_${checkRunsRes.status}`,
            errorMessage: `获取 PR #${issueNumber} 检查状态失败（HTTP ${checkRunsRes.status}）。`,
          };
        }

        let passed = 0;
        let failed = 0;
        let pending = 0;

        const rawRuns = Array.isArray(checkRunsBody?.check_runs) ? checkRunsBody!.check_runs : [];
        const checkRuns = rawRuns
          .filter((r): r is Record<string, unknown> => isRecord(r))
          .map((r) => {
            const status = typeof r.status === "string" ? r.status : "queued";
            const conclusion = typeof r.conclusion === "string" ? r.conclusion : null;
            if (status !== "completed") {
              pending++;
            } else if (
              conclusion === "success" ||
              conclusion === "neutral" ||
              conclusion === "skipped"
            ) {
              passed++;
            } else {
              failed++;
            }
            return {
              name: typeof r.name === "string" ? r.name : "",
              status,
              conclusion,
              htmlUrl: typeof r.html_url === "string" ? r.html_url : "",
            };
          });

        const rawStatuses = Array.isArray(statusBody?.statuses) ? statusBody!.statuses : [];
        const statuses = rawStatuses
          .filter((s): s is Record<string, unknown> => isRecord(s))
          .map((s) => {
            const state = typeof s.state === "string" ? s.state : "pending";
            if (state === "success") passed++;
            else if (state === "pending") pending++;
            else failed++;
            return {
              context: typeof s.context === "string" ? s.context : "",
              state,
              description: typeof s.description === "string" ? s.description : "",
              targetUrl: typeof s.target_url === "string" ? s.target_url : "",
            };
          });

        const totalChecks = checkRuns.length + statuses.length;
        const state =
          failed > 0
            ? "failure"
            : pending > 0
              ? "pending"
              : passed > 0
                ? "success"
                : typeof statusBody?.state === "string"
                  ? statusBody.state
                  : "pending";

        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            sha,
            state,
            totalChecks,
            passed,
            failed,
            pending,
            checkRuns,
            statuses,
          },
        };
      }

      if (req.action === "github.pr.review") {
        const rawEvent = typeof req.args?.event === "string" ? req.args.event.trim().toUpperCase() : "";
        if (!VALID_PR_REVIEW_EVENTS.has(rawEvent)) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_review_event",
            errorMessage: 'PR 评审 event 必须严格为 "COMMENT"、"APPROVE" 或 "REQUEST_CHANGES"。',
          };
        }
        const reviewBody = typeof req.args?.body === "string" ? req.args.body : "";
        const commitId =
          typeof req.args?.commit_id === "string" && req.args.commit_id.trim()
            ? req.args.commit_id.trim()
            : typeof req.args?.commitId === "string" && req.args.commitId.trim()
              ? req.args.commitId.trim()
              : undefined;
        const comments = Array.isArray(req.args?.comments)
          ? req.args.comments.filter((c): c is Record<string, unknown> => isRecord(c))
          : undefined;

        const payload: Record<string, unknown> = {
          event: rawEvent,
          body: reviewBody,
          ...(commitId ? { commit_id: commitId } : {}),
          ...(comments && comments.length > 0 ? { comments } : {}),
        };
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}/reviews`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !body) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_review_${res.status}`,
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
            reviewId: body.id !== undefined && body.id !== null ? String(body.id) : "",
            event: rawEvent,
            state: typeof body.state === "string" ? body.state : rawEvent,
            htmlUrl: typeof body.html_url === "string" ? body.html_url : "",
          },
        };
      }

      if (req.action === "github.pr.reviewers.request") {
        const reviewers = Array.isArray(req.args?.reviewers)
          ? req.args.reviewers.map((r) => String(r).trim()).filter(Boolean)
          : typeof req.args?.reviewer === "string" && req.args.reviewer.trim()
            ? [req.args.reviewer.trim()]
            : [];
        const rawTeamReviewers = req.args?.team_reviewers ?? req.args?.teamReviewers;
        const teamReviewers = Array.isArray(rawTeamReviewers)
          ? rawTeamReviewers.map((t) => String(t).trim()).filter(Boolean)
          : [];
        if (reviewers.length === 0 && teamReviewers.length === 0) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: "请至少提供一名 reviewer（reviewers）或团队审查人（team_reviewers）。",
          };
        }
        const payload: Record<string, unknown> = {
          reviewers,
          ...(teamReviewers.length > 0 ? { team_reviewers: teamReviewers } : {}),
        };
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}/requested_reviewers`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_reviewers_${res.status}`,
            errorMessage: redactSecrets(msg, this.getSecrets()),
          };
        }
        const requestedReviewers = Array.isArray(body?.requested_reviewers)
          ? body.requested_reviewers
              .map((u) => (isRecord(u) && typeof u.login === "string" ? u.login : ""))
              .filter(Boolean)
          : reviewers;
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            reviewers: requestedReviewers,
            teamReviewers,
          },
        };
      }

      if (req.action === "github.pr.merge") {
        const rawMethod = req.args?.merge_method ?? req.args?.mergeMethod ?? "squash";
        const mergeMethod = String(rawMethod).trim().toLowerCase();
        if (!VALID_PR_MERGE_METHODS.has(mergeMethod)) {
          return {
            ok: false,
            action: req.action,
            errorCode: "invalid_args",
            errorMessage: 'merge_method 必须为 "merge"、"squash" 或 "rebase"。',
          };
        }
        const commitTitle =
          typeof req.args?.commit_title === "string"
            ? req.args.commit_title
            : typeof req.args?.commitTitle === "string"
              ? req.args.commitTitle
              : undefined;
        const commitMessage =
          typeof req.args?.commit_message === "string"
            ? req.args.commit_message
            : typeof req.args?.commitMessage === "string"
              ? req.args.commitMessage
              : undefined;
        const sha = typeof req.args?.sha === "string" && req.args.sha.trim() ? req.args.sha.trim() : undefined;

        const payload: Record<string, unknown> = {
          merge_method: mergeMethod,
          ...(commitTitle !== undefined ? { commit_title: commitTitle } : {}),
          ...(commitMessage !== undefined ? { commit_message: commitMessage } : {}),
          ...(sha !== undefined ? { sha } : {}),
        };
        const res = await this.fetchWithAuth(
          `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${issueNumber}/merge`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          const msg = redactSecrets(
            typeof body?.message === "string" ? body.message : `HTTP ${res.status}`,
            this.getSecrets(),
          );
          if (res.status === 403) {
            return {
              ok: false,
              action: req.action,
              errorCode: "permission_denied",
              errorMessage: `无权限合并 PR #${issueNumber}（HTTP 403）：请确认 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限，且分支保护规则允许合并。(${msg})`,
            };
          }
          if (res.status === 405 || res.status === 409) {
            return {
              ok: false,
              action: req.action,
              errorCode: "merge_conflict",
              errorMessage: `PR #${issueNumber} 当前无法合并（HTTP ${res.status}）：可能存在分支冲突、不可合并状态或 head SHA 不匹配。(${msg})`,
            };
          }
          return {
            ok: false,
            action: req.action,
            errorCode: `github_pr_merge_${res.status}`,
            errorMessage: msg,
          };
        }
        return {
          ok: true,
          action: req.action,
          result: {
            owner,
            repo,
            number: issueNumber,
            merged: body?.merged === true,
            sha: typeof body?.sha === "string" ? body.sha : "",
            message: typeof body?.message === "string" ? body.message : "Pull Request successfully merged",
            mergeMethod,
          },
        };
      }

      if (req.action === "reaction.add") {
        const rawReaction = String(
          req.args?.content ?? req.args?.reaction ?? req.args?.emoji ?? "👍",
        );
        const content = normalizeGitHubReaction(rawReaction);
        const explicitReviewId =
          req.args?.reviewCommentId !== undefined && req.args?.reviewCommentId !== null
            ? String(req.args.reviewCommentId).trim().replace(/^pr_review_comment:/i, "")
            : "";
        const rawCommentId = String(
          req.args?.commentId ?? req.args?.messageId ?? req.eventId ?? "",
        ).trim();
        const prReviewMatch = /^pr_review_comment:(\d+)$/i.exec(rawCommentId);
        const prReviewCommentId =
          prReviewMatch?.[1] ?? (/^\d+$/.test(explicitReviewId) ? explicitReviewId : "");
        const issueCommentPrefixed = /^(?:issue_comment|comment):(\d+)$/i.exec(rawCommentId);
        const issueCommentId = prReviewCommentId
          ? ""
          : issueCommentPrefixed
            ? issueCommentPrefixed[1]!
            : /^\d+$/.test(rawCommentId)
              ? rawCommentId
              : "";

        const endpoint = prReviewCommentId
          ? `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${encodeURIComponent(prReviewCommentId)}/reactions`
          : issueCommentId
            ? `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${encodeURIComponent(issueCommentId)}/reactions`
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
            ...(prReviewCommentId
              ? { reviewCommentId: prReviewCommentId }
              : issueCommentId
                ? { commentId: issueCommentId }
                : {}),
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
