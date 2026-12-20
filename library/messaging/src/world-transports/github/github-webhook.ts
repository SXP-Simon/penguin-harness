/**
 * GitHub Real-Time Webhook Verification, Bounded Delivery Idempotency Cache & Event Normalization.
 *
 * Responsibilities:
 * - Constant-time HMAC-SHA256 `X-Hub-Signature-256` verification (`verifyGitHubWebhookSignature`)
 * - Bounded `X-GitHub-Delivery` idempotency cache (max 2,000 entries) (`GitHubWebhookDeliveryCache`)
 * - Event normalization (`normalizeGitHubWebhookEvent`) for `ping`, `issues`, `issue_comment`,
 *   `pull_request`, `pull_request_review_comment`, `discussion`, and `discussion_comment`
 *   with bot self-event filtering and canonical 3-resource `scopeKey` generation.
 *
 * ZERO imports from `../github-transport.js`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  buildGitHubScopeKey,
  type WorldGitHubResourceKind,
} from "../../world-vocabulary.js";
import { isRecord, type WorldTransportInboundPayload } from "../types.js";
import {
  detectGitHubMention,
  formatPrReviewCommentBody,
  GITHUB_MAX_DIFF_HUNK_CHARS,
  parseIssueNumber,
  parseRepoSlug,
} from "./github-auth.js";

const DEFAULT_DELIVERY_CACHE_MAX = 2_000;

/**
 * Verifies GitHub's `X-Hub-Signature-256` header against the exact raw request body bytes
 * using `HMAC-SHA256` + `crypto.timingSafeEqual`.
 *
 * Strictly requires the `sha256=` prefix, valid 64-char hex digest, and equal buffer lengths.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || typeof signatureHeader !== "string") return false;
  if (!signatureHeader.startsWith("sha256=")) return false;
  const providedHex = signatureHeader.slice("sha256=".length);
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) return false;

  const expectedBuf = createHmac("sha256", secret).update(rawBody).digest();
  const providedBuf = Buffer.from(providedHex, "hex");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Bounded insertion-ordered idempotency cache for GitHub `X-GitHub-Delivery` UUIDs.
 */
export class GitHubWebhookDeliveryCache {
  private readonly seen = new Set<string>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_DELIVERY_CACHE_MAX) {
    this.maxEntries = Math.max(10, Math.floor(maxEntries));
  }

  get size(): number {
    return this.seen.size;
  }

  has(deliveryId: string): boolean {
    const trimmed = deliveryId.trim();
    return trimmed !== "" && this.seen.has(trimmed);
  }

  /**
   * Records `deliveryId` if unseen. Returns `{ duplicate: true }` if already seen.
   */
  checkAndRecord(deliveryId?: string): { duplicate: boolean; deliveryId?: string } {
    const trimmed = typeof deliveryId === "string" ? deliveryId.trim() : "";
    if (!trimmed) return { duplicate: false };
    if (this.seen.has(trimmed)) {
      return { duplicate: true, deliveryId: trimmed };
    }
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.add(trimmed);
    return { duplicate: false, deliveryId: trimmed };
  }

  clear(): void {
    this.seen.clear();
  }
}

export type GitHubWebhookNormalizeResult =
  | { kind: "ping"; zen?: string; hookId?: number }
  | { kind: "ignored"; reason: string }
  | { kind: "inbound"; payload: WorldTransportInboundPayload };

function isWebhookBotOrSelfUser(user: unknown, botLogin?: string): boolean {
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
  if (login.endsWith("[bot]")) return true;
  if (botLogin?.trim()) {
    const target = botLogin.trim().toLowerCase().replace(/\[bot\]$/, "");
    if (login === target || login === `${target}[bot]`) return true;
  }
  return false;
}

function extractWebhookRepo(payload: Record<string, unknown>): { owner: string; repo: string } | null {
  const repoObj = isRecord(payload.repository) ? payload.repository : null;
  if (!repoObj) return null;
  if (typeof repoObj.full_name === "string") {
    const parsed = parseRepoSlug(repoObj.full_name);
    if (parsed) return { owner: parsed.owner, repo: parsed.repo };
  }
  const ownerObj = isRecord(repoObj.owner) ? repoObj.owner : null;
  const owner = typeof ownerObj?.login === "string" ? ownerObj.login.trim() : "";
  const repo = typeof repoObj.name === "string" ? repoObj.name.trim() : "";
  if (!owner || !repo) return null;
  return { owner, repo };
}

function extractAuthorInfo(user: unknown): { authorLogin: string; authorId: string } {
  const rec = isRecord(user) ? user : {};
  const authorLogin = typeof rec.login === "string" && rec.login.trim() ? rec.login.trim() : "unknown";
  const authorId = rec.id !== undefined && rec.id !== null ? String(rec.id) : authorLogin;
  return { authorLogin, authorId };
}

/**
 * Normalizes a real GitHub Webhook event payload into a canonical `WorldTransportInboundPayload`
 * (or `ping` / `ignored`), filtering bot self-events to prevent loops and preserving
 * PR inline review comment `path`, `line`, and `diff_hunk` plus canonical 3-resource `scopeKey`.
 */
export function normalizeGitHubWebhookEvent(args: {
  eventName: string;
  deliveryId?: string;
  payload: Record<string, unknown>;
  botId: string;
  botLogin?: string;
}): GitHubWebhookNormalizeResult {
  const eventName = args.eventName.trim().toLowerCase();
  const payload = args.payload;
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  const botLoginSlug = args.botLogin?.trim().replace(/\[bot\]$/i, "") || undefined;

  if (eventName === "ping") {
    const zen = typeof payload.zen === "string" ? payload.zen : undefined;
    const hookId = typeof payload.hook_id === "number" ? payload.hook_id : undefined;
    return {
      kind: "ping",
      ...(zen ? { zen } : {}),
      ...(hookId !== undefined ? { hookId } : {}),
    };
  }

  const repoInfo = extractWebhookRepo(payload);
  if (!repoInfo) {
    return { kind: "ignored", reason: "missing_repository" };
  }
  const { owner, repo } = repoInfo;

  if (eventName === "issue_comment") {
    if (action && action !== "created") {
      return { kind: "ignored", reason: `ignored_action:issue_comment:${action}` };
    }
    const comment = isRecord(payload.comment) ? payload.comment : null;
    const issue = isRecord(payload.issue) ? payload.issue : null;
    const issueNumber = parseIssueNumber(issue?.number);
    if (!comment || !issue || !issueNumber) {
      return { kind: "ignored", reason: "invalid_issue_comment_payload" };
    }
    const actor = comment.user ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const isPullRequest = Boolean(issue.pull_request);
    const resourceKind: WorldGitHubResourceKind = isPullRequest ? "pr" : "issue";
    const bodyText = typeof comment.body === "string" ? comment.body : "";
    const commentId =
      comment.id !== undefined && comment.id !== null
        ? String(comment.id)
        : (args.deliveryId ?? `wh_ic_${Date.now()}`);
    const scopeKey = buildGitHubScopeKey({
      botId: args.botId,
      owner,
      repo,
      resourceKind,
      number: issueNumber,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
        scopeKey,
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: issueNumber,
          resourceKind,
          isPullRequest,
          issueTitle: typeof issue.title === "string" ? issue.title : "",
          commentId,
          authorLogin,
          authorId,
          body: bodyText,
          mentioned: detectGitHubMention(bodyText, botLoginSlug),
          url: typeof comment.html_url === "string" ? comment.html_url : "",
          createdAt:
            typeof comment.created_at === "string" ? comment.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  if (eventName === "issues") {
    if (action && action !== "opened" && action !== "reopened") {
      return { kind: "ignored", reason: `ignored_action:issues:${action}` };
    }
    const issue = isRecord(payload.issue) ? payload.issue : null;
    const issueNumber = parseIssueNumber(issue?.number);
    if (!issue || !issueNumber) {
      return { kind: "ignored", reason: "invalid_issues_payload" };
    }
    const actor = issue.user ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const title = typeof issue.title === "string" ? issue.title : "";
    const rawBody = typeof issue.body === "string" ? issue.body : "";
    const combinedBody = rawBody || title;
    const issueId =
      issue.id !== undefined && issue.id !== null ? String(issue.id) : `num_${issueNumber}`;
    const scopeKey = buildGitHubScopeKey({
      botId: args.botId,
      owner,
      repo,
      resourceKind: "issue",
      number: issueNumber,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
        scopeKey,
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: issueNumber,
          resourceKind: "issue",
          isPullRequest: false,
          issueTitle: title,
          commentId: `issue_${issueId}`,
          authorLogin,
          authorId,
          body: combinedBody,
          mentioned: detectGitHubMention(`${title}\n${rawBody}`, botLoginSlug),
          url: typeof issue.html_url === "string" ? issue.html_url : "",
          createdAt:
            typeof issue.created_at === "string" ? issue.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  if (eventName === "pull_request") {
    if (action && action !== "opened" && action !== "reopened" && action !== "ready_for_review") {
      return { kind: "ignored", reason: `ignored_action:pull_request:${action}` };
    }
    const pr = isRecord(payload.pull_request) ? payload.pull_request : null;
    const prNumber = parseIssueNumber(pr?.number ?? payload.number);
    if (!pr || !prNumber) {
      return { kind: "ignored", reason: "invalid_pull_request_payload" };
    }
    const actor = pr.user ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const title = typeof pr.title === "string" ? pr.title : "";
    const rawBody = typeof pr.body === "string" ? pr.body : "";
    const combinedBody = rawBody || title;
    const prId = pr.id !== undefined && pr.id !== null ? String(pr.id) : `num_${prNumber}`;
    const scopeKey = buildGitHubScopeKey({
      botId: args.botId,
      owner,
      repo,
      resourceKind: "pr",
      number: prNumber,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
        scopeKey,
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: prNumber,
          prNumber,
          resourceKind: "pr",
          isPullRequest: true,
          issueTitle: title,
          commentId: `pr_${prId}`,
          authorLogin,
          authorId,
          body: combinedBody,
          mentioned: detectGitHubMention(`${title}\n${rawBody}`, botLoginSlug),
          url: typeof pr.html_url === "string" ? pr.html_url : "",
          createdAt: typeof pr.created_at === "string" ? pr.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  if (eventName === "pull_request_review_comment") {
    if (action && action !== "created") {
      return { kind: "ignored", reason: `ignored_action:pull_request_review_comment:${action}` };
    }
    const comment = isRecord(payload.comment) ? payload.comment : null;
    const pr = isRecord(payload.pull_request) ? payload.pull_request : null;
    const prNumber = parseIssueNumber(pr?.number ?? payload.number);
    if (!comment || !prNumber) {
      return { kind: "ignored", reason: "invalid_pr_review_comment_payload" };
    }
    const actor = comment.user ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const reviewCommentId =
      comment.id !== undefined && comment.id !== null
        ? String(comment.id)
        : (args.deliveryId ?? `wh_prc_${Date.now()}`);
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
      botId: args.botId,
      owner,
      repo,
      resourceKind: "pr",
      number: prNumber,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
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
          issueTitle: typeof pr?.title === "string" ? pr.title : "",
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
          mentioned: detectGitHubMention(rawBody, botLoginSlug),
          url: typeof comment.html_url === "string" ? comment.html_url : "",
          createdAt:
            typeof comment.created_at === "string" ? comment.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  if (eventName === "discussion") {
    if (action && action !== "created") {
      return { kind: "ignored", reason: `ignored_action:discussion:${action}` };
    }
    const disc = isRecord(payload.discussion) ? payload.discussion : null;
    const num = parseIssueNumber(disc?.number);
    if (!disc || !num) {
      return { kind: "ignored", reason: "invalid_discussion_payload" };
    }
    const actor = disc.user ?? disc.author ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const discId =
      typeof disc.node_id === "string" && disc.node_id.trim()
        ? disc.node_id.trim()
        : disc.id !== undefined && disc.id !== null
          ? String(disc.id)
          : `discussion_${num}`;
    const title = typeof disc.title === "string" ? disc.title : "";
    const rawBody = typeof disc.body === "string" ? disc.body : "";
    const combinedBody = rawBody || title;
    const scopeKey = buildGitHubScopeKey({
      botId: args.botId,
      owner,
      repo,
      resourceKind: "discussion",
      number: num,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
        scopeKey,
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: num,
          discussionNumber: num,
          discussionId: discId,
          resourceKind: "discussion",
          isPullRequest: false,
          isDiscussion: true,
          issueTitle: title,
          title,
          commentId: discId,
          authorLogin,
          authorId,
          body: combinedBody,
          text: combinedBody,
          mentioned: detectGitHubMention(`${title}\n${rawBody}`, botLoginSlug),
          url: typeof disc.html_url === "string" ? disc.html_url : "",
          createdAt:
            typeof disc.created_at === "string" ? disc.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  if (eventName === "discussion_comment") {
    if (action && action !== "created") {
      return { kind: "ignored", reason: `ignored_action:discussion_comment:${action}` };
    }
    const disc = isRecord(payload.discussion) ? payload.discussion : null;
    const comment = isRecord(payload.comment) ? payload.comment : null;
    const num = parseIssueNumber(disc?.number);
    if (!disc || !comment || !num) {
      return { kind: "ignored", reason: "invalid_discussion_comment_payload" };
    }
    const actor = comment.user ?? comment.author ?? payload.sender;
    if (isWebhookBotOrSelfUser(actor, args.botLogin)) {
      return { kind: "ignored", reason: "bot_self_event" };
    }
    const { authorLogin, authorId } = extractAuthorInfo(actor);
    const discId =
      typeof disc.node_id === "string" && disc.node_id.trim()
        ? disc.node_id.trim()
        : disc.id !== undefined && disc.id !== null
          ? String(disc.id)
          : `discussion_${num}`;
    const commentNodeId =
      typeof comment.node_id === "string" && comment.node_id.trim()
        ? comment.node_id.trim()
        : comment.id !== undefined && comment.id !== null
          ? String(comment.id)
          : (args.deliveryId ?? `wh_dc_${Date.now()}`);
    const title = typeof disc.title === "string" ? disc.title : "";
    const bodyText = typeof comment.body === "string" ? comment.body : "";
    const scopeKey = buildGitHubScopeKey({
      botId: args.botId,
      owner,
      repo,
      resourceKind: "discussion",
      number: num,
    });
    return {
      kind: "inbound",
      payload: {
        platform: "github",
        botId: args.botId,
        scopeKey,
        chatLabel: `${owner}/${repo}`,
        frame: {
          owner,
          repo,
          number: num,
          discussionNumber: num,
          discussionId: discId,
          discussionCommentId: commentNodeId,
          resourceKind: "discussion",
          isPullRequest: false,
          isDiscussion: true,
          issueTitle: title,
          title,
          commentId: commentNodeId,
          authorLogin,
          authorId,
          body: bodyText,
          text: bodyText,
          mentioned: detectGitHubMention(bodyText, botLoginSlug),
          url: typeof comment.html_url === "string" ? comment.html_url : "",
          createdAt:
            typeof comment.created_at === "string" ? comment.created_at : new Date().toISOString(),
          webhookEvent: eventName,
          ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
        },
      },
    };
  }

  return { kind: "ignored", reason: `unsupported_event:${eventName}` };
}
