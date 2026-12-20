/**
 * GitHub App Live Transport (`GitHubWorldTransport`):
 * - Lifecycle, multi-repo ETag incremental polling (`If-None-Match` -> 304 Not Modified),
 *   baseline seeding, outbound Issue/PR/Discussion delivery, and remote history fetch.
 * - Cohesively delegates to 4 zero-circular submodules under `./github/`:
 *   - `github-auth.ts`: RS256 App JWT, Installation Access Token caching, `probeGitHubCredentials`
 *   - `github-actions.ts`: PR diff budget, checks, review, reviewers, 405/409 merge conflict, issues/labels/reactions
 *   - `github-discussions.ts`: GraphQL Discussions polling, history, reply & Q&A answer marking
 *   - `github-webhook.ts`: HMAC-SHA256 signature verification, bounded delivery cache & event normalizer
 */
import {
  buildGitHubScopeKey,
  type WorldChatKind,
  type WorldGitHubResourceKind,
  type WorldTransportStatusInfo,
} from "../world-vocabulary.js";
import {
  OFFICIAL_API_BASE_URLS,
  TRANSPORT_STATE_LABELS,
  computeReconnectDelayMs,
  isAbortError,
  isRecord,
  normalizeBaseUrl,
  sleepAbortable,
  type WorldPlatformTransport,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportOptions,
  type WorldTransportOutboundRequest,
  type WorldTransportOutboundResult,
  type WorldTransportProbeResult,
} from "./types.js";
import {
  detectGitHubMention,
  extractIssueNumberFromUrl,
  formatPrReviewCommentBody,
  GITHUB_MAX_DIFF_HUNK_CHARS,
  GitHubAuthClient,
  parseIssueNumber,
  parseRepoSlug,
  probeGitHubCredentials,
  pruneSet,
  type CachedGitHubIssueMeta,
} from "./github/github-auth.js";
import {
  executeGitHubRestAction,
  fetchGitHubIssuePrHistory,
  parseGitHubTarget,
} from "./github/github-actions.js";
import {
  fetchDiscussionHistory,
  markDiscussionCommentAsAnswer,
  pollRepoDiscussions,
  seedDiscussionsBaseline,
  sendDiscussionComment,
  type GitHubDiscussionsContext,
} from "./github/github-discussions.js";

// Re-export public helpers from submodules (zero circular imports)
export {
  GitHubAuthClient,
  probeGitHubCredentials,
  signGitHubAppJwt,
  type CachedGitHubIssueMeta,
  type GitHubGraphQLResult,
} from "./github/github-auth.js";
export {
  executeGitHubRestAction,
  normalizeGitHubReaction,
  parseGitHubRepoTarget,
  parseGitHubTarget,
  type GitHubActionRequest,
  type GitHubActionResult,
  type GitHubActionsContext,
  type ParsedGitHubTarget,
} from "./github/github-actions.js";
export {
  fetchDiscussionHistory,
  isDiscussionsUnavailableError,
  markDiscussionCommentAsAnswer,
  pollRepoDiscussions,
  resolveDiscussionNodeId,
  seedDiscussionsBaseline,
  sendDiscussionComment,
  type GitHubDiscussionsContext,
} from "./github/github-discussions.js";
export {
  GitHubWebhookDeliveryCache,
  normalizeGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
  type GitHubWebhookNormalizeResult,
} from "./github/github-webhook.js";

const DEFAULT_POLL_INTERVAL_MS = 5_000;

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

export class GitHubWorldTransport implements WorldPlatformTransport {
  readonly platform = "github" as const;
  readonly botId: string;

  private readonly auth: GitHubAuthClient;
  private readonly configuredRepos: string[];
  private readonly apiBaseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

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
  private readonly issueMetaCache = new Map<string, CachedGitHubIssueMeta>();
  private readonly discussionNodeIdCache = new Map<string, string>();
  private readonly discussionsUnavailableByRepo = new Map<string, string>();

  private stopped = true;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private status: WorldTransportStatusInfo;

  constructor(private readonly opts: WorldTransportOptions) {
    this.botId = opts.botId;
    this.apiBaseUrl = normalizeBaseUrl(opts.endpoints?.apiBaseUrl, OFFICIAL_API_BASE_URLS.github);
    this.auth = new GitHubAuthClient({
      credentials: opts.credentials,
      apiBaseUrl: this.apiBaseUrl,
    });
    this.configuredRepos = Array.isArray(opts.credentials.repos)
      ? [
          ...new Set(
            opts.credentials.repos
              .map((r) => parseRepoSlug(String(r))?.fullName ?? "")
              .filter(Boolean),
          ),
        ]
      : [];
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

  private getDiscussionsContext(): GitHubDiscussionsContext {
    return {
      botId: this.botId,
      auth: this.auth,
      seenDiscussionIds: this.seenDiscussionIds,
      seenDiscussionCommentIds: this.seenDiscussionCommentIds,
      discussionNodeIdCache: this.discussionNodeIdCache,
      discussionsUnavailableByRepo: this.discussionsUnavailableByRepo,
      isStopped: () => this.stopped,
      onInbound: (payload) => this.opts.callbacks.onInbound(payload),
      log: this.opts.callbacks.log,
    };
  }

  private setStatus(patch: Partial<WorldTransportStatusInfo>): void {
    const nextState = patch.state ?? this.status.state;
    const nextError =
      patch.lastError !== undefined ? this.auth.redact(patch.lastError) : this.status.lastError;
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

  async probe(): Promise<WorldTransportProbeResult> {
    return probeGitHubCredentials(this.auth, {
      botId: this.botId,
      configuredRepos: this.configuredRepos,
    });
  }

  private async discoverWatchedRepos(signal?: AbortSignal): Promise<string[]> {
    if (this.configuredRepos.length > 0) {
      return [...this.configuredRepos];
    }
    try {
      const res = await this.auth.fetchWithAuth(
        `${this.apiBaseUrl}/installation/repositories?per_page=50`,
        { signal },
      );
      if (!res.ok) return [];
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const list = Array.isArray(body?.repositories) ? body.repositories : [];
      const found: string[] = [];
      for (const item of list) {
        if (!isRecord(item)) continue;
        const fullName =
          typeof item.full_name === "string" ? parseRepoSlug(item.full_name)?.fullName : null;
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
    const repoBase = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const baseSince = new Date(Date.now() - 2_000).toISOString();
    this.lastPollSinceByRepo.set(repoFullName, baseSince);

    // 1. Seed existing comments so startup NEVER replays historical comments
    try {
      const histRes = await this.auth.fetchWithAuth(
        `${repoBase}/issues/comments?sort=updated&direction=desc&per_page=50`,
        { signal },
      );
      if (histRes.ok) {
        const items = (await histRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenCommentIds.add(`${repoFullName}:${String(item.id)}`);
          }
          pruneSet(this.seenCommentIds);
        }
      }
    } catch {
      // Best-effort baseline comment scan
    }

    // Prime incremental ETag on the exact polling URL for this repo
    try {
      const primeRes = await this.auth.fetchWithAuth(
        `${repoBase}/issues/comments?since=${encodeURIComponent(baseSince)}&sort=updated&direction=asc&per_page=30`,
        { signal },
      );
      if (primeRes.ok) {
        const etag = primeRes.headers.get("etag");
        if (etag) this.commentEtagByRepo.set(repoFullName, etag);
        const items = (await primeRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenCommentIds.add(`${repoFullName}:${String(item.id)}`);
          }
          pruneSet(this.seenCommentIds);
        }
      }
    } catch {
      // Will retry in poll loop
    }

    // 2. Seed open issues metadata cache & seenIssueIds
    try {
      const issuesRes = await this.auth.fetchWithAuth(
        `${repoBase}/issues?state=open&sort=updated&direction=desc&per_page=30`,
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
              this.seenIssueIds.add(`${repoFullName}:${String(item.id)}`);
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

    // 3. Seed PR inline code review comments
    try {
      const reviewRes = await this.auth.fetchWithAuth(
        `${repoBase}/pulls/comments?sort=updated&direction=desc&per_page=30`,
        { signal },
      );
      if (reviewRes.ok) {
        const etag = reviewRes.headers.get("etag");
        if (etag) this.reviewCommentEtagByRepo.set(repoFullName, etag);
        const items = (await reviewRes.json().catch(() => null)) as unknown;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (!isRecord(item) || item.id === undefined || item.id === null) continue;
            this.seenReviewCommentIds.add(`${repoFullName}:${String(item.id)}`);
          }
          pruneSet(this.seenReviewCommentIds);
        }
      }
    } catch {
      // Best-effort baseline PR review comment scan
    }

    // 4. Seed GitHub Discussions via GraphQL
    await seedDiscussionsBaseline(this.getDiscussionsContext(), owner, repo, repoFullName, signal);
  }

  private async getOrFetchIssueMeta(
    owner: string,
    repo: string,
    issueNumber: number,
    signal?: AbortSignal,
  ): Promise<CachedGitHubIssueMeta> {
    const cacheKey = `${owner}/${repo}#${issueNumber}`;
    const cached = this.issueMetaCache.get(cacheKey);
    if (cached) return cached;

    try {
      const res = await this.auth.fetchWithAuth(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
        { signal },
      );
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body) {
          const meta: CachedGitHubIssueMeta = {
            title: typeof body.title === "string" ? body.title : "",
            isPullRequest: Boolean(body.pull_request),
            ...(typeof body.html_url === "string" ? { htmlUrl: body.html_url } : {}),
          };
          this.issueMetaCache.set(cacheKey, meta);
          return meta;
        }
      }
    } catch {
      // Fall back cleanly
    }

    return { title: "", isPullRequest: false };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollAbort = new AbortController();
    const signal = this.pollAbort.signal;

    this.setStatus({ state: "connecting", lastError: undefined });

    let identityLabel = `GitHub App (${this.auth.appId || this.botId})`;
    try {
      if (this.auth.isAppAuthMode()) {
        const jwt = await this.auth.createAppJwt();
        const appInfo = await this.auth.fetchAppIdentity(jwt, signal);
        const slug = appInfo.ok && appInfo.slug ? appInfo.slug : this.auth.getSelfSlug();
        if (slug) identityLabel = `${slug}[bot] (${this.auth.appId})`;
        await this.auth.getAuthToken(false, signal);
      } else if (this.auth.directToken) {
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
        lastError: this.auth.sanitizeError(err),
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
    const repoBase = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const sinceIso =
      this.lastPollSinceByRepo.get(repoFullName) ?? new Date(Date.now() - 2_000).toISOString();
    const selfSlug = this.auth.getSelfSlug() ?? undefined;

    // 1. Incremental Issue/PR comments poll with per-repo ETag (`If-None-Match` -> 304)
    const commentHeaders: Record<string, string> = {};
    const prevCommentEtag = this.commentEtagByRepo.get(repoFullName);
    if (prevCommentEtag) commentHeaders["If-None-Match"] = prevCommentEtag;

    const commentsRes = await this.auth.fetchWithAuth(
      `${repoBase}/issues/comments?since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=30`,
      { headers: commentHeaders, signal },
    );

    if (commentsRes.status === 304) {
      // Zero quota cost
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
          const seenKey = `${repoFullName}:${commentId}`;
          if (this.seenCommentIds.has(seenKey)) continue;
          this.seenCommentIds.add(seenKey);
          pruneSet(this.seenCommentIds);

          if (this.auth.isBotOrSelfUser(comment.user)) continue;

          const issueNumber = extractIssueNumberFromUrl(comment.issue_url);
          if (!issueNumber) continue;

          const meta = await this.getOrFetchIssueMeta(owner, repo, issueNumber, signal);
          const user = isRecord(comment.user) ? comment.user : {};
          const authorLogin = typeof user.login === "string" ? user.login : "unknown";
          const authorId =
            user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
          const bodyText = typeof comment.body === "string" ? comment.body : "";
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
              mentioned: detectGitHubMention(bodyText, selfSlug),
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

    // 2. Incremental open issues poll with per-repo ETag
    const issueHeaders: Record<string, string> = {};
    const prevIssueEtag = this.issueEtagByRepo.get(repoFullName);
    if (prevIssueEtag) issueHeaders["If-None-Match"] = prevIssueEtag;
    try {
      const issuesRes = await this.auth.fetchWithAuth(
        `${repoBase}/issues?state=open&since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=20`,
        { headers: issueHeaders, signal },
      );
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

            const issueId =
              issue.id !== undefined && issue.id !== null ? String(issue.id) : `num_${num}`;
            const seenKey = `${repoFullName}:${issueId}`;
            if (this.seenIssueIds.has(seenKey)) continue;
            this.seenIssueIds.add(seenKey);
            pruneSet(this.seenIssueIds);

            if (this.auth.isBotOrSelfUser(issue.user)) continue;

            const user = isRecord(issue.user) ? issue.user : {};
            const authorLogin = typeof user.login === "string" ? user.login : "unknown";
            const authorId =
              user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
            const rawBody = typeof issue.body === "string" ? issue.body : "";
            const combinedBody = rawBody || title;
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
                mentioned: detectGitHubMention(`${title}\n${rawBody}`, selfSlug),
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
      // Non-fatal
    }

    // 3. Incremental PR Inline Code Review Comments poll with per-repo ETag
    await this.pollPrReviewCommentsOnce(owner, repo, repoFullName, signal);

    // 4. Incremental GitHub Discussions poll via GraphQL
    await pollRepoDiscussions(this.getDiscussionsContext(), owner, repo, repoFullName, signal);
  }

  private async pollPrReviewCommentsOnce(
    owner: string,
    repo: string,
    repoFullName: string,
    signal: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    const prevEtag = this.reviewCommentEtagByRepo.get(repoFullName);
    if (prevEtag) headers["If-None-Match"] = prevEtag;
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments?sort=updated&direction=desc&per_page=30`;
    try {
      const res = await this.auth.fetchWithAuth(url, { headers, signal });
      if (res.status === 304 || !res.ok) return;
      const nextEtag = res.headers.get("etag");
      if (nextEtag) this.reviewCommentEtagByRepo.set(repoFullName, nextEtag);
      const rawComments = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(rawComments)) return;

      const selfSlug = this.auth.getSelfSlug() ?? undefined;
      const ordered = [...rawComments].reverse();
      for (const comment of ordered) {
        if (this.stopped || signal.aborted) break;
        if (!isRecord(comment) || comment.id === undefined || comment.id === null) continue;
        const reviewCommentId = String(comment.id);
        const seenKey = `${repoFullName}:${reviewCommentId}`;
        if (this.seenReviewCommentIds.has(seenKey)) continue;
        this.seenReviewCommentIds.add(seenKey);
        pruneSet(this.seenReviewCommentIds);

        if (this.auth.isBotOrSelfUser(comment.user)) continue;

        const prNumber =
          extractIssueNumberFromUrl(comment.pull_request_url) ??
          extractIssueNumberFromUrl(comment.html_url);
        if (!prNumber) continue;

        const meta = await this.getOrFetchIssueMeta(owner, repo, prNumber, signal);
        const user = isRecord(comment.user) ? comment.user : {};
        const authorLogin = typeof user.login === "string" ? user.login : "unknown";
        const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
        const filePath = typeof comment.path === "string" ? comment.path : "";
        const line =
          typeof comment.line === "number"
            ? comment.line
            : typeof comment.original_line === "number"
              ? comment.original_line
              : undefined;
        const rawDiffHunk = typeof comment.diff_hunk === "string" ? comment.diff_hunk : "";
        const diffHunk =
          rawDiffHunk.length > GITHUB_MAX_DIFF_HUNK_CHARS
            ? `${rawDiffHunk.slice(0, GITHUB_MAX_DIFF_HUNK_CHARS)}…`
            : rawDiffHunk;
        const rawBody = typeof comment.body === "string" ? comment.body : "";
        const formattedText = formatPrReviewCommentBody({
          ...(filePath ? { path: filePath } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(diffHunk ? { diffHunk } : {}),
          body: rawBody,
          prNumber,
        });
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
            mentioned: detectGitHubMention(rawBody, selfSlug),
            url: typeof comment.html_url === "string" ? comment.html_url : "",
            createdAt:
              typeof comment.created_at === "string"
                ? comment.created_at
                : new Date().toISOString(),
          },
        });
      }
    } catch {
      // Non-fatal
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
          lastError: this.auth.sanitizeError(err),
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
        errorMessage: "无法解析 GitHub 仓库与 Issue/PR/Discussion 编号，请提供 owner/repo 与编号。",
      };
    }

    const { owner, repo, number: num, resourceKind } = target;
    const repoFullName = `${owner}/${repo}`;
    const repoBase = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    try {
      if (resourceKind === "discussion") {
        return await sendDiscussionComment(
          this.getDiscussionsContext(),
          owner,
          repo,
          num,
          req.text,
          req.metadata,
        );
      }

      const reviewCommentReplyId = extractReviewCommentReplyId(req);
      if (reviewCommentReplyId) {
        const res = await this.auth.fetchWithAuth(
          `${repoBase}/pulls/${num}/comments/${encodeURIComponent(reviewCommentReplyId)}/replies`,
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
            errorMessage: this.auth.redact(msg),
          };
        }
        const remoteMessageId = String(body.id);
        this.seenReviewCommentIds.add(`${repoFullName}:${remoteMessageId}`);
        pruneSet(this.seenReviewCommentIds);
        return { ok: true, remoteMessageId };
      }

      const res = await this.auth.fetchWithAuth(`${repoBase}/issues/${num}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: req.text }),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body || body.id === undefined || body.id === null) {
        const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        return {
          ok: false,
          errorCode: `github_send_${res.status}`,
          errorMessage: this.auth.redact(msg),
        };
      }
      const remoteMessageId = String(body.id);
      this.seenCommentIds.add(`${repoFullName}:${remoteMessageId}`);
      pruneSet(this.seenCommentIds);
      return { ok: true, remoteMessageId };
    } catch (err) {
      return {
        ok: false,
        errorCode: isAbortError(err) ? "transport_timeout" : "transport_error",
        errorMessage: this.auth.sanitizeError(err),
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
      if (resourceKind === "discussion") {
        return await fetchDiscussionHistory(
          this.getDiscussionsContext(),
          req.scopeKey,
          owner,
          repo,
          issueNumber,
          safeLimit,
        );
      }
      return await fetchGitHubIssuePrHistory({
        auth: this.auth,
        apiBaseUrl: this.apiBaseUrl,
        scopeKey: req.scopeKey,
        owner,
        repo,
        issueNumber,
        resourceKind,
        safeLimit,
      });
    } catch (err) {
      return {
        ok: false,
        supported: true,
        source: "none",
        messages: [],
        errorCode: "transport_error",
        notice: this.auth.sanitizeError(err),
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
      if (req.action === "github.discussion.answer") {
        return await markDiscussionCommentAsAnswer(this.getDiscussionsContext(), req);
      }
      return await executeGitHubRestAction(
        {
          botId: this.botId,
          apiBaseUrl: this.apiBaseUrl,
          auth: this.auth,
          seenIssueIds: this.seenIssueIds,
          issueMetaCache: this.issueMetaCache,
        },
        req,
      );
    } catch (err) {
      return {
        ok: false,
        action: req.action,
        errorCode: "transport_error",
        errorMessage: this.auth.sanitizeError(err),
      };
    }
  }
}
