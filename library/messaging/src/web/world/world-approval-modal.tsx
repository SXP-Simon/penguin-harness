/**
 * Local visual approval modal for World actions:
 * cross-group sharing, group reopen authorization, external file send approval,
 * and high-risk GitHub PR merge confirmation.
 * Presents human-readable impact scope, versioned concurrency protection, and a
 * prominent post-approval confirmation/receipt banner with one-click jump to the new session.
 */
import { useState } from "react";
import { Badge, Button, EmptyState, Input, Modal, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldApprovalDeliveryResult,
  WorldApprovalKind,
  WorldApprovalRecord,
} from "../../world-vocabulary";
import { parseGitHubScopeKey } from "./world-api";

const KIND_TONE: Readonly<Record<WorldApprovalKind, "attention" | "info" | "danger">> = {
  cross_group_share: "attention",
  group_reopen: "info",
  file_send: "danger",
  github_pr_merge: "danger",
};

const KIND_FALLBACK_LABEL: Readonly<Record<WorldApprovalKind, string>> = {
  cross_group_share: "跨群信息共享",
  group_reopen: "单群重开对话",
  file_send: "外部文件发送",
  github_pr_merge: "合并 GitHub PR",
};

const MERGE_METHOD_LABELS: Readonly<Record<string, string>> = {
  squash: "squash（压缩合并 · 将多条提交压缩为 1 条提交合入目标分支）",
  merge: "merge（标准合并 · 保留全部提交历史并生成合并节点）",
  rebase: "rebase（变基合并 · 将提交线性重放到目标分支顶部）",
};

const STATUS_META = {
  pending: { label: "待你确认", tone: "attention" },
  approved: { label: "已批准", tone: "success" },
  rejected: { label: "已拒绝", tone: "neutral" },
} as const;

const PLATFORM_NAMES: Record<string, string> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub 代码仓",
};

function formatFriendlyScope(scopeKey?: string): string {
  if (!scopeKey) return "";
  const gh = parseGitHubScopeKey(scopeKey);
  if (gh) {
    const item = gh.itemNumber
      ? ` / ${gh.itemKind ? `${gh.itemKind} ` : ""}#${gh.itemNumber}`
      : "";
    return `GitHub 代码仓 · 仓库 ${gh.repo}${item}`;
  }
  const parts = scopeKey.split("/").filter(Boolean);
  if (parts.length < 4) return scopeKey;
  const platform = PLATFORM_NAMES[parts[0]!] ?? parts[0]!;
  const kind = parts[2] === "private" ? "私聊" : "群聊";
  const chat = parts[3]!;
  const topic = parts[4] === "topic" && parts[5] ? ` / 话题 ${parts[5]}` : "";
  return `${platform} · ${kind} ${chat}${topic}`;
}

function readNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

function readPositiveIntString(val: unknown): string | undefined {
  if (typeof val === "number" && Number.isInteger(val) && val > 0) return String(val);
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/^#/, "");
    if (/^\d+$/.test(cleaned) && Number(cleaned) > 0) return cleaned;
  }
  return undefined;
}

interface GitHubPrMergeMeta {
  repo?: string;
  prNumber?: string;
  mergeMethodRaw?: string;
  mergeMethodLabel: string;
  requestedBy?: string;
  commitTitle?: string;
}

function extractGitHubPrMergeMeta(item: WorldApprovalRecord): GitHubPrMergeMeta {
  const payload = item.payload ?? {};
  const parsedScope = parseGitHubScopeKey(item.sourceScopeKey || item.targetScopeKey);

  const rawOwner = readNonEmptyString(payload.owner);
  const rawRepo = readNonEmptyString(payload.repo);
  const rawRepository = readNonEmptyString(payload.repository);
  const repo =
    (rawRepo && rawRepo.includes("/") ? rawRepo : undefined) ??
    (rawOwner && rawRepo ? `${rawOwner}/${rawRepo}` : undefined) ??
    rawRepository ??
    parsedScope?.repo;

  const prNumber =
    readPositiveIntString(payload.prNumber) ??
    readPositiveIntString(payload.pullNumber) ??
    readPositiveIntString(payload.pull_number) ??
    readPositiveIntString(payload.number) ??
    readPositiveIntString(payload.issueNumber) ??
    parsedScope?.itemNumber;

  const mergeMethodRaw = (
    readNonEmptyString(payload.mergeMethod) ??
    readNonEmptyString(payload.merge_method) ??
    readNonEmptyString(payload.method)
  )?.toLowerCase();

  const mergeMethodLabel = mergeMethodRaw
    ? (MERGE_METHOD_LABELS[mergeMethodRaw] ?? mergeMethodRaw)
    : "按仓库默认合并方式";

  const requestedBy =
    readNonEmptyString(item.requestedBy) ??
    readNonEmptyString(payload.requestedBy) ??
    readNonEmptyString(payload.requested_by) ??
    readNonEmptyString(payload.senderLabel) ??
    readNonEmptyString(payload.senderId);

  const commitTitle =
    readNonEmptyString(payload.commitTitle) ?? readNonEmptyString(payload.commit_title);

  return {
    ...(repo ? { repo } : {}),
    ...(prNumber ? { prNumber } : {}),
    ...(mergeMethodRaw ? { mergeMethodRaw } : {}),
    mergeMethodLabel,
    ...(requestedBy ? { requestedBy } : {}),
    ...(commitTitle ? { commitTitle } : {}),
  };
}

export interface ApprovalResolveMeta {
  note?: string;
  viewVersion: number;
  interactionId: string;
}

export interface ApprovedResultNotice {
  kind?: WorldApprovalKind;
  applied?: boolean;
  title: string;
  summary: string;
  mergedSha?: string;
  permissionHint?: string;
  newSessionId?: string;
  deliveryResults?: WorldApprovalDeliveryResult[];
}

export function WorldApprovalModal({
  open,
  approvals,
  busyId,
  conflictBanner,
  lastApprovedResult,
  onDismissApprovedResult,
  onOpenSession,
  onClearConflict,
  onRefresh,
  onClose,
  onResolve,
}: {
  open: boolean;
  approvals: readonly WorldApprovalRecord[];
  busyId: string | null;
  conflictBanner?: string | null;
  lastApprovedResult?: ApprovedResultNotice | null;
  onDismissApprovedResult?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onClearConflict?: () => void;
  onRefresh?: () => Promise<void>;
  onClose: () => void;
  onResolve: (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => Promise<void>;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const pending = approvals.filter((a) => a.status === "pending");
  const resolved = approvals.filter((a) => a.status !== "pending");

  const makeInteractionId = (
    approvalId: string,
    decision: "approve" | "reject",
    viewVersion: number,
  ) =>
    `ui_${approvalId}_v${viewVersion}_${decision}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setRefreshing(true);
    try {
      await onRefresh();
      onClearConflict?.();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="本机敏感操作确认"
      widthClass="sm:max-w-lg"
      footer={
        <div className="flex justify-end gap-2">
          {onRefresh && (
            <Button
              variant="secondary"
              size="sm"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? "刷新中…" : "刷新最新状态"}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        {lastApprovedResult && (() => {
          const isFailure = lastApprovedResult.applied === false;
          return (
            <div
              className={`space-y-2.5 rounded-xl border p-3 ${
                isFailure
                  ? "border-red-500/40 bg-red-500/10"
                  : "border-emerald-500/40 bg-emerald-500/10"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div
                    className={`text-sm font-semibold ${
                      isFailure
                        ? "text-red-700 dark:text-red-300"
                        : "text-emerald-700 dark:text-emerald-300"
                    }`}
                  >
                    {isFailure ? "❌ 已批准，但执行失败" : "✅ 操作已批准生效"}
                  </div>
                  <div className="text-xs font-medium text-fg">{lastApprovedResult.title}</div>
                  <div className="break-words text-xs leading-relaxed text-fg-subtle">
                    {lastApprovedResult.summary}
                  </div>
                  {lastApprovedResult.mergedSha && (
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-fg">
                      <Badge tone="success" size="sm">
                        合并提交 SHA
                      </Badge>
                      <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
                        {lastApprovedResult.mergedSha}
                      </code>
                    </div>
                  )}
                  {lastApprovedResult.permissionHint && (
                    <div className="mt-1.5 rounded-lg border border-amber-500/40 bg-surface/90 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg">
                      <span className="font-medium text-amber-700 dark:text-amber-300">
                        GitHub App 权限提示：
                      </span>
                      {lastApprovedResult.permissionHint}
                    </div>
                  )}
                  {lastApprovedResult.deliveryResults &&
                    lastApprovedResult.deliveryResults.length > 0 && (
                      <div className="mt-1.5 space-y-1">
                        {lastApprovedResult.deliveryResults.map((item) => (
                          <div
                            key={item.scopeKey}
                            className="flex flex-wrap items-start gap-1.5 rounded-md border border-line/60 bg-surface/80 px-2 py-1 text-[11px]"
                          >
                            <Badge tone={item.delivered ? "success" : "attention"} size="sm">
                              {item.delivered ? "✅ 已通知进群" : "⚠️ 未发进群通知"}
                            </Badge>
                            <span className="font-medium text-fg">「{item.chatLabel}」</span>
                            {!item.delivered && item.reason && (
                              <span className="text-fg-muted">{item.reason}</span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onDismissApprovedResult?.()}
                >
                  继续留在这里
                </Button>
                {lastApprovedResult.newSessionId && onOpenSession && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      onOpenSession(lastApprovedResult.newSessionId!);
                      onDismissApprovedResult?.();
                      onClose();
                    }}
                  >
                    打开新会话 →
                  </Button>
                )}
              </div>
            </div>
          );
        })()}

        <Notice tone="info">
          遇到跨群转发消息、给群重新开新对话、向外发送文件或合并 GitHub PR 时，系统会先停下来请你点一下确认，不会擅自执行。
        </Notice>

        {conflictBanner && (
          <Notice tone="attention">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{conflictBanner}</span>
              {onRefresh && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={refreshing}
                  onClick={() => void handleRefresh()}
                >
                  {refreshing ? "刷新中…" : "刷新查看最新状态"}
                </Button>
              )}
            </div>
          </Notice>
        )}

        {pending.length === 0 ? (
          <EmptyState
            title="当前没有待确认项"
            description="当有跨群共享、重开群授权、外部文件发送或合并 GitHub PR 请求时，会在这里高亮提醒。"
          />
        ) : (
          <div className="space-y-2.5">
            {pending.map((item) => {
              const acting = busyId === item.id;
              const note = notes[item.id] ?? "";
              const viewVersion = item.viewVersion ?? 1;
              const isGitHubPrMerge = item.kind === "github_pr_merge";
              const prMergeMeta = isGitHubPrMerge ? extractGitHubPrMergeMeta(item) : null;
              const kindLabel = item.kindLabel || KIND_FALLBACK_LABEL[item.kind];
              return (
                <div
                  key={item.id}
                  className={`space-y-2.5 rounded-xl border p-3 ${
                    isGitHubPrMerge
                      ? "border-red-500/45 bg-red-500/5"
                      : "border-line bg-surface-subtle/60"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge tone={KIND_TONE[item.kind] ?? "attention"} size="sm">
                        {kindLabel}
                      </Badge>
                      {isGitHubPrMerge && (
                        <Badge tone="danger" variant="solid" size="sm">
                          高风险代码合并
                        </Badge>
                      )}
                      <span className="break-words text-sm font-medium text-fg">{item.title}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge tone="neutral" size="sm">
                        版本 v{viewVersion}
                      </Badge>
                      <Badge tone="attention" size="sm">
                        待确认
                      </Badge>
                    </div>
                  </div>

                  {isGitHubPrMerge && (
                    <Notice tone="danger">
                      <span className="text-xs leading-relaxed">
                        高风险提醒：批准后将直接合并该 PR 并改动仓库目标分支的提交历史，操作通常难以撤回，请务必核对下方仓库、PR 编号与合并方式。
                      </span>
                    </Notice>
                  )}

                  <p className="break-words text-xs leading-relaxed text-fg">{item.summary}</p>

                  {prMergeMeta && (
                    <div className="grid grid-cols-1 gap-1.5 rounded-lg border border-red-500/25 bg-surface px-2.5 py-2 text-xs sm:grid-cols-2">
                      {prMergeMeta.repo && (
                        <div className="min-w-0">
                          <span className="text-[11px] text-fg-muted">目标仓库：</span>
                          <span className="break-all font-mono text-[11px] font-medium text-fg">
                            {prMergeMeta.repo}
                          </span>
                        </div>
                      )}
                      {prMergeMeta.prNumber && (
                        <div className="min-w-0">
                          <span className="text-[11px] text-fg-muted">PR 编号：</span>
                          <span className="font-mono text-[11px] font-semibold text-fg">
                            #{prMergeMeta.prNumber}
                          </span>
                        </div>
                      )}
                      <div className="min-w-0 sm:col-span-2">
                        <span className="text-[11px] text-fg-muted">合并方式：</span>
                        <span className="break-words text-[11px] font-medium text-fg">
                          {prMergeMeta.mergeMethodLabel}
                        </span>
                      </div>
                      {prMergeMeta.requestedBy && (
                        <div className="min-w-0 sm:col-span-2">
                          <span className="text-[11px] text-fg-muted">发起人：</span>
                          <span className="break-words text-[11px] font-medium text-fg">
                            {prMergeMeta.requestedBy}
                          </span>
                        </div>
                      )}
                      {prMergeMeta.commitTitle && (
                        <div className="min-w-0 sm:col-span-2">
                          <span className="text-[11px] text-fg-muted">提交标题：</span>
                          <span className="break-words text-[11px] text-fg">
                            {prMergeMeta.commitTitle}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="rounded-lg border border-line/80 bg-surface px-2.5 py-2 text-xs">
                    <div className="font-medium text-fg-subtle">批准后会发生什么</div>
                    <div className="mt-1 break-words leading-relaxed text-fg">{item.impact}</div>
                    {(item.sourceScopeKey || item.targetScopeKey) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                        <span>涉及空间：</span>
                        {item.sourceScopeKey && (
                          <span title={item.sourceScopeKey}>
                            {formatFriendlyScope(item.sourceScopeKey)}
                          </span>
                        )}
                        {item.sourceScopeKey && item.targetScopeKey && <span>→</span>}
                        {item.targetScopeKey && (
                          <span title={item.targetScopeKey}>
                            {formatFriendlyScope(item.targetScopeKey)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <Input
                    value={note}
                    onChange={(e) =>
                      setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                    }
                    placeholder="可选：留一句备注（仅保存在本机）"
                    disabled={acting}
                  />

                  <div className="flex items-center justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={acting}
                      onClick={() =>
                        void onResolve(item.id, "reject", {
                          note: note.trim() || undefined,
                          viewVersion,
                          interactionId: makeInteractionId(item.id, "reject", viewVersion),
                        })
                      }
                    >
                      拒绝
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={acting}
                      onClick={() =>
                        void onResolve(item.id, "approve", {
                          note: note.trim() || undefined,
                          viewVersion,
                          interactionId: makeInteractionId(item.id, "approve", viewVersion),
                        })
                      }
                    >
                      {acting ? "处理中…" : "批准执行"}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {resolved.length > 0 && (
          <details className="rounded-xl border border-line/80 bg-surface-subtle/40 px-3 py-2">
            <summary className="cursor-pointer select-none text-xs font-medium text-fg-subtle">
              已处理记录（{resolved.length}）
            </summary>
            <div className="mt-2 space-y-2">
              {resolved.slice(0, 10).map((item) => {
                const st = STATUS_META[item.status];
                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-fg">{item.title}</span>
                      <span className="ml-2 text-fg-muted">{item.kindLabel}</span>
                      {item.viewVersion && (
                        <span className="ml-1.5 text-[11px] text-fg-muted">
                          (v{item.viewVersion})
                        </span>
                      )}
                      {item.resolutionNote && (
                        <div className="text-[11px] text-fg-muted">备注：{item.resolutionNote}</div>
                      )}
                    </div>
                    <Badge tone={st.tone} size="sm">
                      {st.label}
                    </Badge>
                  </div>
                );
              })}
            </div>
          </details>
        )}
      </div>
    </Modal>
  );
}
