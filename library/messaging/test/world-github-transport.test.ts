import { createHmac, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PLATFORM_MANIFESTS,
  PLATFORM_SETUP_GUIDES,
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
} from "../src/world-capabilities.js";
import {
  GitHubWebhookDeliveryCache,
  GitHubWorldTransport,
  normalizeGitHubWebhookEvent,
  parseGitHubRepoTarget,
  parseGitHubTarget,
  verifyGitHubWebhookSignature,
  type GitHubActionResult,
  type WorldTransportInboundPayload,
} from "../src/world-transports/index.js";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface MockReviewComment {
  id: number;
  pull_request_url: string;
  html_url: string;
  path: string;
  line?: number;
  original_line?: number;
  diff_hunk: string;
  body: string;
  user: { id: number; login: string; type: "User" | "Bot" };
  created_at: string;
  updated_at: string;
}

interface MockIssueComment {
  id: number;
  issue_url: string;
  html_url: string;
  body: string;
  user: { id: number; login: string; type: "User" | "Bot" };
  created_at: string;
  updated_at: string;
}

interface MockDiscussionComment {
  id: string;
  body: string;
  url: string;
  createdAt: string;
  isAnswer?: boolean;
  author: { login: string; __typename: "User" | "Bot" };
}

interface MockDiscussion {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  author: { login: string; __typename: "User" | "Bot" };
  comments: MockDiscussionComment[];
}

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

class LocalMockGitHubGateway {
  private server: http.Server | null = null;
  baseUrl = "";

  readonly appId = "123456";
  readonly installationId = "987654";
  readonly appSlug = "penguin-maintainer";
  readonly installToken = ["ghs", "MockInstallTokenSecret1234567890"].join("_");

  readonly requests: RecordedRequest[] = [];
  reviewComment304Count = 0;
  graphqlPollCalls = 0;

  issueComments: MockIssueComment[] = [];
  reviewComments: MockReviewComment[] = [];
  issues = new Map<
    number,
    {
      id: number;
      number: number;
      title: string;
      body: string;
      state: string;
      state_reason?: string;
      isPullRequest: boolean;
      labels: string[];
      assignees: string[];
      headSha?: string;
      created_at: string;
      user: { id: number; login: string; type: "User" | "Bot" };
    }
  >();

  prFiles = new Map<
    number,
    Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      changes: number;
      patch?: string;
    }>
  >();

  checkRunsBySha = new Map<
    string,
    Array<{ name: string; status: string; conclusion: string | null; html_url: string }>
  >();
  statusesBySha = new Map<
    string,
    {
      state: string;
      statuses: Array<{ context: string; state: string; description: string; target_url: string }>;
    }
  >();

  mergeBehavior:
    | { mode: "ok"; sha?: string; message?: string }
    | { mode: "403"; message?: string }
    | { mode: "405"; message?: string }
    | { mode: "409"; message?: string } = { mode: "ok", sha: "merged_sha_999" };

  discussionsMode: "ok" | "disabled" | "http_403" | "graphql_forbidden" = "ok";
  discussionAnswerBehavior: "ok" | "forbidden" | "not_answerable" = "ok";
  discussions: MockDiscussion[] = [];

  private nextId = 5000;
  private reviewCommentRev = 1;
  private issueCommentRev = 1;

  bumpReviewCommentRev(): void {
    this.reviewCommentRev++;
  }

  bumpIssueCommentRev(): void {
    this.issueCommentRev++;
  }

  nextNumericId(): number {
    return this.nextId++;
  }

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = url.pathname;

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rawText = Buffer.concat(chunks).toString("utf8");
      const body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      this.requests.push({ method, path: pathname, body });

      const json = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };

      // GitHub App identity & Installation Token
      if (method === "GET" && pathname === "/app") {
        return json(200, { id: Number(this.appId), slug: this.appSlug, name: "Penguin Maintainer" });
      }
      if (method === "POST" && pathname === `/app/installations/${this.installationId}/access_tokens`) {
        return json(201, {
          token: this.installToken,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }

      // GraphQL endpoint
      if (method === "POST" && pathname === "/graphql") {
        const query = typeof body?.query === "string" ? body.query : "";
        const vars = (body?.variables ?? {}) as Record<string, unknown>;

        if (query.includes("PollRepoDiscussions") || query.includes("SeedRepoDiscussions")) {
          this.graphqlPollCalls++;
          if (this.discussionsMode === "http_403") {
            return json(403, { message: "Resource not accessible by integration" });
          }
          if (this.discussionsMode === "graphql_forbidden") {
            return json(200, {
              data: null,
              errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration (Discussions)" }],
            });
          }
          if (this.discussionsMode === "disabled") {
            return json(200, {
              data: {
                repository: {
                  hasDiscussionsEnabled: false,
                  discussions: { nodes: [] },
                },
              },
            });
          }
          return json(200, {
            data: {
              repository: {
                hasDiscussionsEnabled: true,
                discussions: {
                  nodes: this.discussions.map((d) => ({
                    ...d,
                    comments: { nodes: d.comments },
                  })),
                },
              },
            },
          });
        }

        if (query.includes("GetDiscussionHistory")) {
          const num = Number(vars.number);
          const found = this.discussions.find((d) => d.number === num) ?? null;
          return json(200, {
            data: {
              repository: {
                discussion: found
                  ? {
                      ...found,
                      comments: { nodes: found.comments },
                    }
                  : null,
              },
            },
          });
        }

        if (query.includes("ResolveDiscussionNodeId")) {
          const num = Number(vars.number);
          const found = this.discussions.find((d) => d.number === num) ?? null;
          return json(200, {
            data: {
              repository: {
                discussion: found ? { id: found.id } : null,
              },
            },
          });
        }

        if (query.includes("addDiscussionComment")) {
          const discId = String(vars.discussionId ?? "");
          const disc = this.discussions.find((d) => d.id === discId);
          if (!disc) {
            return json(200, {
              data: null,
              errors: [{ type: "NOT_FOUND", message: "Discussion not found" }],
            });
          }
          const commentId = `DC_kwDO_${this.nextNumericId()}`;
          const newComment: MockDiscussionComment = {
            id: commentId,
            body: String(vars.body ?? ""),
            url: `${disc.url}#discussioncomment-${commentId}`,
            createdAt: new Date().toISOString(),
            author: { login: `${this.appSlug}[bot]`, __typename: "Bot" },
          };
          disc.comments.push(newComment);
          return json(200, {
            data: {
              addDiscussionComment: {
                comment: { id: commentId, url: newComment.url },
              },
            },
          });
        }

        if (query.includes("markDiscussionCommentAsAnswer")) {
          if (this.discussionAnswerBehavior === "forbidden") {
            return json(200, {
              data: null,
              errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
            });
          }
          if (this.discussionAnswerBehavior === "not_answerable") {
            return json(200, {
              data: null,
              errors: [
                {
                  type: "UNPROCESSABLE",
                  message: "Discussion category does not support answers (not answerable)",
                },
              ],
            });
          }
          const cid = String(vars.id ?? "");
          const disc = this.discussions.find((d) => d.comments.some((c) => c.id === cid));
          if (disc) {
            for (const c of disc.comments) {
              if (c.id === cid) c.isAnswer = true;
            }
          }
          return json(200, {
            data: {
              markDiscussionCommentAsAnswer: {
                discussion: {
                  id: disc?.id ?? "D_kwDO_1",
                  number: disc?.number ?? 1,
                  url: disc?.url ?? "https://github.com/acme/demo/discussions/1",
                  isAnswered: true,
                },
              },
            },
          });
        }

        return json(400, { message: "Unknown GraphQL operation" });
      }

      // Repo issues comments polling
      const issueCommentsListMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments$/.exec(pathname);
      if (method === "GET" && issueCommentsListMatch) {
        const etag = `"ic-v${this.issueCommentRev}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        return json(200, this.issueComments, { etag });
      }

      // Repo PR inline review comments polling
      const prReviewListMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/comments$/.exec(pathname);
      if (method === "GET" && prReviewListMatch) {
        const etag = `"rc-v${this.reviewCommentRev}"`;
        if (req.headers["if-none-match"] === etag) {
          this.reviewComment304Count++;
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        // Return newest-first like direction=desc
        return json(200, [...this.reviewComments].reverse(), { etag });
      }

      // PR inline review comment reply: POST /repos/:o/:r/pulls/:num/comments/:cid/replies
      const prReplyMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(
        pathname,
      );
      if (method === "POST" && prReplyMatch) {
        const prNum = Number(prReplyMatch[3]);
        const newId = this.nextNumericId();
        const created: MockReviewComment = {
          id: newId,
          pull_request_url: `https://api.github.com/repos/${prReplyMatch[1]}/${prReplyMatch[2]}/pulls/${prNum}`,
          html_url: `https://github.com/${prReplyMatch[1]}/${prReplyMatch[2]}/pull/${prNum}#discussion_r${newId}`,
          path: "src/app.ts",
          line: 42,
          diff_hunk: "@@ -40,3 +40,3 @@",
          body: String(body?.body ?? ""),
          user: { id: 999, login: `${this.appSlug}[bot]`, type: "Bot" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        this.reviewComments.push(created);
        this.bumpReviewCommentRev();
        return json(201, created);
      }

      // Per-PR inline review comments list (for fetchHistory)
      const perPrReviewListMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments$/.exec(
        pathname,
      );
      if (method === "GET" && perPrReviewListMatch) {
        const prNum = Number(perPrReviewListMatch[3]);
        const matching = this.reviewComments.filter((c) =>
          c.pull_request_url.endsWith(`/pulls/${prNum}`),
        );
        return json(200, matching);
      }

      // PR files
      const prFilesMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/files$/.exec(pathname);
      if (method === "GET" && prFilesMatch) {
        const prNum = Number(prFilesMatch[3]);
        return json(200, this.prFiles.get(prNum) ?? []);
      }

      // PR detail (for head.sha)
      const prDetailMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(pathname);
      if (method === "GET" && prDetailMatch) {
        const prNum = Number(prDetailMatch[3]);
        const item = this.issues.get(prNum);
        if (!item) return json(404, { message: "Not Found" });
        return json(200, {
          number: prNum,
          title: item.title,
          state: item.state,
          head: { sha: item.headSha ?? "sha_default_1234" },
        });
      }

      // Commit check-runs
      const checkRunsMatch = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/check-runs$/.exec(
        pathname,
      );
      if (method === "GET" && checkRunsMatch) {
        const sha = decodeURIComponent(checkRunsMatch[3]!);
        const runs = this.checkRunsBySha.get(sha) ?? [];
        return json(200, { total_count: runs.length, check_runs: runs });
      }

      // Commit combined status
      const commitStatusMatch = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/status$/.exec(
        pathname,
      );
      if (method === "GET" && commitStatusMatch) {
        const sha = decodeURIComponent(commitStatusMatch[3]!);
        const st = this.statusesBySha.get(sha) ?? { state: "pending", statuses: [] };
        return json(200, st);
      }

      // PR review submit
      const prReviewSubmitMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(
        pathname,
      );
      if (method === "POST" && prReviewSubmitMatch) {
        const prNum = Number(prReviewSubmitMatch[3]);
        return json(200, {
          id: this.nextNumericId(),
          state: String(body?.event ?? "COMMENTED"),
          body: String(body?.body ?? ""),
          html_url: `https://github.com/${prReviewSubmitMatch[1]}/${prReviewSubmitMatch[2]}/pull/${prNum}#pullrequestreview-1`,
        });
      }

      // PR requested reviewers
      const prReviewersMatch =
        /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/requested_reviewers$/.exec(pathname);
      if (method === "POST" && prReviewersMatch) {
        const reviewers = Array.isArray(body?.reviewers) ? body.reviewers : [];
        return json(201, {
          requested_reviewers: reviewers.map((login) => ({ login: String(login) })),
        });
      }

      // PR merge
      const prMergeMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(pathname);
      if (method === "PUT" && prMergeMatch) {
        if (this.mergeBehavior.mode === "403") {
          return json(403, {
            message:
              this.mergeBehavior.message ??
              `Resource not accessible by integration (${this.installToken})`,
          });
        }
        if (this.mergeBehavior.mode === "405") {
          return json(405, {
            message: this.mergeBehavior.message ?? "Pull Request is not mergeable",
          });
        }
        if (this.mergeBehavior.mode === "409") {
          return json(409, {
            message: this.mergeBehavior.message ?? "Head branch was modified (SHA mismatch)",
          });
        }
        return json(200, {
          sha: this.mergeBehavior.sha ?? "merged_sha_999",
          merged: true,
          message: this.mergeBehavior.message ?? "Pull Request successfully merged",
        });
      }

      // Repo issues list / create
      const issuesListMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(pathname);
      if (method === "GET" && issuesListMatch) {
        const list = [...this.issues.values()].map((i) => ({
          id: i.id,
          number: i.number,
          title: i.title,
          body: i.body,
          state: i.state,
          html_url: `https://github.com/${issuesListMatch[1]}/${issuesListMatch[2]}/issues/${i.number}`,
          created_at: i.created_at,
          user: i.user,
          ...(i.isPullRequest ? { pull_request: { url: "..." } } : {}),
        }));
        return json(200, list, { etag: `"issues-v${list.length}"` });
      }
      if (method === "POST" && issuesListMatch) {
        const num = Math.max(100, ...[...this.issues.keys(), 99]) + 1;
        const created = {
          id: this.nextNumericId(),
          number: num,
          title: String(body?.title ?? ""),
          body: String(body?.body ?? ""),
          state: "open",
          isPullRequest: false,
          labels: Array.isArray(body?.labels) ? body.labels.map(String) : [],
          assignees: Array.isArray(body?.assignees) ? body.assignees.map(String) : [],
          created_at: new Date().toISOString(),
          user: { id: 999, login: `${this.appSlug}[bot]`, type: "Bot" as const },
        };
        this.issues.set(num, created);
        return json(201, {
          id: created.id,
          number: created.number,
          title: created.title,
          body: created.body,
          state: created.state,
          html_url: `https://github.com/${issuesListMatch[1]}/${issuesListMatch[2]}/issues/${num}`,
        });
      }

      // Single issue get / patch
      const singleIssueMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(pathname);
      if (method === "GET" && singleIssueMatch) {
        const num = Number(singleIssueMatch[3]);
        const i = this.issues.get(num);
        if (!i) return json(404, { message: "Not Found" });
        return json(200, {
          id: i.id,
          number: i.number,
          title: i.title,
          body: i.body,
          state: i.state,
          labels: i.labels.map((name) => ({ name })),
          assignees: i.assignees.map((login) => ({ login })),
          user: i.user,
          comments: this.issueComments.filter((c) => c.issue_url.endsWith(`/issues/${num}`)).length,
          html_url: `https://github.com/${singleIssueMatch[1]}/${singleIssueMatch[2]}/${i.isPullRequest ? "pull" : "issues"}/${num}`,
          created_at: i.created_at,
          ...(i.isPullRequest ? { pull_request: { url: "..." } } : {}),
        });
      }
      if (method === "PATCH" && singleIssueMatch) {
        const num = Number(singleIssueMatch[3]);
        const i = this.issues.get(num);
        if (!i) return json(404, { message: "Not Found" });
        if (typeof body?.state === "string") i.state = body.state;
        if (typeof body?.state_reason === "string") i.state_reason = body.state_reason;
        if (Array.isArray(body?.assignees)) i.assignees = body.assignees.map(String);
        return json(200, {
          id: i.id,
          number: i.number,
          state: i.state,
          ...(i.state_reason ? { state_reason: i.state_reason } : {}),
          assignees: i.assignees.map((login) => ({ login })),
          html_url: `https://github.com/${singleIssueMatch[1]}/${singleIssueMatch[2]}/issues/${num}`,
        });
      }

      // Issue comments get / post
      const perIssueCommentsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(
        pathname,
      );
      if (method === "GET" && perIssueCommentsMatch) {
        const num = Number(perIssueCommentsMatch[3]);
        return json(
          200,
          this.issueComments.filter((c) => c.issue_url.endsWith(`/issues/${num}`)),
        );
      }
      if (method === "POST" && perIssueCommentsMatch) {
        const num = Number(perIssueCommentsMatch[3]);
        const newId = this.nextNumericId();
        const created: MockIssueComment = {
          id: newId,
          issue_url: `https://api.github.com/repos/${perIssueCommentsMatch[1]}/${perIssueCommentsMatch[2]}/issues/${num}`,
          html_url: `https://github.com/${perIssueCommentsMatch[1]}/${perIssueCommentsMatch[2]}/issues/${num}#issuecomment-${newId}`,
          body: String(body?.body ?? ""),
          user: { id: 999, login: `${this.appSlug}[bot]`, type: "Bot" },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        this.issueComments.push(created);
        this.bumpIssueCommentRev();
        return json(201, created);
      }

      // Label remove
      const labelDeleteMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/labels\/(.+)$/.exec(
        pathname,
      );
      if (method === "DELETE" && labelDeleteMatch) {
        const num = Number(labelDeleteMatch[3]);
        const name = decodeURIComponent(labelDeleteMatch[4]!);
        const i = this.issues.get(num);
        if (!i) return json(404, { message: "Issue not found" });
        const idx = i.labels.indexOf(name);
        if (idx === -1) {
          return json(404, { message: "Label does not exist" });
        }
        i.labels.splice(idx, 1);
        return json(
          200,
          i.labels.map((l) => ({ name: l })),
        );
      }

      return json(404, { message: `Unhandled mock endpoint: ${method} ${pathname}` });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

describe("Round 14: GitHub Repository Maintainer Transport & Capabilities", () => {
  let gw: LocalMockGitHubGateway;
  let privateKeyPem: string;
  let transport: GitHubWorldTransport | null = null;
  let inbound: WorldTransportInboundPayload[] = [];
  let logs: string[] = [];

  const owner = "acme";
  const repo = "penguin-core";

  beforeEach(async () => {
    gw = new LocalMockGitHubGateway();
    await gw.start();
    const pair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    privateKeyPem = pair.privateKey;
    inbound = [];
    logs = [];
    transport = null;
  });

  afterEach(async () => {
    if (transport) {
      await transport.stop();
      transport = null;
    }
    await gw.stop();
  });

  function createTransport(pollIntervalMs = 25): GitHubWorldTransport {
    transport = new GitHubWorldTransport({
      botId: "gh-maint",
      credentials: {
        appId: gw.appId,
        installationId: gw.installationId,
        privateKeyPem,
        repos: [`${owner}/${repo}`],
      },
      endpoints: {
        apiBaseUrl: gw.baseUrl,
        pollIntervalMs,
      },
      callbacks: {
        onInbound: (payload) => {
          inbound.push(payload);
        },
        log: (line) => {
          logs.push(line);
        },
      },
    });
    return transport;
  }

  it("1. Canonical 3-resource target parsing (issue, pr, discussion) + backwards-compatible owner/repo#num & repo-only parsing", () => {
    expect(
      parseGitHubTarget({ scopeKey: "github/gh-1/repo/acme/penguin-core/issue/12" }),
    ).toEqual({
      owner: "acme",
      repo: "penguin-core",
      issueNumber: 12,
      number: 12,
      resourceKind: "issue",
    });

    expect(
      parseGitHubTarget({ scopeKey: "github/gh-1/repo/acme/penguin-core/pr/77" }),
    ).toEqual({
      owner: "acme",
      repo: "penguin-core",
      issueNumber: 77,
      number: 77,
      resourceKind: "pr",
    });

    expect(
      parseGitHubTarget({ scopeKey: "github/gh-1/repo/acme/penguin-core/discussion/9" }),
    ).toEqual({
      owner: "acme",
      repo: "penguin-core",
      issueNumber: 9,
      number: 9,
      resourceKind: "discussion",
    });

    // Legacy owner/repo#num compatibility
    expect(parseGitHubTarget({ chatId: "acme/penguin-core#42" })).toEqual({
      owner: "acme",
      repo: "penguin-core",
      issueNumber: 42,
      number: 42,
      resourceKind: "issue",
    });

    // Repo-only target parsing (for github.issue.create without an issue number)
    expect(parseGitHubRepoTarget({ chatId: "acme/penguin-core" })).toEqual({
      owner: "acme",
      repo: "penguin-core",
    });
    expect(
      parseGitHubRepoTarget({ args: { repository: "https://github.com/acme/penguin-core.git" } }),
    ).toEqual({
      owner: "acme",
      repo: "penguin-core",
    });
  });

  it("2. PR inline code review comments polling: baseline skip, path/line/truncated diff_hunk header, bot self-echo filter, inline replies endpoint, and chronological PR fetchHistory", async () => {
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    gw.issues.set(77, {
      id: 7700,
      number: 77,
      title: "Refactor streaming parser",
      body: "PR body description",
      state: "open",
      isPullRequest: true,
      labels: ["refactor"],
      assignees: [],
      headSha: "sha_pr_77",
      created_at: oldTime,
      user: { id: 101, login: "alice", type: "User" },
    });

    // Seed an old review comment BEFORE start() — must NEVER replay!
    gw.reviewComments.push({
      id: 3001,
      pull_request_url: `https://api.github.com/repos/${owner}/${repo}/pulls/77`,
      html_url: `https://github.com/${owner}/${repo}/pull/77#discussion_r3001`,
      path: "src/old.ts",
      line: 10,
      diff_hunk: "@@ -1,3 +1,3 @@ old hunk",
      body: "Old review comment before startup",
      user: { id: 101, login: "alice", type: "User" },
      created_at: oldTime,
      updated_at: oldTime,
    });

    const t = createTransport(25);
    await t.start();
    await waitFor(() => t.getStatus().state === "connected");
    await waitFor(() => gw.reviewComment304Count >= 1);

    expect(inbound.some((e) => e.frame.reviewCommentId === "3001")).toBe(false);

    // Enqueue a Bot review comment (must be ignored) + a human inline review comment with huge diff_hunk
    const longHunk = `@@ -20,10 +20,14 @@\n${"+const line = 'x';\n".repeat(60)}`;
    gw.reviewComments.push({
      id: 3002,
      pull_request_url: `https://api.github.com/repos/${owner}/${repo}/pulls/77`,
      html_url: `https://github.com/${owner}/${repo}/pull/77#discussion_r3002`,
      path: "src/parser.ts",
      line: 25,
      diff_hunk: "@@ -20,2 +20,2 @@",
      body: "Bot lint comment",
      user: { id: 999, login: `${gw.appSlug}[bot]`, type: "Bot" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    gw.reviewComments.push({
      id: 3003,
      pull_request_url: `https://api.github.com/repos/${owner}/${repo}/pulls/77`,
      html_url: `https://github.com/${owner}/${repo}/pull/77#discussion_r3003`,
      path: "src/parser.ts",
      original_line: 88,
      diff_hunk: longHunk,
      body: `@${gw.appSlug} 这里是不是存在空指针风险？`,
      user: { id: 202, login: "bob", type: "User" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    gw.bumpReviewCommentRev();

    await waitFor(() => inbound.some((e) => e.frame.reviewCommentId === "3003"));
    expect(inbound.some((e) => e.frame.reviewCommentId === "3002")).toBe(false);

    const revEvt = inbound.find((e) => e.frame.reviewCommentId === "3003")!;
    expect(revEvt.scopeKey).toBe(`github/gh-maint/repo/${owner}/${repo}/pr/77`);
    expect(revEvt.frame.commentId).toBe("pr_review_comment:3003");
    expect(revEvt.frame.path).toBe("src/parser.ts");
    expect(revEvt.frame.line).toBe(88);
    expect(String(revEvt.frame.diffHunk ?? "").length).toBeLessThanOrEqual(605);
    expect(String(revEvt.frame.body ?? "")).toContain("[PR 代码行评 src/parser.ts:88]");
    expect(String(revEvt.frame.body ?? "")).toContain("这里是不是存在空指针风险？");
    expect(revEvt.frame.mentioned).toBe(true);

    // Inline reply via replyToMessageId: "pr_review_comment:3003"
    const inlineReply1 = await t.sendMessage({
      scopeKey: `github/gh-maint/repo/${owner}/${repo}/pr/77`,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "77",
      replyToMessageId: "pr_review_comment:3003",
      text: "确实有边界风险，建议加上 null 守卫。",
      mode: "reply",
    });
    expect(inlineReply1.ok).toBe(true);
    expect(
      gw.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/repos/${owner}/${repo}/pulls/77/comments/3003/replies` &&
          r.body?.body === "确实有边界风险，建议加上 null 守卫。",
      ),
    ).toBe(true);

    // Inline reply via metadata.reviewCommentId
    const inlineReply2 = await t.sendMessage({
      scopeKey: `github/gh-maint/repo/${owner}/${repo}/pr/77`,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "77",
      metadata: { reviewCommentId: "3003" },
      text: "补充一条行评回复。",
      mode: "reply",
    });
    expect(inlineReply2.ok).toBe(true);

    // Regular PR comment when neither pr_review_comment: nor metadata.reviewCommentId is set
    const regularReply = await t.sendMessage({
      scopeKey: `github/gh-maint/repo/${owner}/${repo}/pr/77`,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "77",
      text: "整体 PR 看起来不错！",
      mode: "send",
    });
    expect(regularReply.ok).toBe(true);
    expect(
      gw.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/repos/${owner}/${repo}/issues/77/comments` &&
          r.body?.body === "整体 PR 看起来不错！",
      ),
    ).toBe(true);

    // Verify self-echoes from our inline replies are NEVER re-emitted
    const before304 = gw.reviewComment304Count;
    await waitFor(() => gw.reviewComment304Count > before304);
    expect(
      inbound.some((e) => e.frame.reviewCommentId === inlineReply1.remoteMessageId),
    ).toBe(false);

    // fetchHistory for PR scope merges OP + issue comments + PR review comments chronologically
    const hist = await t.fetchHistory({
      scopeKey: `github/gh-maint/repo/${owner}/${repo}/pr/77`,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "77",
      limit: 30,
    });
    expect(hist.ok).toBe(true);
    expect(hist.source).toBe("remote");
    expect(hist.messages.some((m) => m.eventId === "issue_77")).toBe(true);
    expect(hist.messages.some((m) => m.eventId === "pr_review_comment:3003")).toBe(true);
    expect(hist.messages.some((m) => m.body === "整体 PR 看起来不错！")).toBe(true);
    for (let i = 1; i < hist.messages.length; i++) {
      expect(hist.messages[i]!.createdAtMs).toBeGreaterThanOrEqual(
        hist.messages[i - 1]!.createdAtMs,
      );
    }
  });

  it("3. PR review & code inspection actions: github.pr.files (with patch truncation), github.pr.checks, github.pr.review (strict event validation), github.pr.reviewers.request", async () => {
    const prScope = `github/gh-maint/repo/${owner}/${repo}/pr/88`;
    gw.issues.set(88, {
      id: 8800,
      number: 88,
      title: "Add PR review tools",
      body: "Body",
      state: "open",
      isPullRequest: true,
      labels: [],
      assignees: [],
      headSha: "sha_head_88abc",
      created_at: new Date().toISOString(),
      user: { id: 101, login: "alice", type: "User" },
    });

    // Seed files including oversized per-file patch AND enough files to hit total ~18,000 cap
    const filesFixture = [
      {
        filename: "src/huge-file.ts",
        status: "modified",
        additions: 120,
        deletions: 10,
        changes: 130,
        patch: `+${"A".repeat(3_000)}`,
      },
      ...Array.from({ length: 15 }, (_, idx) => ({
        filename: `src/module-${idx}.ts`,
        status: "added",
        additions: 50,
        deletions: 0,
        changes: 50,
        patch: `+${"B".repeat(1_450)}`,
      })),
    ];
    gw.prFiles.set(88, filesFixture);

    gw.checkRunsBySha.set("sha_head_88abc", [
      { name: "unit-tests", status: "completed", conclusion: "success", html_url: "https://ci/1" },
      { name: "typecheck", status: "completed", conclusion: "failure", html_url: "https://ci/2" },
      { name: "e2e", status: "in_progress", conclusion: null, html_url: "https://ci/3" },
    ]);
    gw.statusesBySha.set("sha_head_88abc", {
      state: "failure",
      statuses: [
        {
          context: "lint/biome",
          state: "success",
          description: "All clean",
          target_url: "https://ci/lint",
        },
      ],
    });

    const t = createTransport();

    // A) github.pr.files with truncation
    const filesRes = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.files",
    });
    expect(filesRes.ok).toBe(true);
    expect(filesRes.result?.number).toBe(88);
    expect(filesRes.result?.fileCount).toBe(16);
    expect(filesRes.result?.totalAdditions).toBe(120 + 15 * 50);
    expect(filesRes.result?.totalDeletions).toBe(10);
    expect(filesRes.result?.truncated).toBe(true);
    const returnedFiles = filesRes.result?.files as Array<{ filename: string; patch?: string }>;
    expect(returnedFiles[0]!.patch!.length).toBeLessThanOrEqual(3_030);
    expect(returnedFiles[0]!.patch).toContain("[truncated]");
    expect(returnedFiles[15]!.patch).toContain("[truncated");

    // B) github.pr.checks
    const checksRes = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.checks",
    });
    expect(checksRes.ok).toBe(true);
    expect(checksRes.result?.sha).toBe("sha_head_88abc");
    expect(checksRes.result?.state).toBe("failure");
    expect(checksRes.result?.totalChecks).toBe(4);
    expect(checksRes.result?.passed).toBe(2);
    expect(checksRes.result?.failed).toBe(1);
    expect(checksRes.result?.pending).toBe(1);
    expect((checksRes.result?.checkRuns as unknown[]).length).toBe(3);
    expect((checksRes.result?.statuses as unknown[]).length).toBe(1);

    // C) github.pr.review — invalid event strictly rejected
    const badReview = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.review",
      args: { event: "MERGE_NOW", body: "invalid" },
    });
    expect(badReview.ok).toBe(false);
    expect(badReview.errorCode).toBe("invalid_review_event");

    // Valid review with inline comments
    const goodReview = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.review",
      args: {
        event: "REQUEST_CHANGES",
        body: "请修复空值检查后再合并",
        commit_id: "sha_head_88abc",
        comments: [{ path: "src/huge-file.ts", line: 12, body: "需要判空" }],
      },
    });
    expect(goodReview.ok).toBe(true);
    expect(goodReview.result?.event).toBe("REQUEST_CHANGES");

    // D) github.pr.reviewers.request
    const reviewersRes = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.reviewers.request",
      args: { reviewers: ["alice", "bob"], team_reviewers: ["core-team"] },
    });
    expect(reviewersRes.ok).toBe(true);
    expect(reviewersRes.result?.reviewers).toEqual(["alice", "bob"]);
    expect(reviewersRes.result?.teamReviewers).toEqual(["core-team"]);
  });

  it("4. Maintainer governance actions: github.issue.create (repo-only), github.issue.state, github.label.remove (with 404 graceful skip), github.assignees.set (set & clear), and github.pr.merge (ok / 403 / 405 / 409)", async () => {
    const t = createTransport();

    // A) github.issue.create without any existing issue number!
    const createRes = await t.callAction({
      scopeKey: "",
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.issue.create",
      args: {
        title: "Track Round 14 Maintainer upgrade",
        body: "Detailed checklist",
        labels: ["enhancement", "round-14"],
        assignees: ["simon"],
      },
    });
    expect(createRes.ok).toBe(true);
    const createdNum = Number(createRes.result?.number);
    expect(createdNum).toBeGreaterThanOrEqual(100);
    expect(createRes.result?.title).toBe("Track Round 14 Maintainer upgrade");
    expect(createRes.result?.state).toBe("open");
    expect(createRes.result?.scopeKey).toBe(
      `github/gh-maint/repo/${owner}/${repo}/issue/${createdNum}`,
    );

    const createdScope = String(createRes.result?.scopeKey);

    // B) github.issue.state (close with state_reason)
    const closeRes = await t.callAction({
      scopeKey: createdScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.issue.state",
      args: { state: "closed", state_reason: "completed" },
    });
    expect(closeRes.ok).toBe(true);
    expect(closeRes.result?.state).toBe("closed");
    expect(closeRes.result?.stateReason).toBe("completed");

    // C) github.label.remove — removes existing label & treats missing label (404) gracefully!
    const removeRes = await t.callAction({
      scopeKey: createdScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.label.remove",
      args: { labels: ["round-14", "non-existent-label"] },
    });
    expect(removeRes.ok).toBe(true);
    expect(removeRes.result?.removed).toEqual(["round-14"]);
    expect(removeRes.result?.notFound).toEqual(["non-existent-label"]);
    expect(removeRes.result?.labels).toEqual(["enhancement"]);

    // D) github.assignees.set — update then clear with []
    const assignRes = await t.callAction({
      scopeKey: createdScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.assignees.set",
      args: { assignees: ["alice", "bob"] },
    });
    expect(assignRes.ok).toBe(true);
    expect(assignRes.result?.assignees).toEqual(["alice", "bob"]);

    const clearAssignRes = await t.callAction({
      scopeKey: createdScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.assignees.set",
      args: { assignees: [] },
    });
    expect(clearAssignRes.ok).toBe(true);
    expect(clearAssignRes.result?.assignees).toEqual([]);

    // E) github.pr.merge — success + 403 permission_denied (redacting token!) + 405 & 409 merge_conflict
    const prScope = `github/gh-maint/repo/${owner}/${repo}/pr/99`;
    gw.mergeBehavior = { mode: "ok", sha: "merged_commit_777" };
    const mergeOk = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
      args: { merge_method: "squash", commit_title: "feat: ship round 14" },
    });
    expect(mergeOk.ok).toBe(true);
    expect(mergeOk.result?.merged).toBe(true);
    expect(mergeOk.result?.sha).toBe("merged_commit_777");
    expect(mergeOk.result?.mergeMethod).toBe("squash");

    gw.mergeBehavior = { mode: "403" };
    const merge403 = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
    });
    expect(merge403.ok).toBe(false);
    expect(merge403.errorCode).toBe("permission_denied");
    expect(merge403.errorMessage).toContain("Contents: Read and write");
    expect(merge403.errorMessage).toContain("Pull requests: Read and write");
    // Must NEVER leak installation token echoed by mock server!
    expect(merge403.errorMessage).not.toContain(gw.installToken);

    gw.mergeBehavior = { mode: "405" };
    const merge405 = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
    });
    expect(merge405.ok).toBe(false);
    expect(merge405.errorCode).toBe("merge_conflict");

    gw.mergeBehavior = { mode: "409" };
    const merge409 = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
    });
    expect(merge409.ok).toBe(false);
    expect(merge409.errorCode).toBe("merge_conflict");
  });

  it("5. GitHub Discussions GraphQL: baseline skip, polling, bot filter, fetchHistory, addDiscussionComment, and github.discussion.answer", async () => {
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    gw.discussions.push({
      id: "D_kwDO_disc_5",
      number: 5,
      title: "Architecture Q&A",
      body: "How does World scope isolation work?",
      url: `https://github.com/${owner}/${repo}/discussions/5`,
      createdAt: oldTime,
      updatedAt: oldTime,
      author: { login: "alice", __typename: "User" },
      comments: [
        {
          id: "DC_kwDO_old_1",
          body: "Old discussion comment before startup",
          url: `https://github.com/${owner}/${repo}/discussions/5#discussioncomment-1`,
          createdAt: oldTime,
          author: { login: "alice", __typename: "User" },
        },
      ],
    });

    const t = createTransport(25);
    await t.start();
    await waitFor(() => t.getStatus().state === "connected");
    await waitFor(() => gw.graphqlPollCalls >= 2);

    // Old discussion & old comment must NEVER replay
    expect(inbound.some((e) => e.frame.commentId === "D_kwDO_disc_5")).toBe(false);
    expect(inbound.some((e) => e.frame.commentId === "DC_kwDO_old_1")).toBe(false);

    // Add a Bot comment (filtered) + a Human comment
    gw.discussions[0]!.comments.push(
      {
        id: "DC_kwDO_bot_2",
        body: "Bot noise in discussion",
        url: `https://github.com/${owner}/${repo}/discussions/5#discussioncomment-2`,
        createdAt: new Date().toISOString(),
        author: { login: `${gw.appSlug}[bot]`, __typename: "Bot" },
      },
      {
        id: "DC_kwDO_human_3",
        body: `@${gw.appSlug} 能否解释一下三层空间隔离？`,
        url: `https://github.com/${owner}/${repo}/discussions/5#discussioncomment-3`,
        createdAt: new Date().toISOString(),
        author: { login: "carol", __typename: "User" },
      },
    );

    await waitFor(() => inbound.some((e) => e.frame.commentId === "DC_kwDO_human_3"));
    expect(inbound.some((e) => e.frame.commentId === "DC_kwDO_bot_2")).toBe(false);

    const discEvt = inbound.find((e) => e.frame.commentId === "DC_kwDO_human_3")!;
    expect(discEvt.scopeKey).toBe(`github/gh-maint/repo/${owner}/${repo}/discussion/5`);
    expect(discEvt.frame.resourceKind).toBe("discussion");
    expect(discEvt.frame.mentioned).toBe(true);

    // sendMessage on discussion scope runs addDiscussionComment mutation
    const discScope = `github/gh-maint/repo/${owner}/${repo}/discussion/5`;
    const sendRes = await t.sendMessage({
      scopeKey: discScope,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "5",
      text: "每个 Issue / PR / Discussion 都有独立的 Session 上下文。",
      mode: "reply",
    });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.remoteMessageId).toMatch(/^DC_kwDO_/);

    // github.discussion.answer marks comment as answer
    const answerRes = await t.callAction({
      scopeKey: discScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.discussion.answer",
      args: { commentNodeId: sendRes.remoteMessageId },
    });
    expect(answerRes.ok).toBe(true);
    expect(answerRes.result?.isAnswered).toBe(true);

    // Graceful permission & category errors on github.discussion.answer
    gw.discussionAnswerBehavior = "forbidden";
    const answerForbidden = await t.callAction({
      scopeKey: discScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.discussion.answer",
      args: { commentNodeId: "DC_kwDO_human_3" },
    });
    expect(answerForbidden.ok).toBe(false);
    expect(answerForbidden.errorCode).toBe("permission_denied");

    gw.discussionAnswerBehavior = "not_answerable";
    const answerNotQna = await t.callAction({
      scopeKey: discScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.discussion.answer",
      args: { commentNodeId: "DC_kwDO_human_3" },
    });
    expect(answerNotQna.ok).toBe(false);
    expect(answerNotQna.errorCode).toBe("discussion_not_answerable");

    // fetchHistory for discussion scope returns source="remote" with OP + comments + [最佳答案]
    const hist = await t.fetchHistory({
      scopeKey: discScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "5",
      limit: 20,
    });
    expect(hist.ok).toBe(true);
    expect(hist.source).toBe("remote");
    expect(hist.messages[0]?.body).toContain("Architecture Q&A");
    expect(hist.messages.some((m) => m.body.includes("[最佳答案]"))).toBe(true);
  });

  it("6. Discussions graceful degradation: disabled repo or 403 FORBIDDEN marks repo unavailable ONCE, stops spamming GraphQL, and NEVER interrupts Issue/PR polling", async () => {
    // Test A: Discussions disabled (`hasDiscussionsEnabled: false`)
    gw.discussionsMode = "disabled";
    gw.issues.set(10, {
      id: 1000,
      number: 10,
      title: "Keep polling issues",
      body: "Issue body",
      state: "open",
      isPullRequest: false,
      labels: [],
      assignees: [],
      created_at: new Date(Date.now() - 10_000).toISOString(),
      user: { id: 101, login: "alice", type: "User" },
    });

    const t1 = createTransport(25);
    await t1.start();
    await waitFor(() => t1.getStatus().state === "connected");

    // Seed marked Discussions unavailable -> subsequent poll ticks must NOT keep calling GraphQL!
    const diags1 = t1.getDiscussionsDiagnostics();
    expect(diags1[`${owner}/${repo}`]).toContain("未启用 GitHub Discussions");
    expect(gw.graphqlPollCalls).toBe(1);

    // Push a new issue comment and verify Issue polling still works seamlessly!
    gw.issueComments.push({
      id: 9001,
      issue_url: `https://api.github.com/repos/${owner}/${repo}/issues/10`,
      html_url: `https://github.com/${owner}/${repo}/issues/10#issuecomment-9001`,
      body: `@${gw.appSlug} Discussions 关闭时 Issue 轮询必须正常`,
      user: { id: 101, login: "alice", type: "User" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    gw.bumpIssueCommentRev();

    await waitFor(() => inbound.some((e) => e.frame.commentId === "9001"));
    // Still only 1 GraphQL call (zero spam!) and only 1 diagnostic log
    expect(gw.graphqlPollCalls).toBe(1);
    expect(logs.filter((l) => l.includes("Discussions unavailable")).length).toBe(1);
    await t1.stop();

    // Test B: HTTP 403 / GraphQL FORBIDDEN missing Discussions permission
    gw.discussionsMode = "graphql_forbidden";
    gw.graphqlPollCalls = 0;
    inbound = [];
    logs = [];

    const t2 = createTransport(25);
    await t2.start();
    await waitFor(() => t2.getStatus().state === "connected");
    expect(t2.getDiscussionsDiagnostics()[`${owner}/${repo}`]).toContain("FORBIDDEN");
    expect(gw.graphqlPollCalls).toBe(1);

    gw.issueComments.push({
      id: 9002,
      issue_url: `https://api.github.com/repos/${owner}/${repo}/issues/10`,
      html_url: `https://github.com/${owner}/${repo}/issues/10#issuecomment-9002`,
      body: `@${gw.appSlug} 403 权限不足时 Issue 轮询照样正常`,
      user: { id: 101, login: "alice", type: "User" },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    gw.bumpIssueCommentRev();

    await waitFor(() => inbound.some((e) => e.frame.commentId === "9002"));
    expect(gw.graphqlPollCalls).toBe(1);
    expect(t2.getStatus().state).toBe("connected");
    expect(t2.getStatus().lastError).toBeUndefined();
  });

  it("7. Capability manifest, catalog, prompt examples & scope capability matrix consistency for GitHub & Discord discord.commands.sync", () => {
    const ghManifest = BUILTIN_PLATFORM_MANIFESTS.github!;
    expect(ghManifest.supportedResources).toEqual([
      { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
    ]);

    const expectedGhActions = [
      "github.issue.info",
      "github.pr.files",
      "github.pr.checks",
      "github.issue.create",
      "github.issue.state",
      "github.label.add",
      "github.label.remove",
      "github.assignees.set",
      "github.pr.review",
      "github.pr.reviewers.request",
      "github.pr.merge",
      "github.discussion.answer",
      "reaction.add",
    ];
    expect(ghManifest.platformSpecificActions).toEqual(expect.arrayContaining(expectedGhActions));

    const ghCatalogKeys = (PLATFORM_SETUP_GUIDES.github.capabilityCatalog ?? []).map((c) => c.key);
    expect(ghCatalogKeys).toEqual(expect.arrayContaining(expectedGhActions));

    const ghMergeCatalog = PLATFORM_SETUP_GUIDES.github.capabilityCatalog?.find(
      (c) => c.key === "github.pr.merge",
    );
    expect(ghMergeCatalog?.description).toContain("审批");
    expect(ghMergeCatalog?.unlockSteps).toContain("Contents: Read and write");

    // Plain-Chinese PR review & Maintainer governance prompt examples
    const ghPrompts = PLATFORM_SETUP_GUIDES.github.promptExamples ?? [];
    expect(ghPrompts.some((p) => p.prompt.includes("审查这个 PR"))).toBe(true);
    expect(ghPrompts.some((p) => p.title.includes("维护"))).toBe(true);

    // Scope capability matrix includes all new GitHub actions
    const ghMatrix = buildScopeCapabilityMatrix({
      platform: "github",
      chatKind: "group",
      capabilities: {
        mentionOnly: true,
        observeAll: false,
        proactiveSend: true,
        localHistoryEnabled: false,
        localHistoryCount: 0,
      },
    });
    expect(ghMatrix.map((m) => m.key)).toEqual(expect.arrayContaining(expectedGhActions));
    const mergeMatrixItem = ghMatrix.find((m) => m.key === "github.pr.merge");
    expect(mergeMatrixItem?.unlockHint).toContain("Contents: Read and write");

    // Compatibility check accepts issue, pr, AND discussion scopes cleanly
    for (const kind of ["issue", "pr", "discussion"] as const) {
      const compat = checkBindingCompatibility({
        platform: "github",
        scopeKey: `github/gh-maint/repo/${owner}/${repo}/${kind}/12`,
        chatKind: "group",
        on: "mention",
        back: "reply",
      });
      expect(compat.status).toBe("compatible");
    }

    // Discord manifest, catalog, and capability matrix include discord.commands.sync
    expect(BUILTIN_PLATFORM_MANIFESTS.discord?.platformSpecificActions).toContain(
      "discord.commands.sync",
    );
    expect(
      (PLATFORM_SETUP_GUIDES.discord.capabilityCatalog ?? []).some(
        (c) => c.key === "discord.commands.sync",
      ),
    ).toBe(true);
    const dcMatrix = buildScopeCapabilityMatrix({
      platform: "discord",
      chatKind: "group",
      capabilities: {
        mentionOnly: true,
        observeAll: false,
        proactiveSend: true,
        localHistoryEnabled: false,
        localHistoryCount: 0,
      },
    });
    expect(dcMatrix.map((m) => m.key)).toContain("discord.commands.sync");
  });

  it("8. Round 20: verifyGitHubWebhookSignature (valid / tampered / missing prefix), bounded delivery cache, and normalizeGitHubWebhookEvent (issue_comment, pr_review_comment, discussion_comment, bot self-loop skip)", () => {
    const secret = ["whsec", "round20", "secret", "999"].join("_");
    const rawBody = JSON.stringify({
      action: "created",
      repository: { full_name: `${owner}/${repo}` },
      issue: { number: 42, title: "Fix parser", pull_request: { url: "https://api.github.com/pulls/42" } },
      comment: {
        id: 7001,
        body: "@penguin-maintainer 请复核这次修改",
        html_url: `https://github.com/${owner}/${repo}/pull/42#issuecomment-7001`,
        created_at: "2026-12-20T10:00:00Z",
        user: { id: 101, login: "alice", type: "User" },
      },
    });
    const validSig = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

    // Signature verification
    expect(verifyGitHubWebhookSignature(rawBody, validSig, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(Buffer.from(rawBody, "utf8"), validSig, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(`${rawBody} `, validSig, secret)).toBe(false); // tampered
    expect(verifyGitHubWebhookSignature(rawBody, validSig.slice("sha256=".length), secret)).toBe(false); // missing prefix
    expect(verifyGitHubWebhookSignature(rawBody, validSig, "wrong-secret")).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, undefined, secret)).toBe(false);

    // Bounded delivery cache
    const cache = new GitHubWebhookDeliveryCache(10);
    expect(cache.checkAndRecord("deliv-1")).toEqual({ duplicate: false, deliveryId: "deliv-1" });
    expect(cache.checkAndRecord("deliv-1")).toEqual({ duplicate: true, deliveryId: "deliv-1" });
    for (let i = 2; i <= 12; i++) {
      cache.checkAndRecord(`deliv-${i}`);
    }
    expect(cache.size).toBe(10);
    expect(cache.has("deliv-1")).toBe(false); // evicted oldest
    expect(cache.has("deliv-12")).toBe(true);

    // normalize: ping
    const pingRes = normalizeGitHubWebhookEvent({
      eventName: "ping",
      payload: { zen: "Keep it logically awesome.", hook_id: 123 },
      botId: "gh-maint",
    });
    expect(pingRes).toEqual({ kind: "ping", zen: "Keep it logically awesome.", hookId: 123 });

    // normalize: issue_comment on PR -> canonical pr scopeKey
    const icRes = normalizeGitHubWebhookEvent({
      eventName: "issue_comment",
      deliveryId: "deliv-ic-1",
      payload: JSON.parse(rawBody) as Record<string, unknown>,
      botId: "gh-maint",
      botLogin: "penguin-maintainer",
    });
    expect(icRes.kind).toBe("inbound");
    if (icRes.kind === "inbound") {
      expect(icRes.payload.scopeKey).toBe(`github/gh-maint/repo/${owner}/${repo}/pr/42`);
      expect(icRes.payload.frame.commentId).toBe("7001");
      expect(icRes.payload.frame.mentioned).toBe(true);
    }

    // normalize: pull_request_review_comment preserves path/line/diff_hunk
    const prcRes = normalizeGitHubWebhookEvent({
      eventName: "pull_request_review_comment",
      deliveryId: "deliv-prc-1",
      botId: "gh-maint",
      botLogin: "penguin-maintainer",
      payload: {
        action: "created",
        repository: { full_name: `${owner}/${repo}` },
        pull_request: { number: 77, title: "Refactor" },
        comment: {
          id: 8881,
          path: "src/index.ts",
          line: 45,
          diff_hunk: "@@ -40,3 +40,5 @@\n+const x = 1;",
          body: "@penguin-maintainer 请加空值守卫",
          html_url: `https://github.com/${owner}/${repo}/pull/77#discussion_r8881`,
          created_at: "2026-12-20T10:01:00Z",
          user: { id: 202, login: "bob", type: "User" },
        },
      },
    });
    expect(prcRes.kind).toBe("inbound");
    if (prcRes.kind === "inbound") {
      expect(prcRes.payload.scopeKey).toBe(`github/gh-maint/repo/${owner}/${repo}/pr/77`);
      expect(prcRes.payload.frame.commentId).toBe("pr_review_comment:8881");
      expect(prcRes.payload.frame.path).toBe("src/index.ts");
      expect(prcRes.payload.frame.line).toBe(45);
      expect(String(prcRes.payload.frame.diffHunk)).toContain("+const x = 1;");
      expect(String(prcRes.payload.frame.body)).toContain("[PR 代码行评 src/index.ts:45]");
    }

    // normalize: discussion_comment -> canonical discussion scopeKey
    const dcRes = normalizeGitHubWebhookEvent({
      eventName: "discussion_comment",
      deliveryId: "deliv-dc-1",
      botId: "gh-maint",
      botLogin: "penguin-maintainer",
      payload: {
        action: "created",
        repository: { full_name: `${owner}/${repo}` },
        discussion: { node_id: "D_kwDO_12", number: 12, title: "Design Q&A" },
        comment: {
          node_id: "DC_kwDO_99",
          body: "@penguin-maintainer 如何配置多仓库？",
          html_url: `https://github.com/${owner}/${repo}/discussions/12#discussioncomment-99`,
          created_at: "2026-12-20T10:02:00Z",
          user: { id: 303, login: "carol", type: "User" },
        },
      },
    });
    expect(dcRes.kind).toBe("inbound");
    if (dcRes.kind === "inbound") {
      expect(dcRes.payload.scopeKey).toBe(`github/gh-maint/repo/${owner}/${repo}/discussion/12`);
      expect(dcRes.payload.frame.discussionCommentId).toBe("DC_kwDO_99");
      expect(dcRes.payload.frame.mentioned).toBe(true);
    }

    // normalize: bot self-event skipped to prevent loops
    const botSelf = normalizeGitHubWebhookEvent({
      eventName: "issue_comment",
      deliveryId: "deliv-bot-1",
      botId: "gh-maint",
      botLogin: "penguin-maintainer",
      payload: {
        action: "created",
        repository: { full_name: `${owner}/${repo}` },
        issue: { number: 42, title: "Fix" },
        comment: {
          id: 7002,
          body: "Automated reply",
          user: { id: 999, login: "penguin-maintainer[bot]", type: "Bot" },
        },
      },
    });
    expect(botSelf).toEqual({ kind: "ignored", reason: "bot_self_event" });
  });

  it("9. Round 20: Large-PR diff budget truncation (55 files -> default 30 returned, 25 truncated, truncatedPatchCount > 0)", async () => {
    const prScope = `github/gh-maint/repo/${owner}/${repo}/pr/155`;
    const largeFiles = Array.from({ length: 55 }, (_, i) => ({
      filename: `src/pkg/file-${i + 1}.ts`,
      status: "modified",
      additions: 40,
      deletions: 5,
      changes: 45,
      patch: `+${"X".repeat(i === 0 ? 4_500 : 1_200)}`,
    }));
    gw.prFiles.set(155, largeFiles);

    const t = createTransport();
    const res = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.files",
    });
    expect(res.ok).toBe(true);
    expect(res.result?.totalFiles).toBe(55);
    expect(res.result?.returnedFiles).toBe(30);
    expect(res.result?.truncatedFiles).toBe(25);
    expect(Number(res.result?.truncatedPatchCount)).toBeGreaterThan(0);
    expect(res.result?.truncated).toBe(true);
    expect(res.result?.totalAdditions).toBe(55 * 40);
    expect(res.result?.totalDeletions).toBe(55 * 5);
    const returned = res.result?.files as Array<{ filename: string; patch?: string }>;
    expect(returned).toHaveLength(30);
    expect(returned[0]!.patch!.length).toBeLessThanOrEqual(3_030);

    // Custom budget override
    const customRes = await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.files",
      args: { maxFiles: 10, maxPatchCharsPerFile: 500, maxTotalPatchChars: 2_000 },
    });
    expect(customRes.ok).toBe(true);
    expect(customRes.result?.totalFiles).toBe(55);
    expect(customRes.result?.returnedFiles).toBe(10);
    expect(customRes.result?.truncatedFiles).toBe(45);
    expect(Number(customRes.result?.truncatedPatchCount)).toBeGreaterThan(0);
  });

  it("10. Round 20: 405 & 409 merge conflict returns structured conflict recovery metadata (reopen_worker_rebase)", async () => {
    const prScope = `github/gh-maint/repo/${owner}/${repo}/pr/109`;
    const t = createTransport();

    gw.mergeBehavior = { mode: "405", message: "Pull Request is not mergeable" };
    const res405 = (await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
    })) as GitHubActionResult;
    expect(res405.ok).toBe(false);
    expect(res405.errorCode).toBe("merge_conflict");
    expect(res405.conflict).toBe(true);
    expect(res405.mergeableState).toBe("dirty");
    expect(res405.suggestedAction).toBe("reopen_worker_rebase");
    expect(res405.httpStatus).toBe(405);
    expect(res405.result?.conflict).toBe(true);
    expect(res405.result?.suggestedAction).toBe("reopen_worker_rebase");

    gw.mergeBehavior = { mode: "409", message: "Head branch was modified" };
    const res409 = (await t.callAction({
      scopeKey: prScope,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      action: "github.pr.merge",
    })) as GitHubActionResult;
    expect(res409.ok).toBe(false);
    expect(res409.errorCode).toBe("merge_conflict");
    expect(res409.conflict).toBe(true);
    expect(res409.mergeableState).toBe("dirty");
    expect(res409.suggestedAction).toBe("reopen_worker_rebase");
    expect(res409.httpStatus).toBe(409);
    expect(res409.detail).toContain("Head branch was modified");
  });

  it("11. Round 20: Multi-repo concurrent isolation (org/repo-a + org/repo-b) with independent ETags and zero cross-repo scope collision", async () => {
    const etagsSeen: Record<string, string[]> = { "org/repo-a": [], "org/repo-b": [] };
    const repoComments: Record<string, MockIssueComment[]> = {
      "org/repo-a": [],
      "org/repo-b": [],
    };
    const repoEtagRev: Record<string, number> = { "org/repo-a": 1, "org/repo-b": 1 };

    const multiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      const json = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };

      if (method === "GET" && pathname === "/app") {
        return json(200, { id: 123456, slug: "penguin-multi", name: "Penguin Multi" });
      }
      if (method === "POST" && pathname === "/app/installations/987654/access_tokens") {
        return json(201, {
          token: ["ghs", "MultiRepoTokenSecret12345678"].join("_"),
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (method === "POST" && pathname === "/graphql") {
        return json(200, {
          data: { repository: { hasDiscussionsEnabled: false, discussions: { nodes: [] } } },
        });
      }

      const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(pathname);
      if (m) {
        const repoKey = `${m[1]}/${m[2]}`;
        const tail = m[3] ?? "";
        if (tail === "/issues/comments") {
          const etag = `"etag-${repoKey}-${repoEtagRev[repoKey] ?? 1}"`;
          const inm = req.headers["if-none-match"];
          if (typeof inm === "string") {
            etagsSeen[repoKey]?.push(inm);
            if (inm === etag) {
              res.writeHead(304);
              res.end();
              return;
            }
          }
          return json(200, repoComments[repoKey] ?? [], { etag });
        }
        if (tail === "/issues" || tail === "/pulls/comments") {
          return json(200, []);
        }
        if (tail === "/issues/7") {
          return json(200, {
            id: 700,
            number: 7,
            title: `Issue 7 in ${repoKey}`,
            user: { id: 1, login: "alice", type: "User" },
            ...(repoKey === "org/repo-b" ? { pull_request: { url: "https://api.github.com/pulls/7" } } : {}),
          });
        }
      }
      return json(404, { message: "not found" });
    });

    await new Promise<void>((resolve) => multiServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = multiServer.address() as AddressInfo;
    const multiBaseUrl = `http://127.0.0.1:${addr.port}`;

    const multiInbound: WorldTransportInboundPayload[] = [];
    const multiTransport = new GitHubWorldTransport({
      botId: "gh-multi",
      credentials: {
        appId: "123456",
        installationId: "987654",
        privateKeyPem,
        repos: ["org/repo-a", "org/repo-b"],
      },
      endpoints: { apiBaseUrl: multiBaseUrl, pollIntervalMs: 25 },
      callbacks: {
        onInbound: (p) => {
          multiInbound.push(p);
        },
      },
    });

    try {
      await multiTransport.start();
      await waitFor(() => multiTransport.getStatus().state === "connected");
      await waitFor(
        () => etagsSeen["org/repo-a"]!.length >= 1 && etagsSeen["org/repo-b"]!.length >= 1,
      );

      // Push comments with the EXACT SAME numeric comment ID (500) on BOTH repos!
      const nowIso = new Date().toISOString();
      repoComments["org/repo-a"]!.push({
        id: 500,
        issue_url: "https://api.github.com/repos/org/repo-a/issues/7",
        html_url: "https://github.com/org/repo-a/issues/7#issuecomment-500",
        body: "@penguin-multi repo-a issue 7",
        user: { id: 10, login: "alice", type: "User" },
        created_at: nowIso,
        updated_at: nowIso,
      });
      repoEtagRev["org/repo-a"] = 2;

      repoComments["org/repo-b"]!.push({
        id: 500,
        issue_url: "https://api.github.com/repos/org/repo-b/issues/7",
        html_url: "https://github.com/org/repo-b/pull/7#issuecomment-500",
        body: "@penguin-multi repo-b pr 7",
        user: { id: 11, login: "bob", type: "User" },
        created_at: nowIso,
        updated_at: nowIso,
      });
      repoEtagRev["org/repo-b"] = 2;

      await waitFor(() => multiInbound.length >= 2);
      const scopes = multiInbound.map((e) => e.scopeKey).sort();
      expect(scopes).toEqual([
        "github/gh-multi/repo/org/repo-a/issue/7",
        "github/gh-multi/repo/org/repo-b/pr/7",
      ]);
      expect(etagsSeen["org/repo-a"]![0]).toBe('"etag-org/repo-a-1"');
      expect(etagsSeen["org/repo-b"]![0]).toBe('"etag-org/repo-b-1"');
    } finally {
      await multiTransport.stop();
      await new Promise<void>((resolve) => multiServer.close(() => resolve()));
    }
  });
});
