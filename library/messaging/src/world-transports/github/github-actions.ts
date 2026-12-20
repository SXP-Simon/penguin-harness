/**
 * GitHub REST Actions Module:
 * - `github.pr.files` (with large-PR diff budget: `maxFiles`, `maxPatchCharsPerFile`, `maxTotalPatchChars`)
 * - `github.pr.checks`, `github.pr.review`, `github.pr.reviewers.request`
 * - `github.pr.merge` (with structured 405/409 merge-conflict recovery metadata)
 * - `github.issue.create`, `github.issue.info`, `github.issue.state`
 * - `github.label.add`, `github.label.remove`, `github.assignees.set`, `reaction.add`
 *
 * ZERO imports from `../github-transport.js`.
 */
import {
  buildGitHubScopeKey,
  parseGitHubScopePath,
  type WorldChatKind,
  type WorldGitHubResourceKind,
  type WorldHistoryMessage,
} from "../../world-vocabulary.js";
import {
  isRecord,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
} from "../types.js";
import {
  formatPrReviewCommentBody,
  parseIssueNumber,
  parseRepoSlug,
  pruneSet,
  type CachedGitHubIssueMeta,
  type GitHubAuthClient,
} from "./github-auth.js";

const DEFAULT_PR_MAX_FILES = 30;
const DEFAULT_PR_FILE_PATCH_CHARS = 3_000;
const DEFAULT_PR_TOTAL_PATCH_CHARS = 24_000;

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
  thumbs_up: "+1",
  thumbsup: "+1",
  "✅": "+1",
  "👎": "-1",
  thumbs_down: "-1",
  thumbsdown: "-1",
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
  tada: "hooray",
  "🚀": "rocket",
  "🔥": "rocket",
  "👀": "eyes",
};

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

export type GitHubActionResult = WorldTransportActionResult & {
  conflict?: boolean;
  mergeableState?: string;
  suggestedAction?: string;
  httpStatus?: number;
  detail?: string;
};

export interface GitHubActionRequest {
  scopeKey: string;
  chatId: string;
  chatKind: WorldChatKind;
  threadId?: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface GitHubActionsContext {
  botId: string;
  apiBaseUrl: string;
  auth: GitHubAuthClient;
  seenIssueIds: Set<string>;
  issueMetaCache: Map<string, CachedGitHubIssueMeta>;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(min, Math.min(max, Math.floor(raw)));
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Math.max(min, Math.min(max, Math.floor(Number(raw.trim()))));
  }
  return fallback;
}

export async function executeGitHubRestAction(
  ctx: GitHubActionsContext,
  req: GitHubActionRequest,
): Promise<GitHubActionResult> {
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
    const res = await ctx.auth.fetchWithAuth(
      `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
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
        errorMessage: ctx.auth.redact(msg),
      };
    }
    const createdNumber = parseIssueNumber(body.number) ?? 0;
    if (body.id !== undefined && body.id !== null) {
      ctx.seenIssueIds.add(`${owner}/${repo}:${String(body.id)}`);
      pruneSet(ctx.seenIssueIds);
    }
    const createdTitle = typeof body.title === "string" ? body.title : title;
    const url = typeof body.html_url === "string" ? body.html_url : "";
    const state = typeof body.state === "string" ? body.state : "open";
    const scopeKey = buildGitHubScopeKey({
      botId: ctx.botId,
      owner,
      repo,
      resourceKind: "issue",
      number: createdNumber,
    });
    if (createdNumber > 0) {
      ctx.issueMetaCache.set(`${owner}/${repo}#${createdNumber}`, {
        title: createdTitle,
        isPullRequest: false,
        ...(url ? { htmlUrl: url } : {}),
      });
    }
    return {
      ok: true,
      action: req.action,
      result: { owner, repo, number: createdNumber, url, title: createdTitle, state, scopeKey },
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
  const repoBase = `${ctx.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  if (req.action === "github.issue.info") {
    const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_issue_info_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
      };
    }

    const title = typeof body.title === "string" ? body.title : "";
    const isPullRequest = Boolean(body.pull_request);
    const htmlUrl = typeof body.html_url === "string" ? body.html_url : "";
    ctx.issueMetaCache.set(`${owner}/${repo}#${issueNumber}`, {
      title,
      isPullRequest,
      ...(htmlUrl ? { htmlUrl } : {}),
    });

    const labels = Array.isArray(body.labels)
      ? body.labels
          .map((l) =>
            isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
          )
          .filter(Boolean)
      : [];
    const assignees = Array.isArray(body.assignees)
      ? body.assignees
          .map((a) =>
            isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : "",
          )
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
          botId: ctx.botId,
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
    const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        state: rawState,
        ...(stateReason ? { state_reason: stateReason } : {}),
      }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_issue_state_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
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

    const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}/labels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ labels }),
    });
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const msg =
        isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_label_add_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
      };
    }
    const returnedLabels = Array.isArray(body)
      ? body
          .map((l) =>
            isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
          )
          .filter(Boolean)
      : labels;
    return {
      ok: true,
      action: req.action,
      result: { owner, repo, number: issueNumber, labels: returnedLabels },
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
      const res = await ctx.auth.fetchWithAuth(
        `${repoBase}/issues/${issueNumber}/labels/${encodeURIComponent(labelName)}`,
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
          errorMessage: ctx.auth.redact(msg),
        };
      }
      removed.push(labelName);
      if (Array.isArray(body)) {
        remainingLabels = body
          .map((l) =>
            isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : "",
          )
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
    const res = await ctx.auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assignees }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_assignees_set_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
      };
    }
    const returnedAssignees = Array.isArray(body.assignees)
      ? body.assignees
          .map((a) =>
            isRecord(a) && typeof a.login === "string" ? a.login : typeof a === "string" ? a : "",
          )
          .filter(Boolean)
      : assignees;
    return {
      ok: true,
      action: req.action,
      result: { owner, repo, number: issueNumber, assignees: returnedAssignees },
    };
  }

  if (req.action === "github.pr.files") {
    const maxFiles = clampInt(req.args?.maxFiles, DEFAULT_PR_MAX_FILES, 1, 100);
    const maxPatchCharsPerFile = clampInt(
      req.args?.maxPatchCharsPerFile,
      DEFAULT_PR_FILE_PATCH_CHARS,
      100,
      50_000,
    );
    const maxTotalPatchChars = clampInt(
      req.args?.maxTotalPatchChars,
      DEFAULT_PR_TOTAL_PATCH_CHARS,
      500,
      200_000,
    );

    const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/files?per_page=100`);
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok || !Array.isArray(body)) {
      const msg =
        isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_pr_files_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
      };
    }

    const validItems = body.filter((item): item is Record<string, unknown> => isRecord(item));
    const totalFiles = validItems.length;
    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const item of validItems) {
      totalAdditions += typeof item.additions === "number" ? item.additions : 0;
      totalDeletions += typeof item.deletions === "number" ? item.deletions : 0;
    }

    const selectedItems = validItems.slice(0, maxFiles);
    const returnedFiles = selectedItems.length;
    const truncatedFiles = Math.max(0, totalFiles - returnedFiles);

    let remainingPatchBudget = maxTotalPatchChars;
    let truncatedPatchCount = 0;
    const files: Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      changes: number;
      patch?: string;
    }> = [];

    for (const item of selectedItems) {
      const additions = typeof item.additions === "number" ? item.additions : 0;
      const deletions = typeof item.deletions === "number" ? item.deletions : 0;
      const changes = typeof item.changes === "number" ? item.changes : additions + deletions;

      let patch: string | undefined;
      if (typeof item.patch === "string") {
        let p = item.patch;
        let patchTruncated = false;
        if (p.length > maxPatchCharsPerFile) {
          p = `${p.slice(0, maxPatchCharsPerFile)}\n... [truncated]`;
          patchTruncated = true;
        }
        if (remainingPatchBudget <= 0) {
          p = "[truncated: total patch size limit reached]";
          patchTruncated = true;
        } else if (p.length > remainingPatchBudget) {
          p = `${p.slice(0, remainingPatchBudget)}\n... [truncated]`;
          remainingPatchBudget = 0;
          patchTruncated = true;
        } else {
          remainingPatchBudget -= p.length;
        }
        if (patchTruncated) truncatedPatchCount += 1;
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

    const truncated = truncatedFiles > 0 || truncatedPatchCount > 0;
    return {
      ok: true,
      action: req.action,
      result: {
        owner,
        repo,
        number: issueNumber,
        fileCount: returnedFiles,
        totalFiles,
        returnedFiles,
        truncatedFiles,
        truncatedPatchCount,
        totalAdditions,
        totalDeletions,
        truncated,
        files,
      },
    };
  }

  if (req.action === "github.pr.checks") {
    const prRes = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}`);
    const prBody = (await prRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (!prRes.ok || !prBody) {
      const msg = typeof prBody?.message === "string" ? prBody.message : `HTTP ${prRes.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_pr_checks_${prRes.status}`,
        errorMessage: ctx.auth.redact(msg),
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
      ctx.auth.fetchWithAuth(
        `${repoBase}/commits/${encodeURIComponent(sha)}/check-runs?per_page=50`,
      ),
      ctx.auth.fetchWithAuth(`${repoBase}/commits/${encodeURIComponent(sha)}/status`),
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
    const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const msg = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
      return {
        ok: false,
        action: req.action,
        errorCode: `github_pr_review_${res.status}`,
        errorMessage: ctx.auth.redact(msg),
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
    const res = await ctx.auth.fetchWithAuth(
      `${repoBase}/pulls/${issueNumber}/requested_reviewers`,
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
        errorMessage: ctx.auth.redact(msg),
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
      result: { owner, repo, number: issueNumber, reviewers: requestedReviewers, teamReviewers },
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
    const sha =
      typeof req.args?.sha === "string" && req.args.sha.trim() ? req.args.sha.trim() : undefined;

    const payload: Record<string, unknown> = {
      merge_method: mergeMethod,
      ...(commitTitle !== undefined ? { commit_title: commitTitle } : {}),
      ...(commitMessage !== undefined ? { commit_message: commitMessage } : {}),
      ...(sha !== undefined ? { sha } : {}),
    };
    const res = await ctx.auth.fetchWithAuth(`${repoBase}/pulls/${issueNumber}/merge`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const msg = ctx.auth.redact(
        typeof body?.message === "string" ? body.message : `HTTP ${res.status}`,
      );
      if (res.status === 403) {
        return {
          ok: false,
          action: req.action,
          errorCode: "permission_denied",
          httpStatus: 403,
          detail: msg,
          errorMessage: `无权限合并 PR #${issueNumber}（HTTP 403）：请确认 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限，且分支保护规则允许合并。(${msg})`,
        };
      }
      if (res.status === 405 || res.status === 409) {
        return {
          ok: false,
          action: req.action,
          errorCode: "merge_conflict",
          conflict: true,
          mergeableState: "dirty",
          suggestedAction: "reopen_worker_rebase",
          httpStatus: res.status,
          detail: msg,
          errorMessage: `PR #${issueNumber} 当前无法合并（HTTP ${res.status}）：可能存在分支冲突、不可合并状态或 head SHA 不匹配。(${msg})`,
          result: {
            owner,
            repo,
            number: issueNumber,
            conflict: true,
            mergeableState: "dirty",
            suggestedAction: "reopen_worker_rebase",
            httpStatus: res.status,
            detail: msg,
          },
        };
      }
      return {
        ok: false,
        action: req.action,
        errorCode: `github_pr_merge_${res.status}`,
        httpStatus: res.status,
        detail: msg,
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
        message:
          typeof body?.message === "string" ? body.message : "Pull Request successfully merged",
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
      ? `${repoBase}/pulls/comments/${encodeURIComponent(prReviewCommentId)}/reactions`
      : issueCommentId
        ? `${repoBase}/issues/comments/${encodeURIComponent(issueCommentId)}/reactions`
        : `${repoBase}/issues/${issueNumber}/reactions`;

    const res = await ctx.auth.fetchWithAuth(endpoint, {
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
        errorMessage: ctx.auth.redact(msg),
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
}

/**
 * Fetches chronological remote history for a GitHub Issue or PR (including OP, issue comments,
 * and PR inline code review comments when `resourceKind === "pr"` or `issue.pull_request` is set).
 */
export async function fetchGitHubIssuePrHistory(input: {
  auth: GitHubAuthClient;
  apiBaseUrl: string;
  scopeKey: string;
  owner: string;
  repo: string;
  issueNumber: number;
  resourceKind: "issue" | "pr";
  safeLimit: number;
}): Promise<WorldTransportHistoryResult> {
  const { auth, apiBaseUrl, scopeKey, owner, repo, issueNumber, resourceKind, safeLimit } = input;
  const repoBase = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const [issueRes, commentsRes] = await Promise.all([
    auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}`),
    auth.fetchWithAuth(`${repoBase}/issues/${issueNumber}/comments?per_page=${safeLimit}`),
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

  const pushEntry = (
    userObj: unknown,
    eventId: string,
    body: string,
    createdAtRaw: unknown,
  ) => {
    const user = isRecord(userObj) ? userObj : {};
    const authorLogin = typeof user.login === "string" ? user.login : "unknown";
    const authorId = user.id !== undefined && user.id !== null ? String(user.id) : authorLogin;
    const tsMs =
      typeof createdAtRaw === "string" && Number.isFinite(Date.parse(createdAtRaw))
        ? Date.parse(createdAtRaw)
        : Date.now();
    mapped.push({
      id: seqId++,
      scopeKey,
      eventId,
      platform: "github",
      senderId: authorId,
      senderLabel: authorLogin,
      direction: auth.isBotOrSelfUser(user) ? "outbound" : "inbound",
      body,
      createdAtMs: tsMs,
    });
  };

  if (issueRes.ok) {
    const issue = (await issueRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (issue) {
      if (issue.pull_request) isPullRequest = true;
      const title = typeof issue.title === "string" ? issue.title.trim() : "";
      const rawBody = typeof issue.body === "string" ? issue.body.trim() : "";
      const opBody = title && rawBody ? `${title}\n\n${rawBody}` : rawBody || title;
      if (opBody) pushEntry(issue.user, `issue_${issueNumber}`, opBody, issue.created_at);
    }
  }

  if (commentsRes.ok) {
    const comments = (await commentsRes.json().catch(() => null)) as unknown;
    if (Array.isArray(comments)) {
      for (const item of comments) {
        if (!isRecord(item)) continue;
        const eid = item.id !== undefined && item.id !== null ? String(item.id) : `gh_hist_${seqId}`;
        pushEntry(item.user, eid, typeof item.body === "string" ? item.body : "", item.created_at);
      }
    }
  }

  if (isPullRequest) {
    try {
      const reviewRes = await auth.fetchWithAuth(
        `${repoBase}/pulls/${issueNumber}/comments?per_page=${safeLimit}`,
      );
      if (reviewRes.ok) {
        const reviewComments = (await reviewRes.json().catch(() => null)) as unknown;
        if (Array.isArray(reviewComments)) {
          for (const item of reviewComments) {
            if (!isRecord(item)) continue;
            const filePath = typeof item.path === "string" ? item.path : "";
            const line =
              typeof item.line === "number"
                ? item.line
                : typeof item.original_line === "number"
                  ? item.original_line
                  : undefined;
            const body = formatPrReviewCommentBody({
              ...(filePath ? { path: filePath } : {}),
              ...(line !== undefined ? { line } : {}),
              body: typeof item.body === "string" ? item.body : "",
              prNumber: issueNumber,
            });
            const eid =
              item.id !== undefined && item.id !== null
                ? `pr_review_comment:${String(item.id)}`
                : `gh_pr_rev_${seqId}`;
            pushEntry(item.user, eid, body, item.created_at);
          }
        }
      }
    } catch {
      // Best-effort PR review comments merge
    }
  }

  mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const trimmed = mapped.length > safeLimit ? mapped.slice(mapped.length - safeLimit) : mapped;
  return { ok: true, supported: true, source: "remote", messages: trimmed };
}
