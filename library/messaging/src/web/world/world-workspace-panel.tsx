/**
 * Unified World Workspace Panel ("World 空间与挂载"):
 * Three cohesive product views + local visual approval modal:
 * 1. World 资源树 (Bot -> Chat/Channel/DM -> Topic + local history + one-click session binding)
 * 2. 会话与整号 (Multi-to-many Session Scope routing + Agent whole-account autoSession)
 * 3. 多平台接入向导 (Zero-CLI QQ / Feishu / Telegram / Discord setup + permission checklist)
 */
import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Button,
  Notice,
  Segmented,
  Skeleton,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import * as api from "@prismshadow/penguin-web/internal";
import { useProject } from "@prismshadow/penguin-web/internal";
import type { WorldOverviewResponse, WorldScopeNode } from "../../world-vocabulary";
import {
  createWorldAccount,
  createWorldBinding,
  deleteWorldAccount,
  deleteWorldBinding,
  friendlyWorldError,
  getWorldOverview,
  patchWorldBinding,
  resolveWorldApproval,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type PatchWorldBindingPayload,
} from "./world-api";
import { WorldApprovalModal, type ApprovalResolveMeta } from "./world-approval-modal";
import { WorldBindingsView } from "./world-bindings-view";
import { WorldExplainPanel } from "./world-explain-panel";
import { WorldSetupWizard } from "./world-setup-wizard";
import { WorldTreeView } from "./world-tree-view";

type WorldSubView = "tree" | "bindings" | "explain" | "wizard";

export function WorldWorkspacePanel({
  sessionId,
  active,
  onPendingApprovalsChange,
}: {
  sessionId: string;
  active: boolean;
  onPendingApprovalsChange?: (count: number) => void;
}) {
  const { currentProject, agents, currentAgent } = useProject();
  const [subView, setSubView] = useState<WorldSubView>("tree");
  const [overview, setOverview] = useState<WorldOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalConflict, setApprovalConflict] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [availableSessions, setAvailableSessions] = useState<
    { sessionId: string; title?: string | null }[]
  >([]);

  const refresh = useCallback(async () => {
    try {
      const data = await getWorldOverview();
      setOverview(data);
      setLoadError(null);
      const pending = data.approvals.filter((a) => a.status === "pending").length;
      onPendingApprovalsChange?.(pending);
    } catch (err) {
      setLoadError(friendlyWorldError(err, "暂时无法读取 World 空间状态，请稍后重试。"));
    } finally {
      setLoading(false);
    }
  }, [onPendingApprovalsChange]);

  const refreshSessions = useCallback(async () => {
    const projectId = currentProject?.projectId;
    const agentId = currentAgent?.agentId ?? agents[0]?.agentId;
    if (!projectId || !agentId) return;
    try {
      const res = await api.listSessions(projectId, agentId, { limit: 20, excludeOrg: true }, null);
      setAvailableSessions(
        res.sessions.map((s) => ({ sessionId: s.sessionId, title: s.title })),
      );
    } catch {
      // Non-blocking: the current session option always remains available.
    }
  }, [currentProject?.projectId, currentAgent?.agentId, agents]);

  useEffect(() => {
    void refresh();
    if (!active) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [active, refresh]);

  // Load recent sessions in the current project/agent for the "关联已有会话" selector.
  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const handleCreateBinding = async (payload: CreateWorldBindingPayload) => {
    setBusy(true);
    try {
      const res = await createWorldBinding(payload);
      if (res.compatibility?.status === "degraded") {
        toastSuccess(`已关联到目标会话（提醒：${res.compatibility.reason}）`);
      } else {
        toastSuccess("已关联到目标会话");
      }
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "关联会话失败，请检查配置后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handlePatchBinding = async (name: string, patch: PatchWorldBindingPayload) => {
    setBusy(true);
    try {
      await patchWorldBinding(name, patch);
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新挂载规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBinding = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldBinding(name);
      toastSuccess("已移除该空间挂载");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除挂载失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAccount = async (payload: CreateWorldAccountPayload) => {
    setBusy(true);
    try {
      await createWorldAccount(payload);
      toastSuccess("已保存机器人整号规则");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "保存机器人规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldAccount(name);
      toastSuccess("已移除机器人整号规则");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除机器人规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSessionAndBind = async (scope: WorldScopeNode) => {
    const projectId = currentProject?.projectId;
    const agentId = currentAgent?.agentId ?? agents[0]?.agentId;
    if (!projectId || !agentId) {
      toastError("请先选择一个项目与智能体，再新建会话。");
      return;
    }
    setBusy(true);
    try {
      const current = await api.getSession(sessionId, null).catch(() => null);
      const modelPair =
        current?.session.provider && current?.session.modelId
          ? { provider: current.session.provider, modelId: current.session.modelId }
          : {};
      const created = await api.createSession(projectId, agentId, modelPair, null);
      const title = `${scope.platformLabel} · ${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
      await api.patchSession(created.session.sessionId, { title }, null).catch(() => {});
      await createWorldBinding({
        scopeKey: scope.scopeKey,
        sessionId: created.session.sessionId,
        botId: scope.botId,
        platform: scope.platform,
        chatKind: scope.chatKind,
        chatLabel: scope.chatLabel,
        ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
        on: scope.capabilities.observeAll ? "all" : "mention",
        observe: false,
        back: scope.capabilities.proactiveSend ? "send" : "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: scope.capabilities.localHistoryEnabled,
      });
      setAvailableSessions((prev) => [
        { sessionId: created.session.sessionId, title },
        ...prev.filter((s) => s.sessionId !== created.session.sessionId),
      ]);
      toastSuccess("已新建专属会话并完成关联");
      await refresh();
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      if (/default model|modelId|provider/i.test(raw)) {
        toastError("当前项目尚未配置默认模型，请先在项目设置或会话中选择模型后再新建会话。");
      } else {
        toastError(friendlyWorldError(err, "新建会话并关联失败，请稍后重试。"));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResolveApproval = async (
    id: string,
    decision: "approve" | "reject",
    meta?: ApprovalResolveMeta,
  ) => {
    setResolvingApprovalId(id);
    setApprovalConflict(null);
    try {
      const { effect, duplicate } = await resolveWorldApproval(id, decision, {
        ...(meta?.note ? { note: meta.note } : {}),
        ...(meta?.viewVersion !== undefined ? { viewVersion: meta.viewVersion } : {}),
        ...(meta?.interactionId ? { interactionId: meta.interactionId } : {}),
      });
      if (duplicate) {
        toastSuccess("该交互已幂等处理完成，无需重复执行");
      } else if (decision === "approve") {
        if (effect?.newSessionId) {
          toastSuccess(
            effect.kind === "cross_group_share"
              ? "已批准并自动切换至新共享会话"
              : "已批准并自动切换至新会话",
          );
        } else if (effect?.summary) {
          toastSuccess(effect.summary);
        } else {
          toastSuccess("已批准该操作");
        }
      } else {
        toastSuccess("已拒绝该操作");
      }
      await Promise.all([refresh(), refreshSessions()]);
    } catch (err) {
      const code = (err as { code?: string; status?: number } | null)?.code;
      const status = (err as { status?: number } | null)?.status;
      if (status === 409 || code === "stale_view" || code === "already_resolved") {
        const msg = friendlyWorldError(
          err,
          code === "stale_view"
            ? "审批视图已过期，请刷新查看最新状态。"
            : "该审批请求已由其他会话处理完成，请刷新查看最新状态。",
        );
        setApprovalConflict(msg);
      } else {
        toastError(friendlyWorldError(err, "处理审批失败，请稍后重试。"));
      }
    } finally {
      setResolvingApprovalId(null);
    }
  };

  const pendingApprovals =
    overview?.approvals.filter((a) => a.status === "pending") ?? [];
  const runtime = overview?.runtime;

  return (
    <div className="space-y-3">
      {/* Live World Runtime Status Strip */}
      {runtime && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/80 bg-surface-subtle/50 px-2.5 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={runtime.online ? "success" : "neutral"} size="sm">
              {runtime.online
                ? runtime.worldProtocolMajor !== null
                  ? `World 运行时在线 · 协议 v${runtime.worldProtocolMajor}`
                  : "World 运行时在线"
                : "World 运行时未就绪"}
            </Badge>
            <Badge tone="info" size="sm">
              {runtime.activeReceivers.length} 个机器人通道
            </Badge>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-fg-muted">
            <span>收 {runtime.inboundCount}</span>
            <span>·</span>
            <span>发 {runtime.outboundCount}</span>
          </div>
        </div>
      )}

      {/* Header action strip + Pending Approval indicator */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <Segmented<WorldSubView>
            cols={4}
            value={subView}
            onChange={setSubView}
            options={[
              { value: "tree", label: "World 资源树", shortLabel: "资源树" },
              { value: "bindings", label: "会话与账号", shortLabel: "绑定" },
              { value: "explain", label: "路由预演", shortLabel: "预演" },
              { value: "wizard", label: "多平台向导", shortLabel: "向导" },
            ]}
          />
        </div>
        <Button
          variant={pendingApprovals.length > 0 ? "primary" : "secondary"}
          size="sm"
          onClick={() => setApprovalOpen(true)}
        >
          <span>本机审批</span>
          {pendingApprovals.length > 0 && (
            <Badge tone="attention" variant="solid" size="sm">
              {pendingApprovals.length}
            </Badge>
          )}
        </Button>
      </div>

      {/* Highlight banner when approvals await user action */}
      {pendingApprovals.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              有 {pendingApprovals.length} 项敏感操作（跨群共享 / 重开授权 / 文件发送）正等待你的本机确认。
            </span>
            <Button variant="primary" size="sm" onClick={() => setApprovalOpen(true)}>
              立即审核
            </Button>
          </div>
        </Notice>
      )}

      {loadError && <Notice tone="danger">{loadError}</Notice>}

      {loading && overview === null ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : overview !== null ? (
        <>
          {subView === "tree" && (
            <WorldTreeView
              overview={overview}
              currentSessionId={sessionId}
              availableSessions={availableSessions}
              busy={busy}
              onBindSession={handleCreateBinding}
              onCreateSessionAndBind={handleCreateSessionAndBind}
              onRefresh={refresh}
              onOpenWizard={() => setSubView("wizard")}
            />
          )}

          {subView === "bindings" && (
            <WorldBindingsView
              overview={overview}
              sessionId={sessionId}
              agents={agents}
              defaultAgentId={currentAgent?.agentId ?? agents[0]?.agentId ?? "default_agent"}
              busy={busy}
              onCreateBinding={handleCreateBinding}
              onPatchBinding={handlePatchBinding}
              onDeleteBinding={handleDeleteBinding}
              onCreateAccount={handleCreateAccount}
              onDeleteAccount={handleDeleteAccount}
            />
          )}

          {subView === "explain" && <WorldExplainPanel overview={overview} />}

          {subView === "wizard" && (
            <WorldSetupWizard
              sessionId={sessionId}
              agents={agents}
              defaultAgentId={currentAgent?.agentId ?? agents[0]?.agentId ?? "default_agent"}
              busy={busy}
              onCreateAccount={handleCreateAccount}
              onCreateInitialBinding={handleCreateBinding}
              onDone={() => setSubView("tree")}
            />
          )}
        </>
      ) : null}

      <WorldApprovalModal
        open={approvalOpen}
        approvals={overview?.approvals ?? []}
        busyId={resolvingApprovalId}
        conflictBanner={approvalConflict}
        onClearConflict={() => setApprovalConflict(null)}
        onRefresh={refresh}
        onClose={() => {
          setApprovalOpen(false);
          setApprovalConflict(null);
        }}
        onResolve={handleResolveApproval}
      />
    </div>
  );
}
