/**
 * GitHub Discussions GraphQL Module:
 * - Baseline seeding & incremental polling (with graceful degradation when disabled/403)
 * - Remote chronological Discussion history (`fetchDiscussionHistory`)
 * - Outbound Discussion replies (`sendDiscussionComment` via `addDiscussionComment`)
 * - Q&A answer marking (`markDiscussionCommentAsAnswer`)
 *
 * ZERO imports from `../github-transport.js`.
 */
import {
  buildGitHubScopeKey,
  type WorldHistoryMessage,
} from "../../world-vocabulary.js";
import {
  isRecord,
  type WorldTransportActionResult,
  type WorldTransportHistoryResult,
  type WorldTransportInboundPayload,
  type WorldTransportOutboundResult,
} from "../types.js";
import {
  detectGitHubMention,
  parseIssueNumber,
  pruneSet,
  type GitHubAuthClient,
} from "./github-auth.js";

export interface GitHubDiscussionsContext {
  botId: string;
  auth: GitHubAuthClient;
  seenDiscussionIds: Set<string>;
  seenDiscussionCommentIds: Set<string>;
  discussionNodeIdCache: Map<string, string>;
  discussionsUnavailableByRepo: Map<string, string>;
  isStopped: () => boolean;
  onInbound: (payload: WorldTransportInboundPayload) => void | Promise<void>;
  log?: (line: string) => void;
}

export function isDiscussionsUnavailableError(res: {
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

function markDiscussionsUnavailable(
  ctx: GitHubDiscussionsContext,
  repoFullName: string,
  note: string,
): void {
  const cleanNote = ctx.auth.redact(note);
  if (!ctx.discussionsUnavailableByRepo.has(repoFullName)) {
    ctx.discussionsUnavailableByRepo.set(repoFullName, cleanNote);
    ctx.log?.(`[github:${ctx.botId}] Discussions unavailable for ${repoFullName}: ${cleanNote}`);
  }
}

export async function seedDiscussionsBaseline(
  ctx: GitHubDiscussionsContext,
  owner: string,
  repo: string,
  repoFullName: string,
  signal?: AbortSignal,
): Promise<void> {
  if (ctx.discussionsUnavailableByRepo.has(repoFullName)) return;
  try {
    const gql = await ctx.auth.callGraphQL<{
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
      if (isDiscussionsUnavailableError(gql)) {
        markDiscussionsUnavailable(
          ctx,
          repoFullName,
          `仓库 ${repoFullName} 的 Discussions 不可用或缺少 Discussions 权限（${gql.errorCode ?? gql.httpStatus}：${gql.errorMessage ?? "unavailable"}）`,
        );
      }
      return;
    }

    const repoData = gql.data?.repository;
    if (!repoData || repoData.hasDiscussionsEnabled === false) {
      markDiscussionsUnavailable(
        ctx,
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
        ctx.seenDiscussionIds.add(dId);
        if (num) {
          ctx.discussionNodeIdCache.set(`${owner}/${repo}#${num}`, dId);
        }
      }
      const commentsObj = isRecord(d.comments) ? d.comments : null;
      const cNodes = Array.isArray(commentsObj?.nodes) ? commentsObj!.nodes : [];
      for (const c of cNodes) {
        if (isRecord(c) && typeof c.id === "string" && c.id) {
          ctx.seenDiscussionCommentIds.add(c.id);
        }
      }
    }
    pruneSet(ctx.seenDiscussionIds);
    pruneSet(ctx.seenDiscussionCommentIds);
  } catch {
    // Best-effort baseline Discussions scan — never blocks Issue/PR startup
  }
}

export async function pollRepoDiscussions(
  ctx: GitHubDiscussionsContext,
  owner: string,
  repo: string,
  repoFullName: string,
  signal: AbortSignal,
): Promise<void> {
  if (ctx.discussionsUnavailableByRepo.has(repoFullName)) return;
  try {
    const gql = await ctx.auth.callGraphQL<{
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
      if (isDiscussionsUnavailableError(gql)) {
        markDiscussionsUnavailable(
          ctx,
          repoFullName,
          `仓库 ${repoFullName} 的 Discussions 不可用或缺少 Discussions 权限（${gql.errorCode ?? gql.httpStatus}：${gql.errorMessage ?? "unavailable"}）`,
        );
      }
      return;
    }

    const repoData = gql.data?.repository;
    if (!repoData || repoData.hasDiscussionsEnabled === false) {
      markDiscussionsUnavailable(
        ctx,
        repoFullName,
        `仓库 ${repoFullName} 未启用 GitHub Discussions，已自动跳过 Discussions 轮询。`,
      );
      return;
    }

    const selfSlug = ctx.auth.getSelfSlug() ?? undefined;
    const discussions = Array.isArray(repoData.discussions?.nodes)
      ? [...repoData.discussions!.nodes!].reverse()
      : [];
    for (const d of discussions) {
      if (ctx.isStopped() || signal.aborted) break;
      if (!isRecord(d)) continue;
      const dId = typeof d.id === "string" ? d.id : "";
      const num = parseIssueNumber(d.number);
      if (!dId || !num) continue;
      ctx.discussionNodeIdCache.set(`${owner}/${repo}#${num}`, dId);

      const title = typeof d.title === "string" ? d.title : "";
      const scopeKey = buildGitHubScopeKey({
        botId: ctx.botId,
        owner,
        repo,
        resourceKind: "discussion",
        number: num,
      });

      if (!ctx.seenDiscussionIds.has(dId)) {
        ctx.seenDiscussionIds.add(dId);
        pruneSet(ctx.seenDiscussionIds);
        if (!ctx.auth.isBotOrSelfUser(d.author)) {
          const author = isRecord(d.author) ? d.author : {};
          const authorLogin = typeof author.login === "string" ? author.login : "unknown";
          const rawBody = typeof d.body === "string" ? d.body : "";
          const combinedBody = rawBody || title;
          const mentioned = detectGitHubMention(`${title}\n${rawBody}`, selfSlug);
          await ctx.onInbound({
            platform: "github",
            botId: ctx.botId,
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
        if (ctx.isStopped() || signal.aborted) break;
        if (!isRecord(c) || typeof c.id !== "string" || !c.id) continue;
        const cId = c.id;
        if (ctx.seenDiscussionCommentIds.has(cId)) continue;
        ctx.seenDiscussionCommentIds.add(cId);
        pruneSet(ctx.seenDiscussionCommentIds);

        if (ctx.auth.isBotOrSelfUser(c.author)) continue;
        const author = isRecord(c.author) ? c.author : {};
        const authorLogin = typeof author.login === "string" ? author.login : "unknown";
        const bodyText = typeof c.body === "string" ? c.body : "";
        const mentioned = detectGitHubMention(bodyText, selfSlug);

        await ctx.onInbound({
          platform: "github",
          botId: ctx.botId,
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
            createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date().toISOString(),
          },
        });
      }
    }
  } catch {
    // Non-fatal: Discussions GraphQL failure must NEVER interrupt Issue/PR polling
  }
}

export async function resolveDiscussionNodeId(
  ctx: Pick<GitHubDiscussionsContext, "auth" | "discussionNodeIdCache">,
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
  const cached = ctx.discussionNodeIdCache.get(cacheKey);
  if (cached) return { ok: true, nodeId: cached };

  const gql = await ctx.auth.callGraphQL<{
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
  ctx.discussionNodeIdCache.set(cacheKey, nodeId);
  return { ok: true, nodeId };
}

export async function sendDiscussionComment(
  ctx: Pick<
    GitHubDiscussionsContext,
    "auth" | "discussionNodeIdCache" | "seenDiscussionCommentIds"
  >,
  owner: string,
  repo: string,
  discussionNumber: number,
  text: string,
  metadata?: Record<string, unknown>,
): Promise<WorldTransportOutboundResult> {
  const resolved = await resolveDiscussionNodeId(ctx, owner, repo, discussionNumber, metadata);
  if (!resolved.ok || !resolved.nodeId) {
    return {
      ok: false,
      errorCode: resolved.errorCode ?? "discussion_resolve_failed",
      errorMessage: resolved.errorMessage ?? "无法解析 Discussion 节点 ID。",
    };
  }
  const replyToId =
    typeof metadata?.replyToId === "string" && metadata.replyToId.trim() !== ""
      ? metadata.replyToId.trim()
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
  const gql = await ctx.auth.callGraphQL<{
    addDiscussionComment?: {
      comment?: { id?: string; url?: string } | null;
    } | null;
  }>(mutation, {
    discussionId: resolved.nodeId,
    body: text,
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
  ctx.seenDiscussionCommentIds.add(remoteMessageId);
  pruneSet(ctx.seenDiscussionCommentIds);
  return { ok: true, remoteMessageId };
}

export async function fetchDiscussionHistory(
  ctx: Pick<GitHubDiscussionsContext, "auth" | "discussionNodeIdCache">,
  scopeKey: string,
  owner: string,
  repo: string,
  discussionNumber: number,
  safeLimit: number,
): Promise<WorldTransportHistoryResult> {
  const gql = await ctx.auth.callGraphQL<{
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
    { owner, repo, number: discussionNumber, limit: safeLimit },
  );

  if (!gql.ok) {
    return {
      ok: false,
      supported: true,
      source: "none",
      messages: [],
      errorCode: gql.errorCode ?? `github_discussion_history_${gql.httpStatus}`,
      notice: `拉取 GitHub Discussion #${discussionNumber} 历史失败：${gql.errorMessage ?? `HTTP ${gql.httpStatus}`}`,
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
      notice: `未找到仓库 ${owner}/${repo} 的 Discussion #${discussionNumber}。`,
    };
  }
  if (typeof disc.id === "string" && disc.id) {
    ctx.discussionNodeIdCache.set(`${owner}/${repo}#${discussionNumber}`, disc.id);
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
      scopeKey,
      eventId: typeof disc.id === "string" && disc.id ? disc.id : `discussion_${discussionNumber}`,
      platform: "github",
      senderId: opLogin,
      senderLabel: opLogin,
      direction: ctx.auth.isBotOrSelfUser(opAuthor) ? "outbound" : "inbound",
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
      scopeKey,
      eventId: typeof item.id === "string" && item.id ? item.id : `gh_disc_hist_${seqId}`,
      platform: "github",
      senderId: login,
      senderLabel: login,
      direction: ctx.auth.isBotOrSelfUser(author) ? "outbound" : "inbound",
      body: `${answerPrefix}${typeof item.body === "string" ? item.body : ""}`,
      createdAtMs: tsMs,
    });
  }

  mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const trimmed = mapped.length > safeLimit ? mapped.slice(mapped.length - safeLimit) : mapped;
  return { ok: true, supported: true, source: "remote", messages: trimmed };
}

export async function markDiscussionCommentAsAnswer(
  ctx: Pick<GitHubDiscussionsContext, "auth">,
  req: { action: string; args?: Record<string, unknown>; eventId?: string },
): Promise<WorldTransportActionResult> {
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
  const gql = await ctx.auth.callGraphQL<{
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
    const isCategory = /answerable|category|cannot be marked|not support answers/i.test(msg);
    return {
      ok: false,
      action: req.action,
      errorCode: isPerm
        ? "permission_denied"
        : isCategory
          ? "discussion_not_answerable"
          : (gql.errorCode ?? `github_discussion_answer_${gql.httpStatus}`),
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
