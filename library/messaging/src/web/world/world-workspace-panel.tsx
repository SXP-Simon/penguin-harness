/**
 * Unified World Workspace Panel ("聊天机器人"):
 * Middle-schooler-friendly, compact-dock-ready hub for:
 * 1. 我的机器人与群 (Compact tree/switcher + auto-discovered unbound groups + 4-tab inspector + connection test)
 * 2. 回复规则 (Everyday-Chinese wakeup/delivery rules + whole-account auto-session rules)
 * 3. 模拟试跑 (Side-effect-free simulation with plain-Chinese verdicts)
 * 4. 添加机器人 (Unified 3-step setup wizard with inline connection diagnostic)
 * + Local visual approval modal with post-approval jump to the newly created session.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router";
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
import type {
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalKind,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldScopeNode,
} from "../../world-vocabulary";
import {
  claimWorldFirstOwner,
  copyWorldText,
  createWorldAccount,
  createWorldBinding,
  deleteWorldAccount,
  deleteWorldBinding,
  deleteWorldFilter,
  friendlyWorldError,
  getTransportBadgeMeta,
  getWorldOverview,
  patchWorldBinding,
  requestCrossGroupShare,
  resolveWorldApproval,
  splitScopeIndependent,
  upsertWorldFilter,
  WORLD_PLATFORM_META,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type PatchWorldBindingPayload,
  type UpsertWorldFilterInput,
} from "./world-api";
import {
  WorldApprovalModal,
  type ApprovalResolveMeta,
  type ApprovedResultNotice,
} from "./world-approval-modal";
import { WorldBindingsView } from "./world-bindings-view";
import { WorldExplainPanel } from "./world-explain-panel";
import { WorldSetupWizard } from "./world-setup-wizard";
import { WorldTreeView } from "./world-tree-view";

type WorldSubView = "tree" | "bindings" | "explain" | "wizard";

const ACTIVITY_DOT_CLASS: Readonly<Record<WorldActivityEntry["status"], string>> = {
  ok: "bg-emerald-500",
  info: "bg-sky-500",
  warning: "bg-amber-500",
  error: "bg-red-500",
};

const GITHUB_MERGE_PERMISSION_HINT =
  "请前往 GitHub App 设置 → Permissions & events → Repository permissions，将「Contents」设为「Read and write」（并确保「Pull requests」为「Read and write」），保存并在安装页面同意新权限后再试。";

function extractMergedSha(effect?: WorldApprovalEffect): string | undefined {
  if (!effect) return undefined;
  const raw = effect as unknown as Record<string, unknown>;
  for (const key of ["sha", "mergedSha", "commitSha"]) {
    const val = raw[key];
    if (typeof val === "string" && /^[0-9a-f]{7,40}$/i.test(val.trim())) {
      return val.trim();
    }
  }
  if (
    effect.kind === "github_pr_merge" &&
    typeof effect.receiptId === "string" &&
    /^[0-9a-f]{7,40}$/i.test(effect.receiptId.trim())
  ) {
    return effect.receiptId.trim();
  }
  if (typeof effect.summary === "string") {
    const labeled = /\b(?:sha|commit)\s*[:=：]?\s*`?([0-9a-f]{7,40})`?/i.exec(effect.summary);
    if (labeled?.[1]) return labeled[1];
    const ticked = /`([0-9a-f]{7,40})`/i.exec(effect.summary);
    if (ticked?.[1]) return ticked[1];
  }
  return undefined;
}

function resolveGitHubMergePermissionHint(
  kind: WorldApprovalKind | undefined,
  applied: boolean,
  summary: string,
): string | undefined {
  if (kind !== "github_pr_merge" || applied) return undefined;
  if (/403|forbidden|not accessible|contents|permission|权限/i.test(summary)) {
    return GITHUB_MERGE_PERMISSION_HINT;
  }
  return undefined;
}

const GUIDE_STORAGE_KEY = "penguin.world.guide.dismissed";

function readGuideDismissed(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem(GUIDE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeGuideDismissed(dismissed: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (dismissed) {
      window.localStorage.setItem(GUIDE_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(GUIDE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Mounted ONLY when inside a React Router tree so `useNavigate()` is always called
 * unconditionally inside a valid Router context and unit tests outside `<MemoryRouter>`
 * never throw.
 */
function RouterNavigateBridge({
  navigateRef,
}: {
  navigateRef: React.MutableRefObject<((to: string) => void) | null>;
}) {
  const navigate = useNavigate();
  navigateRef.current = (to: string) => {
    void navigate(to);
  };
  return null;
}

export function WorldWorkspacePanel({
  sessionId,
  active,
  onPendingApprovalsChange,
  onSwitchToLegacyChannels,
}: {
  sessionId: string;
  active: boolean;
  onPendingApprovalsChange?: (count: number) => void;
  onSwitchToLegacyChannels?: () => void;
}) {
  const { currentProject, agents, currentAgent } = useProject();
  const inRouter = useInRouterContext();
  const navigateRef = useRef<((to: string) => void) | null>(null);

  const [subView, setSubView] = useState<WorldSubView>("tree");
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(null);
  const [overview, setOverview] = useState<WorldOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [showTechDetails, setShowTechDetails] = useState(false);
  const [copiedCliKey, setCopiedCliKey] = useState<string | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readGuideDismissed());
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalConflict, setApprovalConflict] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [lastApprovedResult, setLastApprovedResult] = useState<ApprovedResultNotice | null>(null);
  const [availableSessions, setAvailableSessions] = useState<
    { sessionId: string; title?: string | null }[]
  >([]);

  const openSession = useCallback((targetSessionId: string) => {
    if (!targetSessionId) return;
    const targetUrl = `/chat/${encodeURIComponent(targetSessionId)}`;
    if (navigateRef.current) {
      navigateRef.current(targetUrl);
    }
  }, []);

  const dismissGuide = () => {
    setGuideDismissed(true);
    writeGuideDismissed(true);
  };

  const toggleGuide = () => {
    const nextDismissed = !guideDismissed;
    setGuideDismissed(nextDismissed);
    writeGuideDismissed(nextDismissed);
  };

  const refresh = useCallback(async () => {
    try {
      const data = await getWorldOverview();
      setOverview(data);
      setLoadError(null);
      const pending = data.approvals.filter((a) => a.status === "pending").length;
      onPendingApprovalsChange?.(pending);
    } catch (err) {
      setLoadError(friendlyWorldError(err, "暂时无法读取机器人状态，请稍后重试。"));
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

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const handleCreateBinding = async (payload: CreateWorldBindingPayload) => {
    setBusy(true);
    try {
      const res = await createWorldBinding(payload);
      if (res.compatibility?.status === "degraded") {
        toastSuccess(`已绑定到对话（提醒：${res.compatibility.reason}）`);
      } else {
        toastSuccess("已绑定到目标对话");
      }
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "绑定对话失败，请检查配置后重试。"));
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
      toastError(friendlyWorldError(err, "更新回复规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBinding = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldBinding(name);
      toastSuccess("已取消该群的对话绑定");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "取消绑定失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAccount = async (payload: CreateWorldAccountPayload) => {
    setBusy(true);
    try {
      await createWorldAccount(payload);
      toastSuccess("已保存机器人配置");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "保存机器人失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldAccount(name);
      toastSuccess("已移除机器人配置");
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除机器人失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleUpsertFilter = async (input: UpsertWorldFilterInput) => {
    setBusy(true);
    try {
      await upsertWorldFilter(input);
      toastSuccess(
        input.kind === "debounce"
          ? "已开启防连发合批规则"
          : input.direction === "outbound"
            ? `已保存被动发送脚本「${input.name}」`
            : `已保存被动接收脚本「${input.name}」`,
      );
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "保存过滤规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setBusy(true);
    try {
      await deleteWorldFilter(name);
      toastSuccess(`已移除过滤规则「${name}」`);
      await refresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "移除过滤规则失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleSplitIndependent = async (
    scopeKey: string,
  ): Promise<{ newSessionId?: string; summary?: string } | void> => {
    setBusy(true);
    try {
      const res = await splitScopeIndependent(scopeKey);
      toastSuccess(res.summary || "已为该群拆出独立对话，不再与其他群共享上下文");
      await Promise.all([refresh(), refreshSessions()]);
      return { newSessionId: res.newSessionId, summary: res.summary };
    } catch (err) {
      toastError(friendlyWorldError(err, "拆成独立对话失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestCrossGroupShare = async (
    scopeKey: string,
    targetScopeKey?: string,
  ): Promise<void> => {
    setBusy(true);
    try {
      await requestCrossGroupShare(scopeKey, targetScopeKey);
      await refresh();
      setApprovalOpen(true);
      toastSuccess("已发起跨群共享审批，请在弹窗中确认");
    } catch (err) {
      toastError(friendlyWorldError(err, "发起跨群共享审批失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const handleClaimFirstOwner = async (
    claim: WorldPendingOwnerClaim,
  ): Promise<ClaimWorldFirstOwnerResponse> => {
    setBusy(true);
    try {
      const res = await claimWorldFirstOwner({
        platform: claim.platform,
        botId: claim.botId,
        senderId: claim.senderId,
        ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
        bindPrivateChat: true,
      });
      const senderDisplay = claim.senderLabel?.trim()
        ? claim.senderLabel.trim().startsWith("@")
          ? claim.senderLabel.trim()
          : `@${claim.senderLabel.trim()}`
        : claim.senderId;
      toastSuccess(
        res.summary ||
          res.message ||
          `已确认「${senderDisplay}」为「${claim.botLabel}」的可信主人并自动开启私聊`,
      );
      await Promise.all([refresh(), refreshSessions()]);
      return res;
    } catch (err) {
      toastError(friendlyWorldError(err, "确认认主失败，请稍后重试。"));
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCli = async (key: string, commandText: string) => {
    const ok = await copyWorldText(commandText);
    if (ok) {
      setCopiedCliKey(key);
      window.setTimeout(() => {
        setCopiedCliKey((prev) => (prev === key ? null : prev));
      }, 2_000);
    }
  };

  const handleCreateSessionAndBind = async (scope: WorldScopeNode) => {
    const projectId = currentProject?.projectId;
    const agentId = currentAgent?.agentId ?? agents[0]?.agentId;
    if (!projectId || !agentId) {
      toastError("请先选择一个项目与智能体，再新建专属对话。");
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
      toastSuccess("已为该群新建专属对话并完成绑定");
      await refresh();
    } catch (err) {
      const raw = err instanceof Error ? err.message : "";
      if (/default model|modelId|provider/i.test(raw)) {
        toastError("当前项目尚未配置默认模型，请先在项目设置或对话中选择模型后再新建。");
      } else {
        toastError(friendlyWorldError(err, "新建专属对话失败，请稍后重试。"));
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
    const matchingApproval = overview?.approvals.find((a) => a.id === id);
    try {
      const { approval, effect, duplicate } = await resolveWorldApproval(id, decision, {
        ...(meta?.note ? { note: meta.note } : {}),
        ...(meta?.viewVersion !== undefined ? { viewVersion: meta.viewVersion } : {}),
        ...(meta?.interactionId ? { interactionId: meta.interactionId } : {}),
      });
      if (duplicate) {
        toastSuccess("该操作已经处理过，无需重复执行");
      } else if (decision === "approve") {
        const effectiveKind = effect?.kind ?? approval?.kind ?? matchingApproval?.kind;
        const applied = effect ? effect.applied !== false : true;
        const title = approval?.title ?? matchingApproval?.title ?? "本机审批操作";
        const summary =
          effect?.summary ||
          (effect?.newSessionId
            ? "已为该群切换至全新对话，原聊天记录已安全保留。"
            : "已按你的确认执行完成。");
        const mergedSha = applied ? extractMergedSha(effect) : undefined;
        const permissionHint = resolveGitHubMergePermissionHint(effectiveKind, applied, summary);
        setLastApprovedResult({
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          applied,
          title,
          summary,
          ...(mergedSha ? { mergedSha } : {}),
          ...(permissionHint ? { permissionHint } : {}),
          ...(effect?.newSessionId ? { newSessionId: effect.newSessionId } : {}),
          ...(effect?.deliveryResults && effect.deliveryResults.length > 0
            ? { deliveryResults: effect.deliveryResults }
            : {}),
        });
        if (!applied) {
          toastError(summary);
        } else {
          toastSuccess(effect?.newSessionId ? "已批准并生成新对话" : summary);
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
        const errMsg = friendlyWorldError(err, "处理审批失败，请稍后重试。");
        if (decision === "approve" && matchingApproval?.kind === "github_pr_merge") {
          const rawMessage = err instanceof Error && err.message ? err.message : errMsg;
          const permissionHint = resolveGitHubMergePermissionHint(
            "github_pr_merge",
            false,
            rawMessage,
          );
          setLastApprovedResult({
            kind: "github_pr_merge",
            applied: false,
            title: matchingApproval.title || "合并 GitHub PR",
            summary: rawMessage,
            ...(permissionHint ? { permissionHint } : {}),
          });
        }
        toastError(errMsg);
      }
    } finally {
      setResolvingApprovalId(null);
    }
  };

  const pendingApprovals =
    (overview?.approvals ?? []).filter((a) => a.status === "pending");
  const pendingOwners = overview?.pendingOwners ?? [];
  const pendingQuestions = (overview?.questions ?? []).filter((q) => q.status === "pending");
  const recentActivity = overview?.recentActivity ?? [];
  const runtime = overview?.runtime;
  const botCount = overview?.bots?.length ?? runtime?.activeReceivers?.length ?? 0;
  const serviceOnline = runtime ? runtime.online : overview !== null;
  const summaryTransportBot =
    overview?.bots.find((b) => b.transportState === "error") ??
    overview?.bots.find(
      (b) => b.transportState === "reconnecting" || b.transportState === "connecting",
    ) ??
    overview?.bots.find((b) => b.transportState === "connected") ??
    overview?.bots[0] ??
    null;
  const summaryTransportBadge = summaryTransportBot
    ? getTransportBadgeMeta(summaryTransportBot)
    : null;
  const sampleScope =
    (selectedScopeKey
      ? overview?.scopes?.find((s) => s.scopeKey === selectedScopeKey)
      : undefined) ?? overview?.scopes?.[0];
  const sampleScopeKey = sampleScope?.scopeKey || "qq/10088001/group/demo";
  const sampleAccountName =
    overview?.bots?.[0]?.accountName || overview?.accounts?.[0]?.name || "qq-10088001";
  const serverOrigin =
    typeof window !== "undefined" &&
    window.location?.origin &&
    /^https?:\/\//.test(window.location.origin)
      ? window.location.origin
      : "http://localhost:7378";
  const cliPrefix = `penguin world --server ${serverOrigin}`;
  const platformCliCommands =
    sampleScope?.platform === "qq"
      ? [
          {
            id: "action",
            label: "实网核验当前 QQ 群权限状态",
            cmd: `${cliPrefix} call qq.group.state ${sampleScopeKey}`,
          },
        ]
      : sampleScope?.platform === "github"
        ? [
            {
              id: "action",
              label: "查看当前 GitHub Issue / PR 详情",
              cmd: `${cliPrefix} call github.issue.info ${sampleScopeKey}`,
            },
            {
              id: "gh-pr-files",
              label: "查看当前 PR 的改动文件列表",
              cmd: `${cliPrefix} call github.pr.files ${sampleScopeKey}`,
            },
            {
              id: "gh-pr-checks",
              label: "查看当前 PR 的 CI 检查与可合并状态",
              cmd: `${cliPrefix} call github.pr.checks ${sampleScopeKey}`,
            },
          ]
        : sampleScope?.platform === "discord"
          ? [
              {
                id: "discord-commands-sync",
                label: "同步当前 Discord Slash 斜杠指令",
                cmd: `${cliPrefix} call discord.commands.sync ${sampleScopeKey}`,
              },
              {
                id: "explain",
                label: "无副作用演练当前频道路由规则",
                cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention`,
              },
            ]
          : [
              {
                id: "explain",
                label: "无副作用演练当前群路由规则",
                cmd: `${cliPrefix} explain --scope ${sampleScopeKey} --mention`,
              },
            ];
  const cliCommands = [
    { id: "auth-status", label: "查看全部机器人接入与主人授权状态", cmd: `${cliPrefix} auth status` },
    {
      id: "auth-set-prompt",
      label: "终端安全无回显录入 Telegram 凭据",
      cmd: `${cliPrefix} auth set telegram --prompt`,
    },
    {
      id: "auth-onetime",
      label: "生成一次性本机凭据提交链接",
      cmd: `${cliPrefix} auth onetime telegram`,
    },
    { id: "ls", label: "查看所有群与机器人", cmd: `${cliPrefix} ls` },
    { id: "filter-ls", label: "查看被动收发过滤脚本与防连发合批规则", cmd: `${cliPrefix} filter ls` },
    { id: "workers-ls", label: "查看活跃与最近完成的 Worker 运行状态", cmd: `${cliPrefix} workers ls` },
    { id: "cursor-ls", label: "查看各群持久化已读游标", cmd: `${cliPrefix} cursor ls` },
    {
      id: "history",
      label: "查看最近 20 条记录",
      cmd: `${cliPrefix} history ${sampleScopeKey} --limit 20`,
    },
    {
      id: "call-reply",
      label: "按消息 ID 显式原路回复",
      cmd: `${cliPrefix} call reply ${sampleScopeKey} --to <eventId> --text "收到"`,
    },
    ...platformCliCommands,
    {
      id: "controllers",
      label: "查看可信主人与最近发言成员",
      cmd: `${cliPrefix} controllers ls ${sampleAccountName}`,
    },
    {
      id: "security",
      label: "查看普通群友安全档位",
      cmd: `${cliPrefix} security get ${sampleAccountName}`,
    },
    {
      id: "approvals",
      label: "查看待确认本机审批",
      cmd: `${cliPrefix} approvals ls`,
    },
    { id: "guide", label: "查看多群与 Router-Worker 场景指南", cmd: `${cliPrefix} guide` },
  ];
  const allCliCommandsText = cliCommands.map((c) => c.cmd).join("\n");

  return (
    <div className="space-y-2.5">
      {inRouter && <RouterNavigateBridge navigateRef={navigateRef} />}

      {/* Compact single-row status bar */}
      <div className="rounded-lg border border-line/80 bg-surface-subtle/50 px-2.5 py-1.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-fg">
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  serviceOnline ? "bg-emerald-500" : "bg-fg-muted/50"
                }`}
                aria-hidden="true"
              />
              {serviceOnline ? "机器人服务运行中" : "机器人服务未就绪"}
            </span>
            <span className="text-[11px] text-fg-muted">
              {botCount} 个机器人
              {runtime ? ` · 收 ${runtime.inboundCount} / 发 ${runtime.outboundCount}` : ""}
            </span>
            {summaryTransportBadge && (
              <Badge tone={summaryTransportBadge.tone} size="sm">
                {summaryTransportBadge.label}
              </Badge>
            )}
            {(runtime?.queuedDispatchCount ?? 0) > 0 && (
              <Badge tone="attention" size="sm">
                排队中 {runtime!.queuedDispatchCount}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowActivity((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle hover:bg-surface hover:text-fg"
            >
              {recentActivity.length > 0 && (
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500"
                  aria-hidden="true"
                />
              )}
              <span>最近动态 ({recentActivity.length})</span>
            </button>
            <button
              type="button"
              onClick={toggleGuide}
              className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle hover:bg-surface hover:text-fg"
            >
              ? 新手引导
            </button>
            <button
              type="button"
              onClick={() => setShowTechDetails((v) => !v)}
              className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-surface hover:text-fg"
            >
              {showTechDetails ? "收起技术详情" : "技术详情"}
            </button>
          </div>
        </div>

        {/* Collapsible Live Activity Drawer */}
        {showActivity && (
          <div className="mt-1.5 space-y-1.5 border-t border-line/60 pt-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-fg">实时动态日志</span>
              <span className="text-fg-muted">最近 {recentActivity.length} 条</span>
            </div>
            {recentActivity.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line bg-surface px-2.5 py-2 text-[11px] text-fg-muted">
                发一条消息或在群里 @ 机器人，这里会实时显示每一步发生了什么
              </div>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                {recentActivity.slice(0, 15).map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-lg border border-line/60 bg-surface px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                            ACTIVITY_DOT_CLASS[entry.status] ?? "bg-fg-muted"
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate font-medium text-fg">{entry.summary}</span>
                        {entry.platform && (
                          <Badge
                            tone={WORLD_PLATFORM_META[entry.platform]?.tone ?? "neutral"}
                            size="sm"
                          >
                            {WORLD_PLATFORM_META[entry.platform]?.badgeLabel ?? entry.platform}
                          </Badge>
                        )}
                        {entry.chatLabel && (
                          <Badge tone="neutral" size="sm">
                            {entry.chatLabel}
                          </Badge>
                        )}
                      </div>
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {new Date(entry.at).toLocaleTimeString()}
                      </span>
                    </div>
                    {entry.detail && (
                      <div className="mt-0.5 pl-3.5 leading-relaxed text-fg-muted">
                        {entry.detail}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {showTechDetails && (
          <div className="mt-1.5 space-y-2 border-t border-line/60 pt-1.5 text-[11px] text-fg-muted">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                World 协议 v{runtime?.worldProtocolMajor ?? 1} ·{" "}
                {runtime?.worldFeatures.length ?? 0} 项能力
              </span>
              {runtime && <span>· 活跃通道 {runtime.activeReceivers.length}</span>}
              {runtime && <span>· 规则 {runtime.bindingCount} 条</span>}
            </div>

            {/* Developer World CLI Copy Card */}
            <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-fg">World CLI 快捷命令（开发者可用）</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleCopyCli("all", allCliCommandsText)}
                >
                  {copiedCliKey === "all" ? "已复制" : "复制命令"}
                </Button>
              </div>
              <div className="text-[11px] text-fg-muted">
                既可直接运行独立 <code className="font-mono text-fg">world</code> 命令，也可通过{" "}
                <code className="font-mono text-fg">penguin world &lt;命令&gt;</code> 统一调用。
              </div>
              <div className="space-y-1">
                {cliCommands.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-line/50 bg-surface-subtle/50 px-2 py-1"
                  >
                    <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-fg">
                      {item.cmd}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyCli(item.id, item.cmd)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-fg-subtle hover:bg-surface hover:text-fg"
                    >
                      {copiedCliKey === item.id ? "已复制" : "复制"}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Dismissible 3-step beginner onboarding card */}
      {!guideDismissed && (
        <div className="space-y-2 rounded-xl border border-accent/30 bg-accent/5 p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-fg">3 步看懂怎么用</span>
            <Button variant="secondary" size="sm" onClick={dismissGuide}>
              我知道了，先收起
            </Button>
          </div>
          <ol className="space-y-1 text-[11px] leading-relaxed text-fg-subtle">
            <li>
              <strong className="text-fg">① 添加机器人：</strong>
              选 QQ / 微信 / 飞书 / Telegram / Discord / GitHub，支持手机扫码或填密钥一键检测
            </li>
            <li>
              <strong className="text-fg">② 群里发句话：</strong>
              把机器人拉进群发一条消息，群聊就会自动出现在下面（默认不会乱插嘴）
            </li>
            <li>
              <strong className="text-fg">③ 给群配对话：</strong>
              每个群可以配一个独立 AI 对话互不串话，也可以多个群共用一个
            </li>
          </ol>
        </div>
      )}

      {/* 4 plain-Chinese sub-tabs + Pending Approval button */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-[260px] flex-1 overflow-x-auto">
          <Segmented<WorldSubView>
            cols={4}
            value={subView}
            onChange={setSubView}
            options={[
              { value: "tree", label: "我的机器人与群", shortLabel: "机器人与群" },
              { value: "bindings", label: "回复规则", shortLabel: "规则" },
              { value: "explain", label: "模拟试跑", shortLabel: "试跑" },
              { value: "wizard", label: "添加机器人", shortLabel: "添加" },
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
            <div className="flex flex-wrap items-center gap-1.5">
              <span>
                有 {pendingApprovals.length} 项敏感操作（跨群共享 / 重开对话 / 发送文件 / 合并 GitHub PR）正等待你点确认。
              </span>
              {pendingApprovals.some((a) => a.kind === "github_pr_merge") && (
                <Badge tone="danger" size="sm">
                  合并 GitHub PR
                </Badge>
              )}
            </div>
            <Button variant="primary" size="sm" onClick={() => setApprovalOpen(true)}>
              立即审核
            </Button>
          </div>
        </Notice>
      )}

      {/* Subtle top cue when first-message owner claim awaits confirmation on another sub-tab */}
      {subView !== "tree" && pendingOwners.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              👋 收到 {pendingOwners.length} 位用户的首次打招呼，正等待你确认设为本机可信主人并开启私聊。
            </span>
            <Button variant="primary" size="sm" onClick={() => setSubView("tree")}>
              前往认主
            </Button>
          </div>
        </Notice>
      )}

      {/* Subtle top cue when world_ask_user questions await desktop answer on another sub-tab */}
      {subView !== "tree" && pendingQuestions.length > 0 && (
        <Notice tone="attention">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              ❓ 有 {pendingQuestions.length} 个待确认提问正等待你点选回答。
            </span>
            <Button variant="primary" size="sm" onClick={() => setSubView("tree")}>
              前往回答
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
              onUpdateAccount={handleCreateAccount}
              onSplitIndependent={(scope) => handleSplitIndependent(scope.scopeKey)}
              onRequestCrossGroupShare={(scope, targetScopeKey) =>
                handleRequestCrossGroupShare(scope.scopeKey, targetScopeKey)
              }
              onClaimFirstOwner={handleClaimFirstOwner}
              onUpsertFilter={handleUpsertFilter}
              onDeleteFilter={handleDeleteFilter}
              onSelectScopeKey={setSelectedScopeKey}
              onOpenSession={openSession}
              onRefresh={refresh}
              onOpenWizard={() => setSubView("wizard")}
            />
          )}

          {subView === "bindings" && (
            <WorldBindingsView
              overview={overview}
              sessionId={sessionId}
              availableSessions={availableSessions}
              agents={agents}
              defaultAgentId={currentAgent?.agentId ?? agents[0]?.agentId ?? "default_agent"}
              busy={busy}
              onCreateBinding={handleCreateBinding}
              onPatchBinding={handlePatchBinding}
              onDeleteBinding={handleDeleteBinding}
              onCreateAccount={handleCreateAccount}
              onDeleteAccount={handleDeleteAccount}
              onSplitIndependent={handleSplitIndependent}
              onOpenSession={openSession}
            />
          )}

          {subView === "explain" && <WorldExplainPanel overview={overview} />}

          {subView === "wizard" && (
            <WorldSetupWizard
              overview={overview}
              sessionId={sessionId}
              agents={agents}
              defaultAgentId={currentAgent?.agentId ?? agents[0]?.agentId ?? "default_agent"}
              busy={busy}
              onCreateAccount={handleCreateAccount}
              onCreateInitialBinding={handleCreateBinding}
              onSwitchToLegacyChannels={onSwitchToLegacyChannels}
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
        lastApprovedResult={lastApprovedResult}
        onDismissApprovedResult={() => setLastApprovedResult(null)}
        onOpenSession={openSession}
        onClearConflict={() => setApprovalConflict(null)}
        onRefresh={refresh}
        onClose={() => {
          setApprovalOpen(false);
          setApprovalConflict(null);
          setLastApprovedResult(null);
        }}
        onResolve={handleResolveApproval}
      />
    </div>
  );
}
