/**
 * Local visual approval modal for World actions:
 * cross-group sharing, group reopen authorization, and external file send approval.
 * Presents human-readable impact scope, versioned concurrency protection, and a
 * prominent post-approval confirmation banner with one-click jump to the new session.
 */
import { useState } from "react";
import { Badge, Button, EmptyState, Input, Modal, Notice } from "@prismshadow/penguin-ui";
import type {
  WorldApprovalDeliveryResult,
  WorldApprovalRecord,
} from "../../world-vocabulary";
import { parseGitHubScopeKey } from "./world-api";

const KIND_TONE = {
  cross_group_share: "attention",
  group_reopen: "info",
  file_send: "danger",
} as const;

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
    const item = gh.itemNumber ? ` / #${gh.itemNumber}` : "";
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

export interface ApprovalResolveMeta {
  note?: string;
  viewVersion: number;
  interactionId: string;
}

export interface ApprovedResultNotice {
  title: string;
  summary: string;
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
        {lastApprovedResult && (
          <div className="space-y-2.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                  ✅ 操作已批准生效
                </div>
                <div className="text-xs font-medium text-fg">{lastApprovedResult.title}</div>
                <div className="text-xs leading-relaxed text-fg-subtle">
                  {lastApprovedResult.summary}
                </div>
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
        )}

        <Notice tone="info">
          遇到跨群转发消息、给群重新开新对话或向外发送文件时，系统会先停下来请你点一下确认，不会擅自执行。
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
            description="当有跨群共享、重开群授权或外部文件发送请求时，会在这里高亮提醒。"
          />
        ) : (
          <div className="space-y-2.5">
            {pending.map((item) => {
              const acting = busyId === item.id;
              const note = notes[item.id] ?? "";
              const viewVersion = item.viewVersion ?? 1;
              return (
                <div
                  key={item.id}
                  className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/60 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge tone={KIND_TONE[item.kind]} size="sm">
                        {item.kindLabel}
                      </Badge>
                      <span className="text-sm font-medium text-fg">{item.title}</span>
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

                  <p className="text-xs leading-relaxed text-fg">{item.summary}</p>

                  <div className="rounded-lg border border-line/80 bg-surface px-2.5 py-2 text-xs">
                    <div className="font-medium text-fg-subtle">批准后会发生什么</div>
                    <div className="mt-1 leading-relaxed text-fg">{item.impact}</div>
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
