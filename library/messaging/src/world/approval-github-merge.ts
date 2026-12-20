/**
 * GitHub PR Merge Approval Executor & 405/409 Merge-Conflict Worker Rebase Recovery.
 *
 * Extracted from `world/approvals.ts` to keep approval orchestration focused and
 * well under the line-count gate with zero circular imports.
 */
import type { WorldState } from "../messaging.js";
import type { WorldTransportSupervisor } from "../world-transports/index.js";
import {
  buildGitHubScopeKey,
  parseGitHubScopePath,
  type WorldActivityEntry,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldOutboxReceipt,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
} from "./runtime-bridge.js";

export interface GitHubPrMergePort {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  log: (line: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  dispatchWorkerRebase?: (args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    owner: string;
    repo: string;
    prNumber: number;
    branch?: string;
  }) => Promise<boolean> | boolean;
}

export function buildGitHubMergeConflictRebasePrompt(input: {
  owner: string;
  repo: string;
  prNumber: number;
  httpStatus?: number;
  detail?: string;
  branch?: string;
}): string {
  const statusLabel = input.httpStatus ? `HTTP ${input.httpStatus}` : "HTTP 409";
  const branchHint = input.branch ? `（分支 \`${input.branch}\`）` : "";
  const detailHint = input.detail ? `原因：${input.detail}。` : "";
  return [
    `PR ${input.owner}/${input.repo}#${input.prNumber} 合并失败（${statusLabel}，存在分支冲突或不可合并状态）。${detailHint}`,
    `请立即在当前隔离工作树${branchHint}执行以下步骤恢复可合并状态：`,
    `1. 执行 \`git fetch origin\` 并对目标基线分支执行 rebase（例如 \`git rebase origin/main\`）；`,
    `2. 解决所有合并冲突并运行对应单元测试确认全部通过；`,
    `3. 使用 \`git push --force-with-lease\` 更新 PR 分支，完成后告知主人重新审批合并。`,
  ].join("\n");
}

export async function executeGitHubPrMerge(
  port: GitHubPrMergePort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const scopeKey = approval.sourceScopeKey ?? approval.targetScopeKey ?? "";
  const ghParsed = parseGitHubScopePath(scopeKey);
  const botId = asNonEmptyString(approval.payload.botId) ?? ghParsed?.botId ?? "default";
  const owner = asNonEmptyString(approval.payload.owner) ?? ghParsed?.owner ?? "";
  const repo = asNonEmptyString(approval.payload.repo) ?? ghParsed?.repo ?? "";
  const prNumberRaw = approval.payload.prNumber ?? approval.payload.number ?? ghParsed?.number;
  const prNumber =
    typeof prNumberRaw === "number" && Number.isInteger(prNumberRaw) && prNumberRaw > 0
      ? prNumberRaw
      : typeof prNumberRaw === "string" && /^\d+$/.test(prNumberRaw.trim())
        ? Number(prNumberRaw.trim())
        : null;
  if (!owner || !repo || !prNumber) {
    return { applied: false, kind: "github_pr_merge", summary: "已批准，但缺少有效的 GitHub 仓库或 PR 编号，未能执行合并。" };
  }
  const mergeMethodRaw = asNonEmptyString(approval.payload.mergeMethod ?? approval.payload.merge_method);
  const mergeMethod: "merge" | "squash" | "rebase" =
    mergeMethodRaw === "squash" || mergeMethodRaw === "rebase" ? mergeMethodRaw : "merge";
  const commitTitle = asNonEmptyString(approval.payload.commitTitle ?? approval.payload.commit_title);
  const commitMessage = asNonEmptyString(approval.payload.commitMessage ?? approval.payload.commit_message);
  const sha = asNonEmptyString(approval.payload.sha);

  if (!port.transportSupervisor.getTransport("github", botId)) {
    return {
      applied: false,
      kind: "github_pr_merge",
      summary: `未找到在线的 GitHub App 实时通道（botId=${botId}），无法执行 ${owner}/${repo} #${prNumber} 合并。请先确保 GitHub 机器人在线后再试。`,
    };
  }

  const effectiveScopeKey = scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber });
  const mergeRes = await port.transportSupervisor.callAction("github", botId, {
    scopeKey: effectiveScopeKey,
    chatId: `${owner}/${repo}`,
    chatKind: "group",
    threadId: String(prNumber),
    action: "github.pr.merge",
    args: {
      owner,
      repo,
      pullNumber: prNumber,
      prNumber,
      number: prNumber,
      merge_method: mergeMethod,
      ...(commitTitle ? { commit_title: commitTitle } : {}),
      ...(commitMessage ? { commit_message: commitMessage } : {}),
      ...(sha ? { sha } : {}),
    },
  });
  if (!mergeRes.ok) {
    const rawErr = mergeRes.errorMessage || mergeRes.errorCode || "merge_failed";
    const mergeMeta = mergeRes as {
      conflict?: boolean;
      mergeableState?: string;
      suggestedAction?: string;
      httpStatus?: number;
      detail?: string;
    };
    const isConflict =
      mergeMeta.conflict === true ||
      mergeRes.result?.conflict === true ||
      mergeRes.errorCode === "merge_conflict" ||
      mergeMeta.httpStatus === 405 ||
      mergeMeta.httpStatus === 409 ||
      mergeRes.result?.httpStatus === 405 ||
      mergeRes.result?.httpStatus === 409;

    if (isConflict) {
      const httpStatus =
        typeof mergeMeta.httpStatus === "number"
          ? mergeMeta.httpStatus
          : typeof mergeRes.result?.httpStatus === "number"
            ? mergeRes.result.httpStatus
            : 409;
      const detail =
        asNonEmptyString(mergeMeta.detail) ??
        asNonEmptyString(mergeRes.result?.detail) ??
        rawErr;
      const prBinding =
        allBindings.find((b) => b.scopeKey === effectiveScopeKey) ??
        allBindings.find((b) => b.name === approval.payload.bindingName);
      const prUrlSuffix = `/${owner}/${repo}/pull/${prNumber}`.toLowerCase();
      const workerRuns = port.worldState.listWorkerRuns();
      const matchedWorker =
        workerRuns.find((w) => w.scopeKey === effectiveScopeKey) ??
        workerRuns.find((w) => typeof w.prUrl === "string" && w.prUrl.toLowerCase().endsWith(prUrlSuffix)) ??
        (approval.sessionId ? workerRuns.find((w) => w.sessionId === approval.sessionId) : undefined) ??
        (prBinding?.sessionId ? workerRuns.find((w) => w.sessionId === prBinding.sessionId) : undefined);

      const targetWorkerSessionId =
        matchedWorker?.sessionId ?? prBinding?.sessionId ?? approval.sessionId;
      let reopenedWorkerSessionId: string | undefined;

      if (targetWorkerSessionId) {
        reopenedWorkerSessionId = targetWorkerSessionId;
        const rebasePrompt = buildGitHubMergeConflictRebasePrompt({
          owner,
          repo,
          prNumber,
          httpStatus,
          detail,
          ...(matchedWorker?.branch ? { branch: matchedWorker.branch } : {}),
        });
        if (port.dispatchWorkerRebase) {
          try {
            await port.dispatchWorkerRebase({
              sessionId: targetWorkerSessionId,
              scopeKey: effectiveScopeKey,
              prompt: rebasePrompt,
              owner,
              repo,
              prNumber,
              ...(matchedWorker?.branch ? { branch: matchedWorker.branch } : {}),
            });
          } catch (err) {
            port.log(
              `[world] auto-dispatch rebase failed for ${targetWorkerSessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        port.recordActivity({
          kind: "action",
          status: "warning",
          platform: "github",
          scopeKey: effectiveScopeKey,
          chatLabel: prBinding?.chatLabel ?? `${owner}/${repo}`,
          sessionId: targetWorkerSessionId,
          summary: `GitHub PR ${owner}/${repo} #${prNumber} 合并冲突（HTTP ${httpStatus}），已关联 Worker 会话 ${targetWorkerSessionId} 执行 Rebase 修复`,
          detail,
        });
      }

      const nextStep = reopenedWorkerSessionId
        ? `已自动定位并唤醒关联 Worker 会话（${reopenedWorkerSessionId}${matchedWorker?.branch ? `，分支 ${matchedWorker.branch}` : ""}）执行 rebase 解决冲突并更新分支，完成后请重新发起合并审批。`
        : "下一步：请在 PR 分支执行 git fetch && git rebase 解决合并冲突并推送更新后，重新发起合并审批。";

      return {
        applied: false,
        kind: "github_pr_merge",
        conflict: true,
        suggestedAction: "reopen_worker_rebase",
        ...(reopenedWorkerSessionId ? { reopenedWorkerSessionId } : {}),
        summary: `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（合并冲突 / HTTP ${httpStatus}）：${detail}。${nextStep}`,
      };
    }

    const isPermErr = /403|forbidden|resource not accessible|permission|contents/i.test(`${mergeRes.errorCode ?? ""} ${rawErr}`);
    return {
      applied: false,
      kind: "github_pr_merge",
      summary: isPermErr
        ? `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（权限不足）：${rawErr}。请在 GitHub App 设置中确认已开通「Contents: Read & Write」与「Pull requests: Read & Write」权限。`
        : `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（${mergeRes.errorCode ?? "merge_failed"}）：${rawErr}。`,
    };
  }

  const mergeSha = asNonEmptyString(mergeRes.result?.sha);
  const prBinding = allBindings.find((b) => b.scopeKey === effectiveScopeKey) ?? allBindings.find((b) => b.name === approval.payload.bindingName);
  let receiptId: string | undefined;
  let deliveryResults: WorldApprovalDeliveryResult[] | undefined;
  if (prBinding) {
    try {
      const r = await port.deliverOutbound({
        binding: prBinding,
        chatId: `${owner}/${repo}`,
        threadId: String(prNumber),
        text: `主人已批准合并请求，已通过 ${mergeMethod} 方式完成 PR #${prNumber} 合并${mergeSha ? `（Commit SHA: \`${mergeSha.slice(0, 12)}\`）` : ""}。`,
        markdown: true,
        lease: null,
        activitySummary: `已批准并合并 GitHub PR ${owner}/${repo} #${prNumber}`,
      });
      receiptId = r.id;
      deliveryResults = [
        {
          scopeKey: prBinding.scopeKey,
          chatLabel: prBinding.chatLabel,
          delivered: r.transportDelivered !== false,
          ...(r.transportDelivered === false && r.transportError ? { reason: r.transportError } : {}),
          receiptId: r.id,
        },
      ];
    } catch {
      // Best-effort PR notification
    }
  }
  return {
    applied: true,
    kind: "github_pr_merge",
    summary: `已批准并成功合并 GitHub PR ${owner}/${repo} #${prNumber}（方式：${mergeMethod}${mergeSha ? `，SHA: ${mergeSha.slice(0, 12)}` : ""}）。`,
    ...(receiptId ? { receiptId } : {}),
    ...(deliveryResults ? { deliveryResults } : {}),
  };
}
