/**
 * World Isolated Git Worktree Worker Engine (Router -> Worker Pass-Through).
 *
 * Responsibilities:
 * - `runGitCommand`, safe branch & worktree directory naming, `extractPrUrlFromText`
 * - `createIsolatedGitWorktree` (`git worktree add`) and cleanup (`git worktree remove --force`)
 * - `handoverScope` Worker dispatch with same-`scopeKey` dedupe (`worker_already_running`)
 *   and global `maxConcurrentWorkers` concurrency cap (`worker_concurrency_limit`)
 * - PR URL detection & automatic exact PR Pass-Through binding (`autoBindWorkerPrScope`)
 * - `release` with `removedSessionIds` worktree cleanup
 * - `enrichWorkerRun`, `listWorkerRuns`, `getWorkerRun`
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type { ChannelEvent } from "@prismshadow/penguin-library-session";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { MessagingChannels } from "../ports.js";
import {
  buildGitHubScopeKey,
  normalizeWorldSessionGranularity,
  type WorldActivityEntry,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldOnMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  WATCHER_SAFETY_TTL_MS,
  WorldControllerError,
  type ActivityRecordInput,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldSessionLookup,
  type WorldSessionRecord,
} from "./runtime-bridge.js";

export const GITHUB_PR_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;

export interface WorldHandoverScopeArgs {
  scopeKey: string;
  action?: "handover" | "release";
  release?: boolean;
  sessionId?: string;
  title?: string;
  chatLabel?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  back?: WorldBackMode;
  retainHistory?: boolean;
  requestedBy?: string;
  /** Optional initial task prompt immediately dispatched into the Worker Session. */
  prompt?: string;
  /** Optional local Git repository path from which to create an isolated Git Worktree for the Worker. */
  repoPath?: string;
  /** Optional branch name for the isolated Git Worktree (auto-generated if omitted). */
  branch?: string;
  /** Optional World scopeKey (e.g. human owner Telegram/Discord DM) notified upon Worker completion/PR creation. */
  notifyScopeKey?: string;
  /** Optional parent Router sessionId that initiated this Worker handover. */
  parentSessionId?: string;
  /** When `action === "release"`, best-effort removes the Worker's isolated Git Worktree if true. */
  cleanupWorktree?: boolean;
  /** When true, bypasses the same-scopeKey running-worker reuse guard and spawns a new Worker. */
  forceNew?: boolean;
}

export interface WorldWorkerRunView extends WorldWorkerRunRecord {
  pendingApprovalCount?: number;
}

export interface WorldHandoverScopeResult {
  ok: boolean;
  action: "handover" | "release";
  scopeKey: string;
  reusedExisting?: boolean;
  code?: "worker_already_running" | "worker_concurrency_limit";
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  sessionId?: string;
  binding?: WorldBindingRecord;
  previousSessionId?: string;
  removedBindings?: string[];
  removedBindingName?: string;
  fallbackSessionId?: string;
  isPassThrough: boolean;
  summary: string;
  worker?: WorldWorkerRunRecord;
  worktreePath?: string;
  branch?: string;
  dispatched?: boolean;
  cleanedWorktree?: boolean;
  [key: string]: unknown;
}

export interface ExtractedPrUrl {
  url: string;
  owner: string;
  repo: string;
  prNumber: number;
}

export function extractPrUrlFromText(text: string): ExtractedPrUrl | null {
  const match = GITHUB_PR_URL_RE.exec(text);
  if (!match) return null;
  const prNumber = Number(match[3]);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  return {
    url: match[0],
    owner: match[1]!,
    repo: match[2]!,
    prNumber,
  };
}

export function sanitizeGitBranchName(raw?: string): string {
  const fallback = `world-worker-${Date.now().toString(36)}`;
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[-./]+|[-./]+$/g, "")
    .slice(0, 120);
  return cleaned || fallback;
}

export function runGitCommand(
  cwd: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail =
            (typeof stderr === "string" ? stderr : String(stderr ?? "")).trim() || err.message;
          reject(new Error(detail || `git ${args[0] ?? ""} failed`));
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

export async function createIsolatedGitWorktree(
  repoPath: string,
  rawBranch?: string,
): Promise<{ resolvedRepo: string; branch: string; worktreePath: string }> {
  const resolvedRepo = path.resolve(repoPath.trim());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    throw new WorldControllerError(
      400,
      "invalid_repo_path",
      `指定的仓库目录不存在：${resolvedRepo}`,
    );
  }
  try {
    const check = await runGitCommand(resolvedRepo, ["rev-parse", "--is-inside-work-tree"]);
    if (check.stdout.trim() !== "true") {
      throw new Error("not inside git work tree");
    }
  } catch (err) {
    throw new WorldControllerError(
      400,
      "invalid_git_repo",
      `指定目录不是有效的 Git 仓库：${resolvedRepo}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }

  const branch = sanitizeGitBranchName(rawBranch);
  const worktreeBase = path.join(path.dirname(resolvedRepo), ".world-worktrees");
  fs.mkdirSync(worktreeBase, { recursive: true });
  const safeDirName = `${sanitizeSlug(path.basename(resolvedRepo))}-${sanitizeSlug(branch)}-${Date.now().toString(36).slice(-4)}-${randomUUID().slice(0, 4)}`;
  const worktreePath = path.join(worktreeBase, safeDirName);

  let branchExists = false;
  try {
    await runGitCommand(resolvedRepo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    if (branchExists) {
      await runGitCommand(resolvedRepo, ["worktree", "add", worktreePath, branch]);
    } else {
      await runGitCommand(resolvedRepo, ["worktree", "add", "-b", branch, worktreePath]);
    }
  } catch (err) {
    throw new WorldControllerError(
      500,
      "git_worktree_failed",
      `创建隔离 Git Worktree 失败（分支 ${branch}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { resolvedRepo, branch, worktreePath };
}

export interface WorktreeWorkersHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  channels: MessagingChannels;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  activeWatchers: Set<() => void>;
  maxConcurrentWorkers: number;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
}

export function enrichWorkerRun(
  worldState: WorldState,
  record: WorldWorkerRunRecord,
): WorldWorkerRunView {
  const pendingCount = worldState
    .listApprovals("pending")
    .filter((a) => a.sessionId === record.sessionId).length;
  if (pendingCount > 0) {
    return {
      ...record,
      status: "awaiting_human",
      pendingApprovalCount: pendingCount,
    };
  }
  return { ...record };
}

export function listWorkerRunsFromHost(
  worldState: WorldState,
  filter?: { scopeKey?: string; status?: string },
): WorldWorkerRunView[] {
  const scopeKey = filter?.scopeKey?.trim() || undefined;
  const status = filter?.status?.trim() || undefined;
  const raw = worldState.listWorkerRuns({
    ...(scopeKey ? { scopeKey } : {}),
  });
  const enriched = raw.map((r) => enrichWorkerRun(worldState, r));
  if (status) {
    return enriched.filter((r) => r.status === status);
  }
  return enriched;
}

export function getWorkerRunFromHost(
  worldState: WorldState,
  sessionId: string,
): WorldWorkerRunView | null {
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  const raw = worldState.findWorkerRun(trimmed);
  return raw ? enrichWorkerRun(worldState, raw) : null;
}

export function autoBindWorkerPrScopeWithHost(
  host: WorktreeWorkersHost,
  input: {
    owner: string;
    repo: string;
    prNumber: number;
    sessionId: string;
  },
): WorldBindingRecord | null {
  const ghAccount = host.worldState
    .listAccounts()
    .find((a) => a.enabled && a.platform === "github");
  if (!ghAccount) return null;

  const prScopeKey = buildGitHubScopeKey({
    botId: ghAccount.botId,
    owner: input.owner,
    repo: input.repo,
    resourceKind: "pr",
    number: input.prNumber,
  });
  const accountSessionId =
    ghAccount.accountSessionId ?? asNonEmptyString(ghAccount.config.accountSessionId);
  const existingForPr = host.worldState
    .listBindings()
    .filter((b) => b.scopeKey === prScopeKey);

  const existingReusableName = existingForPr.find(
    (b) => b.sessionId === input.sessionId || (!accountSessionId || b.sessionId !== accountSessionId),
  )?.name;
  for (const b of existingForPr) {
    if (
      b.name !== existingReusableName &&
      accountSessionId &&
      b.sessionId === accountSessionId &&
      b.sessionId !== input.sessionId
    ) {
      host.worldState.deleteBinding(b.name);
    }
  }

  const bindingName =
    existingReusableName ??
    sanitizeSlug(`worker-pr-${input.owner}-${input.repo}-${input.prNumber}-${input.sessionId.slice(-6)}`);
  const binding = host.worldState.upsertBinding({
    name: bindingName,
    scopeKey: prScopeKey,
    sessionId: input.sessionId,
    botId: ghAccount.botId,
    platform: "github",
    chatKind: "group",
    chatLabel: `${input.owner}/${input.repo}`,
    topicLabel: `#${input.prNumber}`,
    on: "all",
    observe: false,
    back: "reply",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: ghAccount.retainHistory,
    allowProactiveTool: true,
    enabled: true,
  });
  host.worldState.deleteDiscoveredScope(prScopeKey);
  host.sync();
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: "github",
    scopeKey: prScopeKey,
    chatLabel: `${input.owner}/${input.repo}`,
    sessionId: input.sessionId,
    summary: `已自动将新创建的 PR ${input.owner}/${input.repo}#${input.prNumber} 直通绑定至 Worker 会话（${input.sessionId}）`,
  });
  return binding;
}

export async function startWorkerTaskAndWatchWithHost(
  host: WorktreeWorkersHost,
  args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    notifyScopeKey?: string;
    branch?: string;
  },
): Promise<void> {
  const { sessionId, scopeKey, prompt, notifyScopeKey, branch } = args;
  let settled = false;
  let inCompaction = false;
  let sawRunning = false;
  let lastAssistantText: string | null = null;
  const assistantTexts: string[] = [];
  let capturedError: string | null = null;
  let unsubscribe: (() => void) | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  const detach = () => {
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (unsubscribe) {
      const unsub = unsubscribe;
      unsubscribe = null;
      host.activeWatchers.delete(detach);
      try {
        unsub();
      } catch {
        // ignore
      }
    }
  };

  const finalize = async (failed: boolean, errorDetail?: string) => {
    if (settled) return;
    settled = true;
    detach();

    const combinedText = assistantTexts.join("\n").trim();
    const pr = extractPrUrlFromText(combinedText);
    const prUrl = pr?.url;

    let prBound = false;
    if (pr) {
      try {
        const bound = autoBindWorkerPrScopeWithHost(host, {
          owner: pr.owner,
          repo: pr.repo,
          prNumber: pr.prNumber,
          sessionId,
        });
        prBound = Boolean(bound);
      } catch {
        // Best-effort PR auto-binding; never crash worker completion.
      }
    }

    const pendingApprovals = host.worldState
      .listApprovals("pending")
      .filter((a) => a.sessionId === sessionId);
    const status: WorldWorkerRunStatus = failed
      ? "failed"
      : pendingApprovals.length > 0
        ? "awaiting_human"
        : "completed";
    const summary = failed
      ? (errorDetail || capturedError || lastAssistantText || "Worker 任务执行失败。").slice(0, 600)
      : (lastAssistantText || "Worker 任务已完成。").slice(0, 600);

    host.worldState.upsertWorkerRun({
      sessionId,
      scopeKey,
      status,
      summary,
      ...(prUrl ? { prUrl } : {}),
    });

    host.recordActivity({
      kind: "action",
      status: failed ? "error" : status === "awaiting_human" ? "warning" : "ok",
      scopeKey,
      sessionId,
      summary: failed
        ? `Worker 会话（${sessionId}）执行失败`
        : status === "awaiting_human"
          ? `Worker 会话（${sessionId}）正在等待人工确认`
          : `Worker 会话（${sessionId}）已完成任务${prUrl ? `并产出 ${prUrl}` : ""}`,
      detail: summary.slice(0, 240),
    });

    if (notifyScopeKey) {
      const header =
        status === "failed"
          ? "❌ Worker 任务执行失败"
          : status === "awaiting_human"
            ? "⚠️ Worker 任务等待人工确认"
            : "✅ Worker 任务已完成";
      const lines = [
        header,
        `会话：${sessionId}`,
        ...(branch ? [`分支：${branch}`] : []),
        ...(prUrl ? [`PR：${prUrl}${prBound ? "（已自动直通绑定 PR 评论）" : ""}`] : []),
        `摘要：${summary.slice(0, 400)}`,
      ];
      try {
        await host.sendProactiveMessage({
          scopeKey: notifyScopeKey,
          text: lines.join("\n"),
          allowUnbound: true,
        });
      } catch {
        // Best-effort milestone notification; never throw.
      }
    }
  };

  const channel = host.channels.get(sessionId);
  unsubscribe = channel.subscribe((evt: ChannelEvent) => {
    if (settled) return;
    let data: unknown;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as { type?: string; state?: string; message?: string; error?: string };
      if (ev.type === "error") {
        capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_error";
        void finalize(true, capturedError);
        return;
      }
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") {
          sawRunning = true;
        } else if (ev.state === "error" || ev.state === "failed") {
          capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_failed";
          void finalize(true, capturedError);
        } else if (ev.state === "idle" && (sawRunning || lastAssistantText !== null || capturedError !== null)) {
          void finalize(capturedError !== null, capturedError ?? undefined);
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    const payload = msg.payload as { type?: string; role?: string; text?: string; message?: string };
    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") inCompaction = true;
      else if (payload.type === "compaction_end") inCompaction = false;
      else if (payload.type === "error") {
        capturedError = asNonEmptyString(payload.message) ?? asNonEmptyString(payload.text) ?? "event_error";
      }
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
      const body = toFallbackMarkdown(payload.text).trim();
      if (!body) return;
      lastAssistantText = body;
      assistantTexts.push(body);
    }
  });

  host.activeWatchers.add(detach);
  safetyTimer = setTimeout(() => {
    detach();
  }, WATCHER_SAFETY_TTL_MS);

  try {
    await host.runner.startTask(sessionId, [userText(prompt)], { queueIfBusy: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await finalize(true, msg);
    throw err;
  }
}

export async function handoverScopeWithHost(
  host: WorktreeWorkersHost,
  args: WorldHandoverScopeArgs,
): Promise<WorldHandoverScopeResult> {
  const scopeKey = args.scopeKey.trim();
  if (!scopeKey) {
    throw new WorldControllerError(400, "invalid_scope_key", "scopeKey 不能为空。");
  }
  const firstSeg = scopeKey.split("/")[0];
  if (!isWorldPlatform(firstSeg)) {
    throw new WorldControllerError(
      400,
      "invalid_scope_key",
      `无效的 scopeKey 平台前缀：「${firstSeg ?? ""}」。`,
    );
  }
  const parsed = parseScopeKey(scopeKey, firstSeg);
  const action: "handover" | "release" =
    args.action === "release" || args.release === true ? "release" : "handover";
  const allBindings = host.worldState.listBindings();
  const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
  const account = host.worldState
    .listAccounts()
    .find((a) => a.platform === parsed.platform && a.botId === parsed.botId);
  const accountGranularity = account
    ? normalizeWorldSessionGranularity(account.sessionGranularity ?? account.config.sessionGranularity)
    : "per_channel";
  const accountSessionId =
    account?.accountSessionId ?? asNonEmptyString(account?.config.accountSessionId);

  if (action === "release") {
    const removedBindings: string[] = [];
    const removedSessionIds = new Set<string>();
    for (const b of scopeBindings) {
      const deleted = host.worldState.deleteBinding(b.name);
      if (deleted) {
        removedBindings.push(deleted.name);
        if (deleted.sessionId) removedSessionIds.add(deleted.sessionId);
      }
    }

    const workerBySession = new Map<string, WorldWorkerRunRecord>();
    if (args.sessionId?.trim()) {
      const found = host.worldState.findWorkerRun(args.sessionId.trim());
      if (found) workerBySession.set(found.sessionId, found);
    } else {
      for (const w of host.worldState.listWorkerRuns({ scopeKey })) {
        workerBySession.set(w.sessionId, w);
      }
      for (const sid of removedSessionIds) {
        const found = host.worldState.findWorkerRun(sid);
        if (found) workerBySession.set(found.sessionId, found);
      }
    }
    const targetWorkers = [...workerBySession.values()];

    let cleanedWorktree = false;
    for (const worker of targetWorkers) {
      if (worker.status !== "completed") {
        host.worldState.upsertWorkerRun({
          sessionId: worker.sessionId,
          scopeKey: worker.scopeKey,
          status: "completed",
          ...(worker.summary ? {} : { summary: "已释放 Worker 直通绑定。" }),
        });
      }
      if (args.cleanupWorktree === true && worker.worktreePath && worker.repoPath) {
        try {
          if (fs.existsSync(worker.worktreePath)) {
            await runGitCommand(worker.repoPath, ["worktree", "remove", "--force", worker.worktreePath]);
            cleanedWorktree = true;
          }
        } catch {
          // Best-effort cleanup; never fail release.
        }
      }
    }

    host.sync();
    const summary =
      removedBindings.length > 0
        ? `已解除「${scopeKey}」的精确直通绑定（共移除 ${removedBindings.length} 条），后续事件将自动回落至账号默认会话。`
        : `「${scopeKey}」当前无精确绑定，事件将按账号默认规则路由。`;
    host.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: parsed.platform,
      scopeKey,
      ...(accountSessionId ? { sessionId: accountSessionId } : {}),
      summary,
    });
    return {
      ok: true,
      action: "release",
      scopeKey,
      removedBindings,
      ...(removedBindings[0] ? { removedBindingName: removedBindings[0] } : {}),
      ...(accountSessionId ? { fallbackSessionId: accountSessionId } : {}),
      ...(args.cleanupWorktree ? { cleanedWorktree } : {}),
      isPassThrough: false,
      summary,
    };
  }

  const runningWorkers = listWorkerRunsFromHost(host.worldState, { status: "running" });
  const existingScopeRunning = listWorkerRunsFromHost(host.worldState, {
    scopeKey,
    status: "running",
  })[0];
  if (existingScopeRunning && !args.forceNew) {
    const existingBinding = scopeBindings.find(
      (b) => b.enabled && b.sessionId === existingScopeRunning.sessionId,
    );
    const summary = `「${scopeKey}」已有运行中的后台 Worker（${existingScopeRunning.sessionId}${existingScopeRunning.branch ? `，分支 ${existingScopeRunning.branch}` : ""}），已直接复用现有 Worker，未重复创建工作树。`;
    host.recordActivity({
      kind: "isolation",
      status: "info",
      platform: parsed.platform,
      scopeKey,
      sessionId: existingScopeRunning.sessionId,
      summary,
    });
    return {
      ok: true,
      action: "handover",
      reusedExisting: true,
      code: "worker_already_running",
      scopeKey,
      sessionId: existingScopeRunning.sessionId,
      ...(existingBinding ? { binding: existingBinding } : {}),
      ...(existingScopeRunning.worktreePath ? { worktreePath: existingScopeRunning.worktreePath } : {}),
      ...(existingScopeRunning.branch ? { branch: existingScopeRunning.branch } : {}),
      worker: existingScopeRunning,
      isPassThrough: true,
      activeWorkerCount: runningWorkers.length,
      maxConcurrentWorkers: host.maxConcurrentWorkers,
      summary,
    };
  }

  const trimmedPrompt = args.prompt?.trim();
  const isSpawningNewWorker =
    !args.sessionId?.trim() || Boolean(args.repoPath?.trim()) || Boolean(trimmedPrompt);
  if (isSpawningNewWorker && runningWorkers.length >= host.maxConcurrentWorkers) {
    const summary = `当前运行中的后台 Worker 已达并发上限（${runningWorkers.length}/${host.maxConcurrentWorkers}），请等待现有任务完成或释放后再派发。`;
    host.recordActivity({
      kind: "isolation",
      status: "warning",
      platform: parsed.platform,
      scopeKey,
      summary,
    });
    return {
      ok: false,
      action: "handover",
      code: "worker_concurrency_limit",
      scopeKey,
      activeWorkerCount: runningWorkers.length,
      maxConcurrentWorkers: host.maxConcurrentWorkers,
      activeWorkers: runningWorkers,
      isPassThrough: false,
      summary,
    };
  }

  const existingAnchor =
    scopeBindings.find((b) => b.enabled && (!accountSessionId || b.sessionId !== accountSessionId)) ??
    scopeBindings.find((b) => b.enabled) ??
    scopeBindings[0];
  const discovered = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === scopeKey);
  const previousSessionId = existingAnchor?.sessionId ?? accountSessionId;

  const chatLabel =
    args.chatLabel?.trim() ||
    existingAnchor?.chatLabel ||
    discovered?.chatLabel ||
    (parsed.platform === "github"
      ? parsed.chatId
      : `${PLATFORM_LABELS[parsed.platform]} ${parsed.chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`);
  const topicLabel =
    args.topicLabel?.trim() ||
    existingAnchor?.topicLabel ||
    discovered?.topicLabel ||
    (parsed.threadId
      ? parsed.platform === "github"
        ? `#${parsed.threadId}`
        : parsed.threadId
      : undefined);

  let resolvedRepo: string | undefined;
  let worktreePath: string | undefined;
  let branch: string | undefined;
  if (args.repoPath?.trim()) {
    const wt = await createIsolatedGitWorktree(args.repoPath.trim(), args.branch);
    resolvedRepo = wt.resolvedRepo;
    worktreePath = wt.worktreePath;
    branch = wt.branch;
  }

  let targetSessionId = args.sessionId?.trim();
  if (!targetSessionId) {
    if (!host.createSession) {
      throw new WorldControllerError(
        500,
        "create_session_unavailable",
        "当前运行时未提供 createSession 能力，请显式传入 sessionId。",
      );
    }
    const defaults = await host.resolveDefaultProjectAgent?.(account?.agentId);
    const projectId = defaults?.projectId ?? "default_project";
    const agentId = account?.agentId || defaults?.agentId || "default_agent";
    const title =
      args.title?.trim() ||
      `${PLATFORM_LABELS[parsed.platform]} Worker · ${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`;
    const effectiveWorkspace = worktreePath ?? defaults?.workspace;
    const created = await host.createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(effectiveWorkspace ? { workspace: effectiveWorkspace } : {}),
      title,
    });
    if (host.sessions?.updateTitle) {
      try {
        host.sessions.updateTitle(created.sessionId, title);
      } catch {
        // non-blocking
      }
    }
    targetSessionId = created.sessionId;
  }

  const existingReusableName = scopeBindings.find(
    (b) => b.sessionId === targetSessionId || (!accountSessionId || b.sessionId !== accountSessionId),
  )?.name;
  for (const b of scopeBindings) {
    if (
      b.name !== existingReusableName &&
      accountSessionId &&
      b.sessionId === accountSessionId &&
      b.sessionId !== targetSessionId
    ) {
      host.worldState.deleteBinding(b.name);
    }
  }

  const bindingName =
    existingReusableName ??
    sanitizeSlug(`handover-${parsed.platform}-${sha256Hex(scopeKey).slice(0, 8)}-${targetSessionId.slice(-6)}`);
  const retainHistory =
    args.retainHistory ?? existingAnchor?.retainHistory ?? account?.retainHistory ?? false;
  const binding = host.worldState.upsertBinding({
    name: bindingName,
    scopeKey,
    sessionId: targetSessionId,
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: existingAnchor?.chatKind ?? discovered?.chatKind ?? parsed.chatKind,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
    on: args.on ?? existingAnchor?.on ?? account?.defaultOn ?? "all",
    observe: existingAnchor?.observe ?? false,
    back: args.back ?? existingAnchor?.back ?? account?.defaultBack ?? "reply",
    emit: existingAnchor?.emit ?? "final",
    split: existingAnchor?.split ?? false,
    markdown: existingAnchor?.markdown ?? true,
    retainHistory,
    allowProactiveTool: true,
    enabled: true,
  });

  host.worldState.deleteDiscoveredScope(scopeKey);
  if (args.retainHistory !== undefined) {
    host.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
  }
  host.sync();

  const notifyScopeKey = args.notifyScopeKey?.trim() || undefined;
  const parentSessionId = args.parentSessionId?.trim() || previousSessionId || undefined;
  const workerRun = host.worldState.upsertWorkerRun({
    sessionId: targetSessionId,
    scopeKey,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(notifyScopeKey ? { notifyScopeKey } : {}),
    ...(resolvedRepo ? { repoPath: resolvedRepo } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(branch ? { branch } : {}),
    ...(trimmedPrompt ? { promptPreview: trimmedPrompt.slice(0, 240) } : {}),
    status: trimmedPrompt ? "running" : "completed",
  });

  let dispatched = false;
  if (trimmedPrompt) {
    await startWorkerTaskAndWatchWithHost(host, {
      sessionId: targetSessionId,
      scopeKey,
      prompt: trimmedPrompt,
      ...(notifyScopeKey ? { notifyScopeKey } : {}),
      ...(branch ? { branch } : {}),
    });
    dispatched = true;
  }

  const latestWorker = getWorkerRunFromHost(host.worldState, targetSessionId) ?? workerRun;
  const isPassThrough = Boolean(
    account &&
      accountGranularity === "per_account" &&
      accountSessionId &&
      targetSessionId !== accountSessionId,
  );
  const enrichedBinding: WorldBindingRecord = isPassThrough
    ? { ...binding, isPassThrough: true }
    : binding;
  const summary = isPassThrough
    ? `已将「${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}」精确直通移交至隔离 Worker 会话（${targetSessionId}）${branch ? `（分支 ${branch}）` : ""}${dispatched ? "，并已立即派发执行任务" : ""}，后续事件将跳过账号级 Router 直接送达该会话。`
    : `已将「${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}」绑定至目标会话（${targetSessionId}）${branch ? `（分支 ${branch}）` : ""}${dispatched ? "，并已立即派发执行任务" : ""}。`;

  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: parsed.platform,
    scopeKey,
    chatLabel,
    sessionId: targetSessionId,
    summary,
  });

  return {
    ok: true,
    action: "handover",
    scopeKey,
    sessionId: targetSessionId,
    binding: enrichedBinding,
    ...(previousSessionId ? { previousSessionId } : {}),
    worker: latestWorker,
    ...(worktreePath ? { worktreePath } : {}),
    ...(branch ? { branch } : {}),
    dispatched,
    isPassThrough,
    activeWorkerCount: listWorkerRunsFromHost(host.worldState, { status: "running" }).length,
    maxConcurrentWorkers: host.maxConcurrentWorkers,
    summary,
  };
}
