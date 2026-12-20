// @vitest-environment jsdom
/**
 * Product UI tests for the Round 4 Beginner-Friendly World Workspace Panel ("聊天机器人"):
 * - Defaults to "聊天机器人" tab directly (with "旧版单会话通道" as secondary tab).
 * - Compact single-row status header + dismissible "3 步看懂怎么用" onboarding banner persisted in localStorage.
 * - Compact split-pane tree toggle ("收起列表，专心看详情" <-> "展开全部机器人与群"),
 *   auto-discovered unbound group highlight ("刚发现 · 待绑定"), and 4-tab Scope Inspector
 *   (概览与连接 + 一键检测连接 staged diagnostic, 关联对话 + 打开对话跳转, 本机记录 + 清空记录, 投递状态).
 * - Plain-Chinese "回复规则", side-effect-free "模拟试跑", and unified 3-step "添加机器人" wizard.
 * - Visual Approval Modal with versioned 409 conflict guard AND post-approval "打开新会话 →" jump!
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement as h, Fragment } from "react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { MessagingPanel } from "@prismshadow/penguin-library-messaging/web/messaging-panel";
import {
  WorldOnboardCard,
  parseWorldOnboardResult,
  registerWorldOnboardInlineCard,
} from "@prismshadow/penguin-library-messaging/web/world/world-onboard-card";
import { listWorldFilters } from "@prismshadow/penguin-library-messaging/web/world/world-api";
import { SessionWorkGroup } from "@prismshadow/penguin-library-session/web/chat/work-group";
import type { StreamRenderContext } from "@prismshadow/penguin-library-session/web/chat/message-stream";
import type { ToolCallItem } from "../src/lib/amsp/stream-model";
import { ChatSessionContext, type ChatSession } from "../src/lib/chat-session";
import { ProjectProvider } from "../src/state/project";
import { json, stubFetch } from "./helpers/fetch";
import { button, click, mount, run, switchNamed, type, unmountAll, waitFor } from "./helpers/dom";
import { stubLocalStorage } from "./helpers/storage";

const inProject = (...children: ReactNode[]) =>
  h(ProjectProvider, null, h(Fragment, null, ...children));

function makeMockChatSession(prefillComposer: (text: string) => void): ChatSession {
  return {
    projectId: "proj",
    selected: null,
    draft: false,
    draftWorkspace: null,
    fileOpenRequest: null,
    settledTurnSignal: 0,
    addComposerReference: () => {},
    prefillComposer,
  };
}

const inProjectWithChatSession = (
  prefillComposer: (text: string) => void,
  ...children: ReactNode[]
) =>
  h(
    ProjectProvider,
    null,
    h(
      ChatSessionContext.Provider,
      { value: makeMockChatSession(prefillComposer) },
      h(Fragment, null, ...children),
    ),
  );

function LocationProbe() {
  const loc = useLocation();
  return h("div", { "data-testid": "router-location" }, loc.pathname);
}

const inRoutedProject = (initialPath: string, ...children: ReactNode[]) =>
  h(
    MemoryRouter,
    { initialEntries: [initialPath] },
    h(
      Routes,
      null,
      h(Route, {
        path: "*",
        element: h(ProjectProvider, null, h(Fragment, null, h(LocationProbe), ...children)),
      }),
    ),
  );

function stubWorldServer(
  opts: {
    conflictOnResolve?: boolean;
    approvalNewSessionId?: string;
    approvalsOverride?: Array<Record<string, unknown>>;
    approvalResolveHandler?: (
      id: string,
      body: Record<string, unknown>,
    ) => { status?: number; payload: Record<string, unknown> };
    sharedIsolation?: boolean;
    botsOverride?: Array<Record<string, unknown>>;
    scopesOverride?: Array<Record<string, unknown>>;
    bindingsOverride?: Array<Record<string, unknown>>;
    cursorsOverride?: Array<Record<string, unknown>>;
    pendingOwnersOverride?: Array<Record<string, unknown>>;
    filtersOverride?: Array<Record<string, unknown>>;
    workersOverride?: Array<Record<string, unknown>>;
    questionsOverride?: Array<Record<string, unknown>>;
    runtimeOverride?: Record<string, unknown>;
    historySource?: "remote" | "local_db" | "none";
    historyNotice?: string;
    historyAttachments?: Array<Record<string, unknown>>;
    liveProbeMode?: "live" | "local";
    liveProbeIdentity?: string;
  } = {},
) {
  let approvalResolved = false;
  let purged = false;
  let conflictMode = opts.conflictOnResolve === true;
  let sharedMode = opts.sharedIsolation === true;
  let memberToolPolicy: "chat_only" | "workspace_readonly" | "inherit" = "chat_only";
  let turnProgressMode: "off" | "reaction" | "live_edit" = "reaction";
  let lastSecurityPatchRequest: Record<string, unknown> | null = null;
  let stopRequests: Array<Record<string, unknown>> = [];
  let relayRequests: Array<Record<string, unknown>> = [];
  let questionAnswerRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
  let questions: Array<Record<string, unknown>> = opts.questionsOverride
    ? opts.questionsOverride.map((q) => ({ ...q }))
    : [];
  let controllers: Array<{
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
    grantedAt: string;
  }> = [];
  const baseRecentSpeakers = [
    {
      senderId: "qq_openid_helian_001",
      senderLabel: "Helian Nuits",
      platform: "telegram" as const,
      botId: "bot42",
      scopeKey: "telegram/bot42/group/-10088/topic/7",
      chatLabel: "核心研发群",
      messageCount: 4,
      lastSeenAt: "2026-12-19T08:15:00Z",
    },
  ];
  let testCalls = 0;
  let lastTestRequest: Record<string, unknown> | null = null;
  let lastCreateAccountRequest: Record<string, unknown> | null = null;
  let splitCalls = 0;
  let shareRequestCalls = 0;
  let shareApprovalCreated = false;
  let lastShareTarget: string | undefined;
  let pendingOwners: Array<Record<string, unknown>> = opts.pendingOwnersOverride
    ? [...opts.pendingOwnersOverride]
    : [];
  let lastClaimOwnerRequest: Record<string, unknown> | null = null;
  let filters: Array<Record<string, unknown>> = opts.filtersOverride
    ? [...opts.filtersOverride]
    : [];
  const workers: Array<Record<string, unknown>> = opts.workersOverride
    ? [...opts.workersOverride]
    : [];
  let lastUpsertFilterRequest: Record<string, unknown> | null = null;
  let deletedFilterNames: string[] = [];

  stubFetch(({ path, method, query, body }) => {
    if (path === "/api/projects") {
      return json({
        projects: [
          {
            projectId: "proj",
            name: "Project",
            role: "owner",
            ownerUserId: "admin",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
    }
    if (path === "/api/projects/proj/agents") {
      return json({
        agents: [{ agentId: "agent-ops", name: "运维助手" }],
      });
    }
    if (path.startsWith("/api/projects/proj/agents/")) {
      return json({ sessions: [{ sessionId: "s1", title: "研发主对话" }] });
    }
    if (path === "/api/world/accounts/test" && method === "POST") {
      testCalls += 1;
      const req = (body ?? {}) as { platform?: string; botId?: string; liveProbe?: boolean };
      lastTestRequest = req as Record<string, unknown>;
      return json({
        ok: true,
        platform: req.platform ?? "telegram",
        botId: req.botId ?? "bot42",
        status: "healthy",
        statusLabel: "连接正常",
        stage: "message.send",
        stageLabel: "发送回复消息",
        title: "连接检测通过",
        summary: "密钥、权限和平台连接全部正常，可以放心使用。",
        checkedAt: "2026-12-18T10:10:00Z",
        referenceId: `diag_${testCalls}`,
        probeMode: opts.liveProbeMode ?? (req.liveProbe ? "live" : "local"),
        ...(opts.liveProbeIdentity ? { identityLabel: opts.liveProbeIdentity } : {}),
        steps: [
          {
            stage: "credential.verify",
            stageLabel: "验证机器人密钥",
            status: "passed",
            detail: "已找到保存的本机密钥，格式正确。",
          },
          {
            stage: "permission.check",
            stageLabel: "检查平台权限",
            status: "passed",
            detail: "权限核对完成。",
          },
          {
            stage: "connection.start",
            stageLabel: "连接平台服务",
            status: "passed",
            detail: "机器人长连接运行中。",
          },
          {
            stage: "message.receive",
            stageLabel: "接收群聊/私聊消息",
            status: "passed",
            detail: "已可正常接收群聊和私聊消息。",
          },
          {
            stage: "message.send",
            stageLabel: "发送回复消息",
            status: "passed",
            detail: "回复发送通道就绪。",
          },
        ],
        copyText: `platform=${req.platform ?? "telegram"} botId=${req.botId ?? "bot42"} status=healthy`,
      });
    }
    if (path === "/api/world/accounts" && method === "POST") {
      lastCreateAccountRequest = (body ?? {}) as Record<string, unknown>;
      return json({
        account: {
          name: "new-account",
          ...(lastCreateAccountRequest ?? {}),
          createdAt: "2026-12-18T10:12:00Z",
          updatedAt: "2026-12-18T10:12:00Z",
        },
      });
    }
    if (path === "/api/world/auth/claim-owner" && method === "POST") {
      const req = (body ?? {}) as {
        platform?: string;
        botId?: string;
        senderId?: string;
        label?: string;
        bindPrivateChat?: boolean;
      };
      lastClaimOwnerRequest = req as Record<string, unknown>;
      pendingOwners = pendingOwners.filter(
        (p) =>
          !(p.platform === req.platform && p.botId === req.botId && p.senderId === req.senderId),
      );
      return json({
        ok: true,
        accountName: `${req.platform ?? "telegram"}-${req.botId ?? "bot42"}`,
        senderId: req.senderId,
        label: req.label,
        boundPrivateChat: req.bindPrivateChat !== false,
        sessionId: "s-private-owner-1",
        summary: `已确认「@${req.label ?? req.senderId}」为本机可信主人并自动开启私聊。`,
      });
    }
    if (path === "/api/world/overview") {
      return json({
        runtime: {
          online: true,
          startedAt: "2026-12-18T09:00:00Z",
          uptimeMs: 3600000,
          worldProtocolMajor: 1,
          worldRuntimePath: "/world-im",
          worldFeatures: ["setup.guide", "diagnostics", "explain"],
          activeReceivers: [
            {
              platform: "telegram",
              botId: "bot42",
              mode: "polling",
              connection: "connected",
              scopeCount: 2,
              viaWorldRuntime: true,
            },
          ],
          bindingCount: 1,
          accountCount: 1,
          inboundCount: 12,
          outboundCount: 8,
          lastEventAt: "2026-12-18T10:06:00Z",
          ...(opts.runtimeOverride ?? {}),
        },
        bots: opts.botsOverride ?? [
          {
            botId: "bot42",
            accountName: "acc-tg-42",
            platform: "telegram",
            platformLabel: "Telegram",
            label: "研发通知机器人",
            state: "connected",
            statusLabel: "已就绪",
            hint: "已开启自动按群建会话",
            autoSession: true,
            agentId: "agent-ops",
            scopeCount: 2,
            hasCredentials: true,
            controllers: [...controllers],
            memberToolPolicy,
            turnProgressMode,
            recentSpeakers: baseRecentSpeakers.map((s) => ({
              ...s,
              isTrusted: controllers.some((c) => c.senderId === s.senderId),
            })),
          },
        ],
        scopes: opts.scopesOverride ?? [
          {
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            botId: "bot42",
            platform: "telegram",
            platformLabel: "Telegram",
            chatKind: "group",
            chatLabel: "核心研发群",
            topicLabel: "发布频道",
            statusLabel: "已挂载",
            hint: "已开启本机局部历史",
            capabilities: {
              mentionOnly: false,
              observeAll: true,
              proactiveSend: true,
              localHistoryEnabled: true,
              localHistoryCount: purged ? 0 : 1,
            },
            capabilityMatrix: [
              {
                key: "reply",
                label: "回复原消息",
                category: "core",
                status: "allowed",
                statusLabel: "✅ 可用",
                reason: "可以在原消息回复窗口内直接回应群成员。",
                ttlMs: 300_000,
              },
              {
                key: "proactive_send",
                label: "主动发群消息",
                category: "optional",
                status: "locked",
                statusLabel: "🔒 未开通",
                reason: "当前规则仅允许被动回复，尚未开通主动推送。",
                unlockHint: "在「回复规则」里把回复方式切到「直接发群里」即可开启。",
              },
              {
                key: "qq.group.state",
                label: "QQ 群状态通知",
                category: "platform",
                status: "unsupported",
                statusLabel: "⛔ 平台不支持",
                reason: "Telegram 平台不提供 QQ 专属群状态事件。",
              },
            ],
            isolation: sharedMode
              ? {
                  mode: "shared",
                  label: "与 1 个群共享上下文",
                  summary: "共享后两边互相能看到聊过的内容。",
                  sharedWith: [
                    {
                      scopeKey: "telegram/bot42/group/-10099",
                      chatLabel: "4 人测试群",
                      platformLabel: "Telegram",
                    },
                  ],
                }
              : {
                  mode: "independent",
                  label: "独立对话（不串群）",
                  summary: "这个群拥有独立 AI 记忆，不会与其他群串话。",
                  sharedWith: [],
                },
            promptExamples: [
              {
                id: "ex-history",
                title: "查查核心研发群刚才聊了什么",
                subtitle: "快速汇总最近 20 条群聊要点",
                prompt: "请帮我查查核心研发群刚才聊了什么，用 3 条要点总结。",
                category: "history",
              },
              {
                id: "ex-reopen",
                title: "帮我给这个群重开新对话",
                subtitle: "切到全新上下文，旧记录保留",
                prompt: "请帮我给核心研发群重开一个全新的独立对话。",
                category: "reopen",
              },
            ],
            compatibility: {
              status: "degraded",
              code: "telegram_privacy_hint",
              reason: "Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。",
              warnings: [
                "Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。",
              ],
            },
            boundSessionIds: ["s1"],
            bindingNames: ["tg-release-s1"],
          },
          {
            scopeKey: "telegram/bot42/group/-10099",
            botId: "bot42",
            platform: "telegram",
            platformLabel: "Telegram",
            chatKind: "group",
            chatLabel: "4 人测试群",
            statusLabel: "刚发现 · 待绑定对话",
            hint: "收到首条真实消息，等待分配对话",
            discovered: true,
            firstMessagePreview: "机器人你好，在吗？",
            lastSeenAt: "2026-12-18T10:08:00Z",
            whitelistHint: "出于安全默认未自动回复，绑定对话后就会开始工作。",
            capabilities: {
              mentionOnly: true,
              observeAll: false,
              proactiveSend: true,
              localHistoryEnabled: false,
              localHistoryCount: 0,
            },
            boundSessionIds: [],
            bindingNames: [],
          },
        ],
        bindings: opts.bindingsOverride ?? [
          {
            name: "tg-release-s1",
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            sessionId: "s1",
            botId: "bot42",
            platform: "telegram",
            chatKind: "group",
            chatLabel: "核心研发群",
            topicLabel: "发布频道",
            on: "all",
            observe: true,
            back: "send",
            emit: "final",
            split: false,
            markdown: true,
            retainHistory: true,
            enabled: true,
            compatibility: {
              status: "degraded",
              code: "telegram_privacy_hint",
              reason: "Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。",
              warnings: [
                "Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。",
              ],
            },
            isolation: sharedMode
              ? {
                  mode: "shared",
                  label: "与 1 个群共享上下文",
                  summary: "共享后两边互相能看到聊过的内容。",
                  sharedWith: [
                    {
                      scopeKey: "telegram/bot42/group/-10099",
                      chatLabel: "4 人测试群",
                      platformLabel: "Telegram",
                    },
                  ],
                }
              : {
                  mode: "independent",
                  label: "独立对话（不串群）",
                  summary: "这个群拥有独立 AI 记忆，不会与其他群串话。",
                  sharedWith: [],
                },
            createdAt: "2026-12-18T10:00:00Z",
            updatedAt: "2026-12-18T10:00:00Z",
          },
        ],
        accounts: [
          {
            name: "tg-ops",
            platform: "telegram",
            botId: "bot42",
            botLabel: "研发通知机器人",
            agentId: "agent-ops",
            autoSession: true,
            defaultOn: "mention",
            defaultBack: "send",
            retainHistory: false,
            enabled: true,
            config: {},
            createdAt: "2026-12-18T10:00:00Z",
            updatedAt: "2026-12-18T10:00:00Z",
          },
        ],
        approvals: opts.approvalsOverride
          ? opts.approvalsOverride.map((item) => ({
              ...item,
              status: approvalResolved ? "approved" : item.status,
            }))
          : [
              {
                id: "apr_001",
                kind: "cross_group_share",
                kindLabel: "跨群信息共享",
                status: approvalResolved ? "approved" : "pending",
                title: "同步发布摘要到测试群",
                summary: "将研发群的发布摘要转发到测试群",
                impact: "仅转发 3 行脱敏摘要，不共享成员身份。",
                sourceScopeKey: "telegram/bot42/group/-10088/topic/7",
                targetScopeKey: "telegram/bot42/group/-10099",
                payload: {},
                viewVersion: approvalResolved ? 2 : 1,
                createdAt: "2026-12-18T10:05:00Z",
              },
              ...(shareApprovalCreated
                ? [
                    {
                      id: "apr_share_new",
                      kind: "cross_group_share",
                      kindLabel: "跨群信息共享",
                      status: "pending",
                      title: "申请合并跨群共享对话",
                      summary: "让核心研发群与 4 人测试群共享同一个 AI 上下文",
                      impact: "批准后两个群将共用同一段 AI 记忆。",
                      sourceScopeKey: "telegram/bot42/group/-10088/topic/7",
                      targetScopeKey: lastShareTarget ?? "telegram/bot42/group/-10099",
                      payload: {},
                      viewVersion: 1,
                      createdAt: "2026-12-18T10:12:00Z",
                    },
                  ]
                : []),
            ],
        recentActivity: [
          {
            id: "act_1",
            kind: "inbound",
            status: "ok",
            platform: "telegram",
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            chatLabel: "核心研发群",
            summary: "收到 Telegram 群消息",
            detail: "已命中规则 tg-release-s1，唤醒研发主对话。",
            at: "2026-12-18T10:06:00Z",
          },
          {
            id: "act_2",
            kind: "discovered",
            status: "info",
            platform: "telegram",
            scopeKey: "telegram/bot42/group/-10099",
            chatLabel: "4 人测试群",
            summary: "发现新群等待绑定",
            detail: "出于安全默认暂未回复，等待在面板分配对话。",
            at: "2026-12-18T10:08:00Z",
          },
        ],
        deliveries: [
          {
            id: "dlv_001",
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            bindingName: "tg-release-s1",
            sessionId: "s1",
            platform: "telegram",
            botId: "bot42",
            accountFingerprint: "fp_42",
            chatLabel: "核心研发群",
            state: "running_deferred",
            stateLabel: "后台运行·延迟投递",
            reason: "前台等待超时，后台任务继续运行，完成后将自动复核目标并延迟投递。",
            createdAt: "2026-12-18T10:06:00Z",
            updatedAt: "2026-12-18T10:06:05Z",
          },
          {
            id: "dlv_002",
            scopeKey: "telegram/bot42/group/-10088/topic/7",
            bindingName: "tg-release-s1",
            sessionId: "s1",
            platform: "telegram",
            botId: "bot42",
            accountFingerprint: "fp_42",
            chatLabel: "核心研发群",
            state: "reply_expired",
            stateLabel: "回复已过期",
            reason: "原消息回复窗口已过期，已停止投递（绝不静默降级为主动发送）。",
            createdAt: "2026-12-18T10:04:00Z",
            updatedAt: "2026-12-18T10:04:10Z",
          },
        ],
        ...(opts.cursorsOverride ? { cursors: opts.cursorsOverride } : {}),
        ...(pendingOwners.length > 0 ? { pendingOwners } : {}),
        ...(filters.length > 0 ? { filters } : {}),
        ...(workers.length > 0 ? { workers } : {}),
        ...(questions.length > 0 ? { questions } : {}),
      });
    }
    if (path === "/api/world/filters" && method === "GET") {
      const dir = query.get("direction");
      const scope = query.get("scopeKey");
      const binding = query.get("bindingName");
      const matched = filters.filter((f) => {
        if (dir && (f.direction ?? "inbound") !== dir) return false;
        if (scope && f.scopeKey !== scope) return false;
        if (binding && f.bindingName !== binding) return false;
        return true;
      });
      return json({ filters: matched, count: matched.length });
    }
    if (path === "/api/world/filters" && method === "POST") {
      const req = (body ?? {}) as Record<string, unknown>;
      lastUpsertFilterRequest = req;
      const rule = {
        name: String(req.name ?? "default-debounce"),
        scopeKey: String(req.scopeKey ?? "*"),
        direction: req.direction === "outbound" ? "outbound" : "inbound",
        ...(typeof req.bindingName === "string" && req.bindingName
          ? { bindingName: req.bindingName }
          : {}),
        kind: req.kind === "command" ? "command" : "debounce",
        config: (req.config as Record<string, unknown>) ?? {},
        onError:
          req.onError === "dispatch" || req.onError === "send" || req.onError === "drop"
            ? req.onError
            : "drop",
        enabled: req.enabled !== false,
        createdAt: "2026-12-19T17:00:00Z",
        updatedAt: "2026-12-19T17:00:00Z",
      };
      filters = [...filters.filter((f) => f.name !== rule.name), rule];
      return json({ filter: rule, filters });
    }
    if (path.startsWith("/api/world/filters/") && method === "DELETE") {
      const name = decodeURIComponent(path.slice("/api/world/filters/".length));
      deletedFilterNames = [...deletedFilterNames, name];
      filters = filters.filter((f) => f.name !== name);
      return json({ ok: true, name, removed: true });
    }
    if (path === "/api/world/accounts/acc-tg-42/controllers" && method === "POST") {
      const req = (body ?? {}) as {
        senderId: string;
        label?: string;
        sourceScopeKey?: string;
        sourceChatLabel?: string;
      };
      controllers = [
        ...controllers.filter((c) => c.senderId !== req.senderId),
        {
          senderId: req.senderId,
          ...(req.label ? { label: req.label } : {}),
          ...(req.sourceScopeKey ? { sourceScopeKey: req.sourceScopeKey } : {}),
          ...(req.sourceChatLabel ? { sourceChatLabel: req.sourceChatLabel } : {}),
          grantedAt: "2026-12-19T09:00:00Z",
        },
      ];
      return json({
        ok: true,
        accountName: "acc-tg-42",
        controllers,
        recentSpeakers: baseRecentSpeakers.map((s) => ({
          ...s,
          isTrusted: controllers.some((c) => c.senderId === s.senderId),
        })),
      });
    }
    if (path.startsWith("/api/world/accounts/acc-tg-42/controllers/") && method === "DELETE") {
      const sid = decodeURIComponent(path.slice("/api/world/accounts/acc-tg-42/controllers/".length));
      controllers = controllers.filter((c) => c.senderId !== sid);
      return json({
        ok: true,
        removed: true,
        accountName: "acc-tg-42",
        controllers,
        recentSpeakers: baseRecentSpeakers.map((s) => ({
          ...s,
          isTrusted: controllers.some((c) => c.senderId === s.senderId),
        })),
      });
    }
    if (path === "/api/world/accounts/acc-tg-42/security" && method === "PATCH") {
      const req = (body ?? {}) as {
        memberToolPolicy?: "chat_only" | "workspace_readonly" | "inherit";
        turnProgressMode?: "off" | "reaction" | "live_edit";
      };
      lastSecurityPatchRequest = req as Record<string, unknown>;
      if (req.memberToolPolicy) {
        memberToolPolicy = req.memberToolPolicy;
      }
      if (req.turnProgressMode) {
        turnProgressMode = req.turnProgressMode;
      }
      return json({ ok: true, accountName: "acc-tg-42", memberToolPolicy, turnProgressMode });
    }
    if (path === "/api/world/runtime/stop" && method === "POST") {
      const req = (body ?? {}) as { scopeKey: string; sessionId?: string; reason?: string };
      stopRequests = [...stopRequests, req as Record<string, unknown>];
      return json({
        ok: true,
        scopeKey: req.scopeKey,
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        aborted: true,
        clearedQueued: 1,
        summary: `已停止 ${req.scopeKey} 当前轮任务并清理 1 条排队消息。`,
      });
    }
    if (path === "/api/world/runtime/relay" && method === "POST") {
      const req = (body ?? {}) as { fromScopeKey: string; toScopeKey: string; force?: boolean };
      relayRequests = [...relayRequests, req as Record<string, unknown>];
      return json({
        ok: true,
        fromScopeKey: req.fromScopeKey,
        toScopeKey: req.toScopeKey,
        sessionId: "s1",
        removedBindingNames: ["tg-release-s1"],
        createdBindingName: "relay-to-target",
        notifiedScopes: [{ scopeKey: req.toScopeKey, delivered: true }],
        summary: "已将当前对话无缝接力到目标群。",
      });
    }
    if (
      path.startsWith("/api/world/runtime/questions/") &&
      path.endsWith("/answer") &&
      method === "POST"
    ) {
      const id = decodeURIComponent(
        path.slice("/api/world/runtime/questions/".length, -"/answer".length),
      );
      const req = (body ?? {}) as { optionId?: string; answeredBy?: string };
      questionAnswerRequests = [
        ...questionAnswerRequests,
        { id, body: req as Record<string, unknown> },
      ];
      let updated: Record<string, unknown> | undefined;
      questions = questions.map((q) => {
        if (q.id !== id) return q;
        const optsList = Array.isArray(q.options)
          ? (q.options as Array<{ id: string; label: string }>)
          : [];
        const picked = optsList.find((o) => o.id === req.optionId);
        updated = {
          ...q,
          status: "answered",
          selectedOptionId: req.optionId,
          answerText: picked?.label ?? req.optionId,
          answeredBy: req.answeredBy ?? "local_desktop",
          updatedAt: "2026-12-20T05:05:00Z",
        };
        return updated;
      });
      return json({
        ok: true,
        duplicate: false,
        question: updated ?? { id, status: "answered", selectedOptionId: req.optionId },
        summary: `已选择：${String(updated?.answerText ?? req.optionId ?? "")}`,
      });
    }
    if (path === "/api/world/runtime/explain" && method === "POST") {
      const req = (body ?? {}) as { preset?: string };
      if (req.preset === "board_event") {
        return json({
          sideEffects: false,
          eventSummary: {
            type: "message.created",
            version: 2,
            kind: "board",
            mentioned: false,
            hasParts: false,
            platform: "board",
          },
          matches: [
            {
              bindingName: "tg-release-s1",
              sessionId: "s1",
              decision: "incompatible",
              code: "invalid_kind",
              reason: "消费者「penguin-im」不支持资源类型「board」，无法挂载。",
              compatibility: {
                status: "incompatible",
                code: "invalid_kind",
                reason: "消费者「penguin-im」不支持资源类型「board」。",
                warnings: [],
              },
            },
          ],
          actions: [
            {
              name: "reply",
              available: false,
              reason: "平台「board」为只读适配器，不包含原处回复动作。",
            },
          ],
        });
      }
      return json({
        sideEffects: false,
        eventSummary: {
          type: "message.created",
          version: 1,
          kind: "group",
          mentioned: true,
          hasParts: req.preset === "rich_parts",
          ...(req.preset === "rich_parts" ? { partsCount: 2 } : {}),
          platform: "telegram",
        },
        matches: [
          {
            bindingName: "tg-release-s1",
            sessionId: "s1",
            decision: "matched",
            code: "ok",
            reason: "命中「核心研发群」的全量接收规则，将立即唤醒关联会话。",
            compatibility: {
              status: "degraded",
              code: "telegram_privacy_hint",
              reason: "需关闭隐私模式",
              warnings: ["需在 @BotFather 关闭群组隐私模式"],
            },
          },
        ],
        actions: [
          {
            name: "reply",
            available: true,
            reason: "可在原消息窗口内直接回复。",
            ttlMs: 3600000,
          },
          {
            name: "interaction.ack",
            available: false,
            reason: "仅在按钮点击等交互事件中可用。",
          },
        ],
      });
    }
    if (path.includes("/api/world/scopes/") && path.endsWith("/split-independent") && method === "POST") {
      splitCalls += 1;
      sharedMode = false;
      return json({
        binding: {
          name: "tg-release-s1",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          sessionId: "s-split-99",
          botId: "bot42",
          platform: "telegram",
          chatKind: "group",
          chatLabel: "核心研发群",
          topicLabel: "发布频道",
          on: "all",
          observe: true,
          back: "send",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: true,
          enabled: true,
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T10:15:00Z",
        },
        newSessionId: "s-split-99",
        previousSessionId: "s1",
        summary: "已拆出全新独立对话，不再与其他群共享上下文。",
      });
    }
    if (path.includes("/api/world/scopes/") && path.endsWith("/request-share") && method === "POST") {
      shareRequestCalls += 1;
      shareApprovalCreated = true;
      const req = (body ?? {}) as { targetScopeKey?: string };
      lastShareTarget = req.targetScopeKey;
      return json(
        {
          approval: {
            id: "apr_share_new",
            kind: "cross_group_share",
            kindLabel: "跨群信息共享",
            status: "pending",
            title: "申请合并跨群共享对话",
            summary: "让核心研发群与 4 人测试群共享同一个 AI 上下文",
            impact: "批准后两个群将共用同一段 AI 记忆。",
            sourceScopeKey: "telegram/bot42/group/-10088/topic/7",
            targetScopeKey: lastShareTarget ?? "telegram/bot42/group/-10099",
            payload: {},
            viewVersion: 1,
            createdAt: "2026-12-18T10:12:00Z",
          },
        },
        201,
      );
    }
    if (path.includes("/api/world/scopes/") && path.endsWith("/messages")) {
      if (method === "DELETE") {
        purged = true;
        return json({ ok: true, scopeKey: "telegram/bot42/group/-10088/topic/7", deleted: 1 });
      }
      const histSource = opts.historySource ?? "local_db";
      return json({
        source: histSource,
        coverage: histSource === "remote" ? "remote_recent" : histSource === "none" ? "none" : "partial",
        complete: false,
        scopeKey: "telegram/bot42/group/-10088/topic/7",
        retained: histSource !== "none",
        ...(opts.historyNotice ? { notice: opts.historyNotice } : {}),
        count: purged || histSource === "none" ? 0 : 1,
        messages:
          purged || histSource === "none"
            ? []
            : [
                {
                  id: 1,
                  scopeKey: "telegram/bot42/group/-10088/topic/7",
                  eventId: "ev-1",
                  platform: "telegram",
                  senderId: "u1",
                  senderLabel: "成员 1",
                  direction: "inbound",
                  body: "请问今晚发布窗口几点？",
                  ...(opts.historyAttachments ? { attachments: opts.historyAttachments } : {}),
                  createdAtMs: Date.parse("2026-12-18T10:01:00Z"),
                },
              ],
      });
    }
    if (path.startsWith("/api/world/approvals/") && path.endsWith("/resolve") && method === "POST") {
      const approvalId = decodeURIComponent(
        path.slice("/api/world/approvals/".length, -"/resolve".length),
      );
      if (opts.approvalResolveHandler) {
        approvalResolved = true;
        const custom = opts.approvalResolveHandler(
          approvalId,
          ((body ?? {}) as Record<string, unknown>),
        );
        return json(custom.payload, custom.status ?? 200);
      }
      if (conflictMode) {
        conflictMode = false;
        approvalResolved = true;
        return json(
          {
            error: {
              code: "stale_view",
              message: "审批视图已过期，请刷新查看最新状态（当前状态：已批准，最新版本 v2）",
            },
          },
          409,
        );
      }
      approvalResolved = true;
      return json({
        approval: {
          id: "apr_001",
          kind: "cross_group_share",
          kindLabel: "跨群信息共享",
          status: "approved",
          title: "同步发布摘要到测试群",
          summary: "将研发群的发布摘要转发到测试群",
          impact: "仅转发 3 行脱敏摘要，不共享成员身份。",
          payload: {},
          viewVersion: 2,
          createdAt: "2026-12-18T10:05:00Z",
        },
        ...(opts.approvalNewSessionId
          ? {
              effect: {
                applied: true,
                kind: "cross_group_share",
                summary: "已为该群切换至全新对话，原聊天记录已安全保留。",
                newSessionId: opts.approvalNewSessionId,
                deliveryResults: [
                  {
                    scopeKey: "qq/1906706705/group/g5",
                    chatLabel: "5人",
                    delivered: true,
                  },
                  {
                    scopeKey: "qq/1906706705/group/g4",
                    chatLabel: "4人",
                    delivered: false,
                    reason: "未开启 QQ 群主动发言开关，未发送进群通知（共享已生效，不影响在群里 @ 机器人正常聊天）",
                  },
                ],
              },
            }
          : {}),
        duplicate: false,
      });
    }
    return json({ bindings: [] });
  });

  return {
    get splitCalls() {
      return splitCalls;
    },
    get shareRequestCalls() {
      return shareRequestCalls;
    },
    get lastShareTarget() {
      return lastShareTarget;
    },
    get lastTestRequest() {
      return lastTestRequest;
    },
    get lastCreateAccountRequest() {
      return lastCreateAccountRequest;
    },
    get lastClaimOwnerRequest() {
      return lastClaimOwnerRequest;
    },
    get lastUpsertFilterRequest() {
      return lastUpsertFilterRequest;
    },
    get deletedFilterNames() {
      return deletedFilterNames;
    },
    get lastSecurityPatchRequest() {
      return lastSecurityPatchRequest;
    },
    get stopRequests() {
      return stopRequests;
    },
    get relayRequests() {
      return relayRequests;
    },
    get questionAnswerRequests() {
      return questionAnswerRequests;
    },
  };
}

describe("World Workspace Panel inside MessagingPanel (Round 4)", () => {
  beforeEach(() => {
    stubLocalStorage();
  });

  afterEach(async () => {
    await unmountAll();
  });

  it("defaults to 聊天机器人, supports onboarding dismiss, compact switcher, staged diagnostics, 4-tab inspector, rules, simulation, and wizard", async () => {
    stubWorldServer();
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));

    // Defaults directly to 聊天机器人 tab and renders compact status bar + 3-step onboarding
    await waitFor(() => document.body.textContent?.includes("研发通知机器人") === true);
    expect(document.body.textContent).toContain("机器人服务运行中");
    expect(document.body.textContent).toContain("1 个机器人 · 收 12 / 发 8");
    expect(document.body.textContent).toContain("3 步看懂怎么用");

    // Dismiss onboarding banner -> persists in localStorage and can be re-opened
    await click(button("我知道了，先收起"));
    expect(document.body.textContent).not.toContain("3 步看懂怎么用");
    expect(window.localStorage.getItem("penguin.world.guide.dismissed")).toBe("1");

    // Technical details toggle reveals protocol info on demand
    await click(button("技术详情"));
    expect(document.body.textContent).toContain("World 协议 v1");

    // Compact split-pane switcher toggle ("收起列表，专心看详情" <-> "展开全部机器人与群")
    await click(button("收起列表，专心看详情"));
    expect(document.body.textContent).toContain("当前查看：");
    await click(button("展开全部机器人与群"));
    expect(document.body.textContent).toContain("核心研发群");
    expect(document.body.textContent).toContain("刚发现 · 待绑定");

    // Staged connection diagnostic card inside "概览与连接"
    await click(button("一键检测连接"));
    await waitFor(() => document.body.textContent?.includes("连接检测通过") === true);
    expect(document.body.textContent).toContain("验证机器人密钥");
    expect(document.body.textContent).toContain("复制诊断信息");

    // Inspector Tab 2: 关联对话
    await click(button("关联对话 (1)"));
    expect(document.body.textContent).toContain("打开对话 →");
    expect(document.body.textContent).toContain("新建专属对话并关联");

    // Inspector Tab 3: 本机记录 + 清空记录
    await click(button("本机记录 (1)"));
    await waitFor(() => document.body.textContent?.includes("请问今晚发布窗口几点？") === true);
    await click(button("清空记录"));
    await waitFor(() => document.body.textContent?.includes("已开启本机记录，暂未收到新消息") === true);

    // Inspector Tab 4: 投递状态
    await click(button("投递状态 (2)"));
    expect(document.body.textContent).toContain("后台处理中");
    expect(document.body.textContent).toContain("回复已过期");

    // View 2: 回复规则
    await click(button("回复规则"));
    await waitFor(() => document.body.textContent?.includes("群里来消息时，何时唤醒 AI") === true);
    expect(document.body.textContent).toContain("群友找它时，回复怎么发回群里");
    expect(document.body.textContent).toContain("允许 AI 按你的指令主动发群消息");
    expect(document.body.textContent).toContain("电脑端对话自动同步进群（播报模式）");
    expect(document.body.textContent).toContain("想好再一次发");
    expect(document.body.textContent).toContain("漂亮排版 (Markdown)");
    expect(document.body.textContent).toContain("部分受限");
    expect(document.body.textContent).toContain("后台处理中");

    // View 3: 模拟试跑
    await click(button("模拟试跑"));
    await waitFor(() => document.body.textContent?.includes("开始模拟试跑") === true);
    await click(button("带 @ 的图文消息"));
    await click(button("开始模拟试跑"));
    await waitFor(() => document.body.textContent?.includes("✅ 会唤醒 AI 回复") === true);
    expect(document.body.textContent).toContain("机器人此刻能做 / 不能做的动作");

    await click(button("非聊天的看板通知"));
    await click(button("开始模拟试跑"));
    await waitFor(() => document.body.textContent?.includes("⛔ 无法接入（类型不兼容）") === true);
    expect(document.body.textContent).toContain("只读适配器");

    // View 4: 添加机器人 (3-step unified wizard)
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("不用手填复杂的群 ID") === true);
    await click(button("Discord"));
    expect(document.body.textContent).toContain("Message Content Intent");
    expect(document.body.textContent).toContain("先测试连接");
  });

  it("shows green post-approval confirmation card with one-click '打开新会话 →' navigation inside Router", async () => {
    stubWorldServer({ approvalNewSessionId: "session-new-99" });
    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));

    await waitFor(() => document.body.textContent?.includes("立即审核") === true);
    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("版本 v1") === true);

    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("✅ 操作已批准生效") === true);
    expect(document.body.textContent).toContain("已为该群切换至全新对话");

    // Click primary jump button -> navigates directly to /chat/session-new-99 and closes modal
    await click(button("打开新会话 →"));
    await waitFor(
      () =>
        document.querySelector('[data-testid="router-location"]')?.textContent ===
        "/chat/session-new-99",
    );
  });

  it("displays a friendly Chinese stale_view conflict banner with one-click refresh when two approval views race", async () => {
    stubWorldServer({ conflictOnResolve: true });
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));

    await waitFor(() => document.body.textContent?.includes("立即审核") === true);

    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("版本 v1") === true);

    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("审批视图已过期") === true);
    expect(document.body.textContent).toContain("刷新查看最新状态");

    // Click one-click refresh -> refreshes approval state cleanly and clears pending item!
    await click(button("刷新查看最新状态"));
    await waitFor(() => document.body.textContent?.includes("当前没有待确认项") === true);
  });

  it("supports Round 5 Playbook cards prefillComposer, Capability Discovery matrix, isolation split & share approval, QQ/WeChat QR scan wizard, live activity drawer, and World CLI copy card", async () => {
    const server = stubWorldServer({ sharedIsolation: true });
    const prefillComposer = vi.fn();

    await mount(
      inProjectWithChatSession(
        prefillComposer,
        h(MessagingPanel, { sessionId: "s1", active: false }),
      ),
    );

    await waitFor(() => document.body.textContent?.includes("核心研发群") === true);

    // 1. Live activity drawer ("最近动态 (2)")
    expect(document.body.textContent).toContain("最近动态 (2)");
    await click(button("最近动态 (2)"));
    expect(document.body.textContent).toContain("收到 Telegram 群消息");
    expect(document.body.textContent).toContain("发现新群等待绑定");

    // 2. Technical details drawer -> World CLI copyable commands (Round 10 live server parity)
    await click(button("技术详情"));
    expect(document.body.textContent).toContain("World CLI 快捷命令（开发者可用）");
    expect(document.body.textContent).toContain("penguin world --server");
    expect(document.body.textContent).toContain("history telegram/bot42/group/-10088/topic/7 --limit 20");
    expect(document.body.textContent).toContain("explain --scope telegram/bot42/group/-10088/topic/7 --mention");
    expect(document.body.textContent).toContain("controllers ls acc-tg-42");
    expect(document.body.textContent).toContain("security get acc-tg-42");
    expect(document.body.textContent).toContain("approvals ls");
    await click(button("复制命令"));
    await waitFor(() => document.body.textContent?.includes("已复制") === true);

    // 3. Capability Discovery matrix ("这个群现在能做什么 / 不能做什么")
    expect(document.body.textContent).toContain("这个群现在能做什么 / 不能做什么");
    expect(document.body.textContent).toContain("✅ 可用");
    expect(document.body.textContent).toContain("回复窗口 5 分钟");
    expect(document.body.textContent).toContain("🔒 未开通");
    expect(document.body.textContent).toContain(
      "怎么开启：在「回复规则」里把回复方式切到「直接发群里」即可开启。",
    );
    expect(document.body.textContent).toContain("⛔ 平台不支持");

    // 4. Playbook card click -> calls ChatSessionContext.prefillComposer(prompt)
    expect(document.body.textContent).toContain("试着这样跟 AI 说话");
    const playbookBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("查查核心研发群刚才聊了什么"),
    );
    expect(playbookBtn).toBeDefined();
    await click(playbookBtn!);
    expect(prefillComposer).toHaveBeenCalledWith(
      "请帮我查查核心研发群刚才聊了什么，用 3 条要点总结。",
    );

    // 5. Isolation badges ("🔗 与「4 人测试群」共享上下文") + split independent + request cross-group share
    expect(document.body.textContent).toContain("🔗 与「4 人测试群」共享上下文");

    // Check 回复规则 also shows shared badge + split button
    await click(button("回复规则"));
    await waitFor(() => document.body.textContent?.includes("🔗 与「4 人测试群」共享上下文") === true);
    expect(document.body.textContent).toContain("拆成独立对话");

    // Back to 我的机器人与群 -> 关联对话 tab -> test 发起跨群共享审批 (opens approval modal!) and 拆成独立对话
    await click(button("我的机器人与群"));
    await waitFor(() => document.body.textContent?.includes("关联对话 (1)") === true);
    await click(button("关联对话 (1)"));
    expect(document.body.textContent).toContain("上下文隔离与跨群共享");

    await click(button("发起跨群共享审批"));
    await waitFor(() => server.shareRequestCalls === 1);
    expect(server.lastShareTarget).toBe("telegram/bot42/group/-10099");
    // Approval modal automatically opened with the newly created approval!
    await waitFor(() => document.body.textContent?.includes("申请合并跨群共享对话") === true);
    await click(button("关闭"));

    await click(button("拆成独立对话"));
    await waitFor(() => server.splitCalls === 1);
    await waitFor(() =>
      document.body.textContent?.includes("已拆出全新独立对话，不再与其他群共享上下文。") === true,
    );
    await waitFor(() => document.body.textContent?.includes("🔒 独立对话（不串群）") === true);

    // 6. Setup Wizard: QQ QR scan vs manual credentials toggle + WeChat QR scan
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("手机扫码一键接入（推荐）") === true);
    expect(document.body.textContent).toContain("手动填 App ID 与密钥");
    expect(document.body.textContent).toContain("点击下方按钮生成二维码，用手机 QQ 扫一扫");

    // Switch QQ to manual credentials -> shows App ID input & 先测试连接
    await click(button("🔑 手动填 App ID 与密钥"));
    expect(document.body.textContent).toContain("QQ 机器人 App ID");
    expect(document.body.textContent).toContain("先测试连接");

    // Switch platform to 微信 -> embeds WeChat QR scan directly
    await click(button("微信"));
    expect(document.body.textContent).toContain("点击下方按钮生成微信扫码二维码");
  });

  it("renders Round 7 transport supervision badges (在线长连接 / 断线重连中 / 连接异常 / 本地演示) and live probe diagnostics", async () => {
    stubWorldServer({
      liveProbeMode: "live",
      liveProbeIdentity: "@release_ops_bot",
      botsOverride: [
        {
          botId: "bot42",
          platform: "telegram",
          platformLabel: "Telegram",
          label: "研发通知机器人",
          state: "connected",
          statusLabel: "已就绪",
          hint: "已开启自动按群建会话",
          autoSession: true,
          agentId: "agent-ops",
          scopeCount: 2,
          hasCredentials: true,
          transportMode: "live",
          transportState: "connected",
          identityLabel: "@release_ops_bot",
        },
        {
          botId: "bot-reconn",
          platform: "feishu",
          platformLabel: "飞书",
          label: "飞书重连助手",
          state: "attention",
          statusLabel: "重连中",
          hint: "正在尝试恢复长连接",
          autoSession: false,
          scopeCount: 0,
          transportMode: "live",
          transportState: "reconnecting",
          reconnectAttempts: 2,
        },
        {
          botId: "bot-err",
          platform: "discord",
          platformLabel: "Discord",
          label: "Discord 异常助手",
          state: "attention",
          statusLabel: "需检查",
          hint: "鉴权失败",
          autoSession: false,
          scopeCount: 0,
          transportMode: "live",
          transportState: "error",
          lastTransportError: "Bot Token 无效或已被重置",
        },
        {
          botId: "bot-demo",
          platform: "qq",
          platformLabel: "QQ",
          label: "QQ 演示助手",
          state: "configured",
          statusLabel: "待连网",
          hint: "本地演示模式",
          autoSession: false,
          scopeCount: 0,
          transportMode: "demo",
          transportState: "demo",
        },
      ],
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("研发通知机器人") === true);

    expect(document.body.textContent).toContain("在线长连接");
    expect(document.body.textContent).toContain("@release_ops_bot");
    expect(document.body.textContent).toContain("断线重连中 · 第 2 次");
    expect(document.body.textContent).toContain("连接异常");
    expect(document.body.textContent).toContain("Bot Token 无效或已被重置");
    expect(document.body.textContent).toContain("本地演示");

    // Live probe diagnostic card badge + recognized bot identity
    await click(button("一键检测连接"));
    await waitFor(() => document.body.textContent?.includes("真网探活") === true);
    expect(document.body.textContent).toContain("已识别机器人：@release_ops_bot");
  });

  it("displays honest history source badges (平台远端历史 vs 本机局部记录), notice, and attachment pills", async () => {
    // Case A: Remote platform history with notice + image/file/voice attachments
    stubWorldServer({
      historySource: "remote",
      historyNotice: "已从平台远端拉取最近消息（不占用本机存储）。",
      historyAttachments: [
        { kind: "image", label: "截图", fileName: "release.png" },
        { kind: "file", label: "文档", fileName: "plan.pdf" },
        { kind: "voice", label: "语音", text: "今晚八点发布" },
      ],
    });
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("本机记录 (1)") === true);
    await click(button("本机记录 (1)"));
    await waitFor(() => document.body.textContent?.includes("平台远端历史") === true);
    expect(document.body.textContent).toContain("已从平台远端拉取最近消息（不占用本机存储）。");
    expect(document.body.textContent).toContain("🖼️ 图片 · release.png");
    expect(document.body.textContent).toContain("📎 文件 · plan.pdf");
    expect(document.body.textContent).toContain("🎤 语音 · 今晚八点发布");

    await unmountAll();

    // Case B: Local DB history source badge
    stubWorldServer({ historySource: "local_db" });
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("本机记录 (1)") === true);
    await click(button("本机记录 (1)"));
    await waitFor(() => document.body.textContent?.includes("本机局部记录") === true);
  });

  it("populates composer with Round 7 playbook cards (调整回复方式 & 执行平台动作) and sends liveProbe from setup wizard", async () => {
    const server = stubWorldServer({
      liveProbeMode: "live",
      liveProbeIdentity: "@my_discord_bot",
    });
    const prefillComposer = vi.fn();

    await mount(
      inProjectWithChatSession(
        prefillComposer,
        h(MessagingPanel, { sessionId: "s1", active: false }),
      ),
    );
    await waitFor(() => document.body.textContent?.includes("调整回复方式") === true);

    const bindingCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("调整回复方式"),
    );
    expect(bindingCard).toBeDefined();
    await click(bindingCard!);
    expect(prefillComposer).toHaveBeenCalledWith(
      "请帮我把「核心研发群 / 发布频道」改成只在有人 @ 我时才回复，并保存本机记录。",
    );

    const actionCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("执行平台动作"),
    );
    expect(actionCard).toBeDefined();
    await click(actionCard!);
    expect(prefillComposer).toHaveBeenCalledWith(
      "帮我查看「核心研发群 / 发布频道」当前支持哪些平台专属动作，如果有状态查询就帮我查一下。",
    );

    // Setup wizard: advanced live transport & custom endpoints foldout + liveProbe: true
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("第 1 步：选聊天软件") === true);
    await click(button("Discord"));
    expect(document.body.textContent).toContain("高级：实时连接与自定义接口地址（选填）");
    expect(document.body.textContent).toContain("保存后自动建立长连接");

    const appIdInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="123456789012345678"]',
    );
    const tokenInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="粘贴 Bot Token"]',
    );
    const apiBaseInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="自定义 API 地址"]',
    );
    const gatewayInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="自定义网关地址"]',
    );
    expect(appIdInput).not.toBeNull();
    expect(tokenInput).not.toBeNull();
    await type(appIdInput!, "123456789012345678");
    await type(tokenInput!, "discord-test-token");
    if (apiBaseInput) await type(apiBaseInput, "http://127.0.0.1:9999");
    if (gatewayInput) await type(gatewayInput, "ws://127.0.0.1:9999/gw");

    await click(button("先测试连接"));
    await waitFor(() => server.lastTestRequest !== null);
    expect(server.lastTestRequest?.liveProbe).toBe(true);
    expect(server.lastTestRequest?.apiBaseUrl).toBe("http://127.0.0.1:9999");
    expect(server.lastTestRequest?.gatewayUrl).toBe("ws://127.0.0.1:9999/gw");
    await waitFor(() => document.body.textContent?.includes("真网探活") === true);
    expect(document.body.textContent).toContain("已识别机器人：@my_discord_bot");
  });

  it("renders Round 8 trusted controllers card and supports one-click grant & revoke for recent speakers", async () => {
    stubWorldServer();
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));

    await waitFor(() => document.body.textContent?.includes("谁可以指挥机器人（可信主人）") === true);
    expect(document.body.textContent).toContain("仅电脑端可改");
    expect(document.body.textContent).toContain("Helian Nuits");
    expect(document.body.textContent).toContain("设为可信主人");

    // Grant trust with one click
    await click(button("设为可信主人"));
    await waitFor(() => document.body.textContent?.includes("1 位可信主人") === true);
    expect(document.body.textContent).toContain("撤销权限");

    // Revoke trust with one click
    await click(button("撤销权限"));
    await waitFor(() => document.body.textContent?.includes("仅电脑端可改") === true);
    expect(document.body.textContent).toContain("设为可信主人");

    // Round 9: untrusted member tool sandbox policy selector
    expect(document.body.textContent).toContain("普通群友能用哪些电脑能力");
    expect(document.body.textContent).toContain("最安全");
    await click(button("📖 仅允许只读查资料"));
    await waitFor(() => document.body.textContent?.includes("只读受控") === true);
    await click(button("⚙️ 跟随电脑端设置"));
    await waitFor(() => document.body.textContent?.includes("高权限注意") === true);
    expect(document.body.textContent).toContain("防止陌生人诱导 AI 访问本机文件或运行命令");
  });

  it("displays Round 9 partial-delivery per-group receipt breakdown inside post-approval confirmation card", async () => {
    stubWorldServer({ approvalNewSessionId: "session-shared-r9" });
    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));

    await waitFor(() => document.body.textContent?.includes("立即审核") === true);
    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("批准执行") === true);
    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("操作已批准生效") === true);
    expect(document.body.textContent).toContain("✅ 已通知进群");
    expect(document.body.textContent).toContain("「5人」");
    expect(document.body.textContent).toContain("⚠️ 未发进群通知");
    expect(document.body.textContent).toContain("「4人」");
    expect(document.body.textContent).toContain("未开启 QQ 群主动发言开关");
  });

  it("Round 11: allows Discord wizard connection test & save with ONLY Bot Token (leaving optional Application ID blank)", async () => {
    const server = stubWorldServer({
      liveProbeMode: "live",
      liveProbeIdentity: "Lolouch · Vi · Britiania (1380578081592442992)",
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("添加机器人") === true);
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("第 1 步：选聊天软件") === true);
    await click(button("Discord"));

    const tokenInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="粘贴 Bot Token"]',
    );
    expect(tokenInput).not.toBeNull();
    // Base64("1380578081592442992") = MTM4MDU3ODA4MTU5MjQ0Mjk5Mg==
    const tokenWithEncodedId = `${btoa("1380578081592442992")}.X1y2Z3.fakeSigForUnitTest`;
    await type(tokenInput!, tokenWithEncodedId);

    // Leave optional Application ID completely empty -> clicking 先测试连接 succeeds with auto-decoded Bot ID!
    await click(button("先测试连接"));
    await waitFor(() => server.lastTestRequest !== null);
    expect(server.lastTestRequest?.platform).toBe("discord");
    expect(server.lastTestRequest?.botId).toBe("1380578081592442992");
    expect(server.lastTestRequest?.liveProbe).toBe(true);

    // Shows unmistakable post-test save reminder banner with one-click CTA button
    await waitFor(() => document.body.textContent?.includes("连接测试已通过！") === true);
    expect(document.body.textContent).toContain("立即保存并启用机器人");
    expect(document.body.textContent).toContain("1380578081592442992");
  });

  it("Round 13: supports GitHub App setup wizard + per_account sessionGranularity + GitHub resource tree & CLI shortcut", async () => {
    const server = stubWorldServer({
      liveProbeMode: "live",
      liveProbeIdentity: "GitHub App #6296498",
      botsOverride: [
        {
          botId: "6296498",
          accountName: "github-6296498",
          platform: "github",
          platformLabel: "GitHub",
          label: "沙箱仓库助手",
          state: "connected",
          statusLabel: "已就绪",
          hint: "监听 SXP-Simon/world-sandbox-test 的 Issue / PR",
          autoSession: true,
          sessionGranularity: "per_account",
          accountSessionId: "s1",
          agentId: "agent-ops",
          scopeCount: 1,
          hasCredentials: true,
          transportMode: "live",
          transportState: "connected",
          identityLabel: "penguin-sandbox-bot[bot]",
        },
      ],
      scopesOverride: [
        {
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/issue/1",
          botId: "6296498",
          platform: "github",
          platformLabel: "GitHub",
          chatKind: "group",
          chatLabel: "SXP-Simon/world-sandbox-test",
          topicLabel: "#1 沙箱联调 Issue",
          statusLabel: "已挂载",
          hint: "GitHub 非 IM 外部系统讨论",
          capabilities: {
            mentionOnly: true,
            observeAll: false,
            proactiveSend: true,
            localHistoryEnabled: false,
            localHistoryCount: 0,
          },
          boundSessionIds: ["s1"],
          bindingNames: ["gh-issue-1"],
        },
      ],
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("仓库 SXP-Simon/world-sandbox-test") === true);

    // 1. Resource tree & bot card render GitHub scope + per_account granularity badge cleanly
    expect(document.body.textContent).toContain("GitHub 代码仓");
    expect(document.body.textContent).toContain("仓库 SXP-Simon/world-sandbox-test");
    expect(document.body.textContent).toContain("#1 沙箱联调 Issue");
    expect(document.body.textContent).toContain("🧭 整号单会话 · 原路回发");

    // 2. Technical Details -> World CLI shortcut renders `call github.issue.info <scopeKey>`
    await click(button("技术详情"));
    expect(document.body.textContent).toContain(
      "call github.issue.info github/6296498/repo/SXP-Simon/world-sandbox-test/issue/1",
    );

    // 3. Setup Wizard: GitHub App fields + liveProbe + 对话隔离粒度 (per_channel vs per_account)
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("GitHub（代码仓）") === true);
    await click(button("GitHub"));

    expect(document.body.textContent).toContain("非 IM 外部系统");
    expect(document.body.textContent).toContain("GitHub App ID");
    expect(document.body.textContent).toContain("安装编号 Installation ID");
    expect(document.body.textContent).toContain("要监听的仓库（逗号分隔）");
    expect(document.body.textContent).toContain("本机私钥文件路径 (.pem)");

    const appIdInput = document.querySelector<HTMLInputElement>('input[placeholder*="6296498"]');
    const installIdInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="194791610"]',
    );
    const reposInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="SXP-Simon/world-sandbox-test"]',
    );
    const pemPathInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="private-key.pem"]',
    );
    expect(appIdInput).not.toBeNull();
    expect(installIdInput).not.toBeNull();
    expect(reposInput).not.toBeNull();
    expect(pemPathInput).not.toBeNull();

    await type(appIdInput!, "6296498");
    await type(installIdInput!, "194791610");
    await type(reposInput!, "SXP-Simon/world-sandbox-test");
    await type(pemPathInput!, "C:\\Users\\Simon\\sandbox-app.private-key.pem");

    // Enable autoSession -> reveals 对话隔离粒度 (per_channel vs per_account)
    await click(switchNamed("新群自动开独立对话"));
    await waitFor(() => document.body.textContent?.includes("对话隔离粒度") === true);
    expect(document.body.textContent).toContain("🔒 每个群 / 话题独立对话（默认推荐）");
    expect(document.body.textContent).toContain("🧭 整号共用一个对话（自动原路回发）");
    await click(button("整号共用一个对话（自动原路回发）"));

    // Test connection -> sends liveProbe: true & GitHub credentials
    await click(button("先测试连接"));
    await waitFor(() => server.lastTestRequest !== null);
    expect(server.lastTestRequest?.platform).toBe("github");
    expect(server.lastTestRequest?.botId).toBe("6296498");
    expect(server.lastTestRequest?.liveProbe).toBe(true);
    expect(server.lastTestRequest?.credentials).toEqual({
      appId: "6296498",
      installationId: "194791610",
      privateKeyPath: "C:\\Users\\Simon\\sandbox-app.private-key.pem",
      repos: ["SXP-Simon/world-sandbox-test"],
    });

    // Save & enable -> sends sessionGranularity: "per_account" (top-level & config) + GitHub metadata
    await waitFor(() => document.body.textContent?.includes("立即保存并启用机器人") === true);
    await click(button("立即保存并启用机器人"));
    await waitFor(() => server.lastCreateAccountRequest !== null);
    expect(server.lastCreateAccountRequest?.platform).toBe("github");
    expect(server.lastCreateAccountRequest?.botId).toBe("6296498");
    expect(server.lastCreateAccountRequest?.autoSession).toBe(true);
    expect(server.lastCreateAccountRequest?.sessionGranularity).toBe("per_account");
    expect(server.lastCreateAccountRequest?.config).toMatchObject({
      sessionGranularity: "per_account",
      installationId: "194791610",
      repos: ["SXP-Simon/world-sandbox-test"],
    });
  });

  it("Round 14: renders GitHub Issue/PR/Discussion badges, maintainer capability matrix, PR playbook cards, and Round 14 CLI shortcuts (GitHub PR + Discord commands sync)", async () => {
    const prefillComposer = vi.fn();
    stubWorldServer({
      botsOverride: [
        {
          botId: "6296498",
          accountName: "github-6296498",
          platform: "github",
          platformLabel: "GitHub",
          label: "沙箱仓库维护助手",
          state: "connected",
          statusLabel: "已就绪",
          hint: "监听 SXP-Simon/world-sandbox-test 的 Issue / PR / Discussion",
          autoSession: true,
          agentId: "agent-ops",
          scopeCount: 3,
          hasCredentials: true,
          transportMode: "live",
          transportState: "connected",
          identityLabel: "penguin-sandbox-bot[bot]",
        },
        {
          botId: "1380578081592442992",
          accountName: "discord-1380578081592442992",
          platform: "discord",
          platformLabel: "Discord",
          label: "Discord 运维助手",
          state: "connected",
          statusLabel: "已就绪",
          hint: "支持 Slash 斜杠指令与频道回复",
          autoSession: true,
          agentId: "agent-ops",
          scopeCount: 1,
          hasCredentials: true,
          transportMode: "live",
          transportState: "connected",
        },
      ],
      scopesOverride: [
        {
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2",
          botId: "6296498",
          platform: "github",
          platformLabel: "GitHub",
          chatKind: "group",
          chatLabel: "SXP-Simon/world-sandbox-test",
          topicLabel: "#2 新增自动化审查流水线",
          statusLabel: "已挂载",
          hint: "GitHub PR 代码审查空间",
          capabilities: {
            mentionOnly: true,
            observeAll: false,
            proactiveSend: true,
            localHistoryEnabled: false,
            localHistoryCount: 0,
          },
          capabilityMatrix: [
            {
              key: "github.pr.files",
              label: "查看 PR 改动文件列表",
              category: "platform",
              status: "allowed",
              statusLabel: "✅ 可用",
              reason: "支持拉取 PR 变更文件与 patch 摘要。",
            },
            {
              key: "github.pr.checks",
              label: "查询 PR CI 检查状态",
              category: "platform",
              status: "allowed",
              statusLabel: "✅ 可用",
              reason: "支持读取 Checks 与可合并状态。",
            },
            {
              key: "github.pr.review",
              label: "提交 PR 代码审查意见",
              category: "platform",
              status: "allowed",
              statusLabel: "✅ 可用",
              reason: "支持发布 Review 评审结论。",
            },
            {
              key: "github.pr.merge",
              label: "合并 GitHub PR",
              category: "platform",
              status: "locked",
              statusLabel: "🔒 未开通",
              reason: "需要 GitHub App 开启仓库写入权限并通过本机审批。",
              unlockHint: "在 GitHub App 设置开启 Contents: Read and write 权限后即可发起合并审批。",
            },
          ],
          boundSessionIds: ["s1"],
          bindingNames: ["gh-pr-2"],
        },
        {
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/issue/1",
          botId: "6296498",
          platform: "github",
          platformLabel: "GitHub",
          chatKind: "group",
          chatLabel: "SXP-Simon/world-sandbox-test",
          topicLabel: "#1 登录异常反馈",
          statusLabel: "已挂载",
          hint: "GitHub Issue 讨论",
          capabilities: {
            mentionOnly: true,
            observeAll: false,
            proactiveSend: true,
            localHistoryEnabled: false,
            localHistoryCount: 0,
          },
          boundSessionIds: ["s1"],
          bindingNames: ["gh-issue-1"],
        },
        {
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/discussion/3",
          botId: "6296498",
          platform: "github",
          platformLabel: "GitHub",
          chatKind: "group",
          chatLabel: "SXP-Simon/world-sandbox-test",
          topicLabel: "#3 架构路线讨论",
          statusLabel: "已挂载",
          hint: "GitHub Discussion 社区讨论区",
          capabilities: {
            mentionOnly: true,
            observeAll: false,
            proactiveSend: true,
            localHistoryEnabled: false,
            localHistoryCount: 0,
          },
          boundSessionIds: ["s1"],
          bindingNames: ["gh-disc-3"],
        },
        {
          scopeKey: "discord/1380578081592442992/group/149000111222333",
          botId: "1380578081592442992",
          platform: "discord",
          platformLabel: "Discord",
          chatKind: "group",
          chatLabel: "发布协同频道",
          statusLabel: "已挂载",
          hint: "Discord 频道",
          capabilities: {
            mentionOnly: true,
            observeAll: false,
            proactiveSend: true,
            localHistoryEnabled: false,
            localHistoryCount: 0,
          },
          boundSessionIds: ["s1"],
          bindingNames: ["dc-release"],
        },
      ],
    });

    await mount(
      inProjectWithChatSession(
        prefillComposer,
        h(MessagingPanel, { sessionId: "s1", active: false }),
      ),
    );
    await waitFor(() => document.body.textContent?.includes("PR #2 · 代码审查") === true);

    // 1. All three GitHub resource type badges render distinctly in the tree
    expect(document.body.textContent).toContain("Issue #1");
    expect(document.body.textContent).toContain("PR #2 · 代码审查");
    expect(document.body.textContent).toContain("Discussion #3 · 讨论区");

    // 2. GitHub maintainer capability matrix + approval badge + unlock hint render clearly
    expect(document.body.textContent).toContain("查看 PR 改动文件列表");
    expect(document.body.textContent).toContain("查询 PR CI 检查状态");
    expect(document.body.textContent).toContain("提交 PR 代码审查意见");
    expect(document.body.textContent).toContain("合并 GitHub PR");
    expect(document.body.textContent).toContain("需本机审批");
    expect(document.body.textContent).toContain("Contents: Read and write");

    // 3. GitHub PR playbook cards prefill composer on click
    const reviewCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("审查这个 PR 的代码改动并给出建议"),
    );
    expect(reviewCard).toBeDefined();
    await click(reviewCard!);
    expect(prefillComposer).toHaveBeenCalledWith(
      expect.stringContaining("SXP-Simon/world-sandbox-test / #2 新增自动化审查流水线"),
    );

    const checksCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("检查这个 PR 的 CI 状态和可合并情况"),
    );
    expect(checksCard).toBeDefined();
    await click(checksCard!);
    expect(prefillComposer).toHaveBeenCalledWith(expect.stringContaining("CI 检查状态"));

    // 4. Technical Details CLI shortcuts include github.pr.files & github.pr.checks for GitHub PR scope
    await click(button("技术详情"));
    expect(document.body.textContent).toContain(
      "call github.pr.files github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2",
    );
    expect(document.body.textContent).toContain(
      "call github.pr.checks github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2",
    );

    // 5. Selecting the Discord scope switches CLI shortcut to include discord.commands.sync
    const discordScopeBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("发布协同频道"),
    );
    expect(discordScopeBtn).toBeDefined();
    await click(discordScopeBtn!);
    await waitFor(
      () =>
        document.body.textContent?.includes(
          "call discord.commands.sync discord/1380578081592442992/group/149000111222333",
        ) === true,
    );
  });

  it("Round 14: renders github_pr_merge high-risk approval modal with structured metadata and success/failure receipts", async () => {
    // Case A: Successful merge with SHA receipt
    stubWorldServer({
      approvalsOverride: [
        {
          id: "apr_gh_merge_1",
          kind: "github_pr_merge",
          kindLabel: "合并 GitHub PR",
          status: "pending",
          title: "合并 SXP-Simon/world-sandbox-test PR #2",
          summary: "所有 CI 检查已通过，申请将 PR #2 以 squash 方式合入 main 分支。",
          impact: "将向目标仓库 main 分支写入合并提交并关闭 PR #2。",
          sourceScopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2",
          requestedBy: "SXP-Simon",
          payload: {
            owner: "SXP-Simon",
            repo: "world-sandbox-test",
            prNumber: 2,
            mergeMethod: "squash",
            commitTitle: "feat: add round 14 checks (#2)",
          },
          viewVersion: 1,
          createdAt: "2026-12-19T09:30:00Z",
        },
      ],
      approvalResolveHandler: (id) => ({
        payload: {
          approval: {
            id,
            kind: "github_pr_merge",
            kindLabel: "合并 GitHub PR",
            status: "approved",
            title: "合并 SXP-Simon/world-sandbox-test PR #2",
            summary: "所有 CI 检查已通过，申请将 PR #2 以 squash 方式合入 main 分支。",
            impact: "将向目标仓库 main 分支写入合并提交并关闭 PR #2。",
            payload: {},
            viewVersion: 2,
            createdAt: "2026-12-19T09:30:00Z",
          },
          effect: {
            applied: true,
            kind: "github_pr_merge",
            summary: "已成功合并 PR #2 到 main 分支（sha: abc1234def5678）。",
            receiptId: "abc1234def5678",
          },
          duplicate: false,
        },
      }),
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("立即审核") === true);
    expect(document.body.textContent).toContain("合并 GitHub PR");

    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("高风险代码合并") === true);
    expect(document.body.textContent).toContain("改动仓库目标分支的提交历史");
    expect(document.body.textContent).toContain("SXP-Simon/world-sandbox-test");
    expect(document.body.textContent).toContain("#2");
    expect(document.body.textContent).toContain("squash（压缩合并");
    expect(document.body.textContent).toContain("SXP-Simon");

    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("✅ 操作已批准生效") === true);
    expect(document.body.textContent).toContain("已成功合并 PR #2 到 main 分支");
    expect(document.body.textContent).toContain("合并提交 SHA");
    expect(document.body.textContent).toContain("abc1234def5678");

    await unmountAll();

    // Case B: Merge failed due to missing GitHub App Contents: Read and write permission
    stubWorldServer({
      approvalsOverride: [
        {
          id: "apr_gh_merge_403",
          kind: "github_pr_merge",
          kindLabel: "合并 GitHub PR",
          status: "pending",
          title: "合并 SXP-Simon/world-sandbox-test PR #5",
          summary: "申请将 PR #5 以 rebase 方式合入 main 分支。",
          impact: "将把 PR #5 的提交线性合入目标分支。",
          sourceScopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/5",
          requestedBy: "maintainer-bot",
          payload: {
            repo: "SXP-Simon/world-sandbox-test",
            pull_number: 5,
            merge_method: "rebase",
          },
          viewVersion: 1,
          createdAt: "2026-12-19T09:35:00Z",
        },
      ],
      approvalResolveHandler: (id) => ({
        payload: {
          approval: {
            id,
            kind: "github_pr_merge",
            kindLabel: "合并 GitHub PR",
            status: "approved",
            title: "合并 SXP-Simon/world-sandbox-test PR #5",
            summary: "申请将 PR #5 以 rebase 方式合入 main 分支。",
            impact: "将把 PR #5 的提交线性合入目标分支。",
            payload: {},
            viewVersion: 2,
            createdAt: "2026-12-19T09:35:00Z",
          },
          effect: {
            applied: false,
            kind: "github_pr_merge",
            summary: "合并 PR #5 失败：GitHub 返回 403 Resource not accessible by integration。",
          },
          duplicate: false,
        },
      }),
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("立即审核") === true);
    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("rebase（变基合并") === true);

    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("❌ 已批准，但执行失败") === true);
    expect(document.body.textContent).toContain("403 Resource not accessible by integration");
    expect(document.body.textContent).toContain("Contents");
    expect(document.body.textContent).toContain("Read and write");
  });

  it("Round 15: supports first-message one-click owner claim banner, Pass-Through badge, cursor watermark, Round 15 CLI shortcuts, and Router-Worker / Cursor playbook cards", async () => {
    const prefillComposer = vi.fn();
    const server = stubWorldServer({
      pendingOwnersOverride: [
        {
          platform: "telegram",
          platformLabel: "Telegram",
          botId: "bot42",
          accountName: "acc-tg-42",
          botLabel: "研发通知机器人",
          senderId: "tg_user_9901",
          senderLabel: "Simon",
          scopeKey: "telegram/bot42/private/tg_user_9901",
          chatKind: "private",
          chatLabel: "Simon",
          firstMessagePreview: "你好，这是我第一次给你发消息",
          messageCount: 1,
          lastSeenAt: "2026-12-19T15:00:00Z",
        },
      ],
      scopesOverride: [
        {
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/43",
          botId: "bot42",
          platform: "telegram",
          platformLabel: "Telegram",
          chatKind: "group",
          chatLabel: "核心研发群",
          topicLabel: "PR #43 直通专窗",
          statusLabel: "已挂载",
          hint: "已配置精确直通 Worker 会话",
          isPassThrough: true,
          cursors: [
            {
              consumer: "router",
              scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/43",
              cursorSeq: 42,
              updatedAt: "2026-12-19T15:01:00Z",
            },
            {
              consumer: "worker-pr43",
              scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/43",
              cursorSeq: 45,
              updatedAt: "2026-12-19T15:02:00Z",
            },
          ],
          capabilities: {
            mentionOnly: false,
            observeAll: true,
            proactiveSend: true,
            localHistoryEnabled: true,
            localHistoryCount: 1,
          },
          boundSessionIds: ["s1"],
          bindingNames: ["pt-pr43-s1"],
        },
      ],
      bindingsOverride: [
        {
          name: "pt-pr43-s1",
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/43",
          sessionId: "s1",
          botId: "bot42",
          platform: "telegram",
          chatKind: "group",
          chatLabel: "核心研发群",
          topicLabel: "PR #43 直通专窗",
          on: "mention",
          observe: false,
          back: "reply",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: true,
          enabled: true,
          isPassThrough: true,
          createdAt: "2026-12-19T15:00:00Z",
          updatedAt: "2026-12-19T15:00:00Z",
        },
      ],
    });

    await mount(
      inProjectWithChatSession(
        prefillComposer,
        h(MessagingPanel, { sessionId: "s1", active: false }),
      ),
    );
    await waitFor(() => document.body.textContent?.includes("👋 收到首次打招呼，确认认主") === true);

    // 1. First-message owner claim banner renders warmly with zero ID copy-paste & triggers POST /api/world/auth/claim-owner
    expect(document.body.textContent).toContain("@Simon");
    expect(document.body.textContent).toContain("研发通知机器人");
    expect(document.body.textContent).toContain("你好，这是我第一次给你发消息");
    await click(button("确认认主并开启私聊"));
    await waitFor(() => server.lastClaimOwnerRequest !== null);
    expect(server.lastClaimOwnerRequest).toEqual({
      platform: "telegram",
      botId: "bot42",
      senderId: "tg_user_9901",
      label: "Simon",
      bindPrivateChat: true,
    });
    await waitFor(
      () => document.body.textContent?.includes("✅ 已确认可信主人并开启私聊") === true,
    );
    expect(document.body.textContent).not.toContain("👋 收到首次打招呼，确认认主");

    // 2. Pass-Through badge & persisted cursor watermark render cleanly in 我的机器人与群
    expect(document.body.textContent).toContain("🎯 精确直通 (Pass-Through)");
    expect(document.body.textContent).toContain(
      "精确绑定优先于账号级 Router 默认会话，摘绑后自动回落",
    );
    expect(document.body.textContent).toContain("已读游标：");
    expect(document.body.textContent).toContain("router #42");
    expect(document.body.textContent).toContain("worker-pr43 #45");

    // 3. Round 15 playbook cards prefill composer cleanly
    const routerWorkerCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("用 Router-Worker 模式接管当前空间"),
    );
    expect(routerWorkerCard).toBeDefined();
    await click(routerWorkerCard!);
    expect(prefillComposer).toHaveBeenCalledWith(expect.stringContaining("Router-Worker"));

    const cursorUnreadCard = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("按游标查未读并自主决定是否回复"),
    );
    expect(cursorUnreadCard).toBeDefined();
    await click(cursorUnreadCard!);
    expect(prefillComposer).toHaveBeenCalledWith(expect.stringContaining("NO_REPLY"));

    // 4. Technical Details CLI shortcut card includes Round 15 commands
    await click(button("技术详情"));
    expect(document.body.textContent).toContain("auth status");
    expect(document.body.textContent).toContain("cursor ls");
    expect(document.body.textContent).toContain("guide");
    expect(document.body.textContent).toContain(
      'call reply github/6296498/repo/SXP-Simon/world-sandbox-test/pr/43 --to <eventId> --text "收到"',
    );

    // 5. 回复规则 view renders Pass-Through badge while keeping strictly the 3 base trigger modes
    await click(button("回复规则"));
    await waitFor(() => document.body.textContent?.includes("群里来消息时，何时唤醒 AI") === true);
    expect(document.body.textContent).toContain("🎯 精确直通 (Pass-Through)");
    expect(document.body.textContent).toContain(
      "精确绑定优先于账号级 Router 默认会话，摘绑后自动回落",
    );
    expect(document.body.textContent).toContain("仅旁听");
    expect(document.body.textContent).toContain("被 @ 才回复");
    expect(document.body.textContent).toContain("每句都回复");
  });

  it("Round 16: renders Worker status strip with navigation, Pre-Dispatch Filters quick debounce & delete, groupJoinPolicy selector, and Round 16 CLI shortcuts", async () => {
    const server = stubWorldServer({
      workersOverride: [
        {
          sessionId: "worker-sess-42",
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/44",
          branch: "feat/fix-auth-flow",
          status: "completed",
          summary: "已完成 OAuth 回调修复并通过 12 项单测",
          prUrl: "https://github.com/SXP-Simon/world-sandbox-test/pull/44",
          startedAt: "2026-12-19T16:50:00Z",
          updatedAt: "2026-12-19T16:55:00Z",
        },
        {
          sessionId: "worker-sess-45",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          branch: "fix/debounce-queue",
          status: "running",
          summary: "正在排查连发合批队列边界条件",
          startedAt: "2026-12-19T17:00:00Z",
          updatedAt: "2026-12-19T17:01:00Z",
        },
      ],
      filtersOverride: [
        {
          name: "custom-cmd-guard",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          kind: "command",
          config: { command: "node ./scripts/filter.mjs" },
          enabled: true,
          createdAt: "2026-12-19T16:00:00Z",
          updatedAt: "2026-12-19T16:00:00Z",
        },
      ],
    });

    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("后台 Worker 运行状态") === true);

    // 1. Active & completed Worker cards render status badges, worktree branch, summary, clickable prUrl, and one-click session jump
    expect(document.body.textContent).toContain("已完成");
    expect(document.body.textContent).toContain("运行中");
    expect(document.body.textContent).toContain("feat/fix-auth-flow");
    expect(document.body.textContent).toContain("fix/debounce-queue");
    expect(document.body.textContent).toContain("已完成 OAuth 回调修复并通过 12 项单测");
    const prLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/SXP-Simon/world-sandbox-test/pull/44"]',
    );
    expect(prLink).not.toBeNull();
    expect(prLink?.textContent).toContain("https://github.com/SXP-Simon/world-sandbox-test/pull/44");

    const openWorkerButtons = [...document.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes("打开 Worker 对话 →"),
    );
    expect(openWorkerButtons.length).toBe(2);
    await click(openWorkerButtons[0]!);
    await waitFor(
      () =>
        document.querySelector('[data-testid="router-location"]')?.textContent ===
        "/chat/worker-sess-42",
    );

    // 2. Persisted Filters list rendering, quick action "开启防连发合批 (4秒)", and "移除" button
    expect(document.body.textContent).toContain("custom-cmd-guard");
    expect(document.body.textContent).toContain("自定义脚本");
    expect(document.body.textContent).toContain("penguin world filter set");

    await click(button("开启防连发合批 (4秒)"));
    await waitFor(() => server.lastUpsertFilterRequest !== null);
    expect(server.lastUpsertFilterRequest).toEqual({
      name: "default-debounce",
      scopeKey: "telegram/bot42/group/-10088/topic/7",
      kind: "debounce",
      config: { windowMs: 4000 },
    });
    await waitFor(() => document.body.textContent?.includes("default-debounce") === true);
    expect(document.body.textContent).toContain("debounce");

    // Remove the first filter ("custom-cmd-guard") -> calls DELETE /api/world/filters/custom-cmd-guard
    const removeButtons = [...document.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "移除",
    );
    expect(removeButtons.length).toBeGreaterThanOrEqual(2);
    await click(removeButtons[0]!);
    await waitFor(() => server.deletedFilterNames.includes("custom-cmd-guard"));
    await waitFor(() => !document.body.textContent?.includes("custom-cmd-guard"));

    // 3. Round 16 CLI shortcuts inside "技术详情"
    await click(button("技术详情"));
    expect(document.body.textContent).toContain("auth set telegram --prompt");
    expect(document.body.textContent).toContain("auth onetime telegram");
    expect(document.body.textContent).toContain("filter ls");
    expect(document.body.textContent).toContain("workers ls");

    // 4. First-time groupJoinPolicy toggle in Setup Wizard (defaults to discover_only, switchable to auto_session)
    await click(button("添加机器人"));
    await waitFor(() => document.body.textContent?.includes("新拉进陌生群时的行为") === true);
    expect(document.body.textContent).toContain("先静默发现再通知我（防社死推荐）");
    expect(document.body.textContent).toContain("自动建对话并按规则回复");
    expect(button("先静默发现再通知我（防社死推荐）").getAttribute("aria-pressed")).toBe("true");
    expect(button("自动建对话并按规则回复").getAttribute("aria-pressed")).toBe("false");

    // Switch to Telegram so manual fields are visible
    await click(button("Telegram"));
    const tokenInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="7412345678:AAHxxxxxxx"]',
    );
    expect(tokenInput).not.toBeNull();
    await type(tokenInput!, "7412345678:AAHtestTokenForR16");

    // Toggle groupJoinPolicy to auto_session and save
    await click(button("自动建对话并按规则回复"));
    expect(button("自动建对话并按规则回复").getAttribute("aria-pressed")).toBe("true");
    await click(button("保存并启用机器人"));
    await waitFor(() => server.lastCreateAccountRequest !== null);
    expect(server.lastCreateAccountRequest?.groupJoinPolicy).toBe("auto_session");

    // 5. Account settings in "回复规则" also exposes groupJoinPolicy toggle
    await click(button("回复规则"));
    await waitFor(() => document.body.textContent?.includes("机器人整号规则") === true);
    expect(document.body.textContent).toContain("新拉进陌生群时的行为");
    expect(document.body.textContent).toContain("先静默发现再通知我（防社死推荐）");
  });

  it("Round 17: renders Worker concurrency badge (并发运行 X / Y) and queue depth pill (排队中 N)", async () => {
    stubWorldServer({
      runtimeOverride: {
        activeWorkerCount: 2,
        maxConcurrentWorkers: 3,
        queuedDispatchCount: 4,
      },
      workersOverride: [
        {
          sessionId: "worker-r17-1",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          branch: "feat/r17-worker-1",
          status: "running",
          summary: "正在运行 Worker 任务 1",
          startedAt: "2026-12-20T03:40:00Z",
          updatedAt: "2026-12-20T03:41:00Z",
        },
        {
          sessionId: "worker-r17-2",
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/45",
          branch: "feat/r17-worker-2",
          status: "running",
          summary: "正在运行 Worker 任务 2",
          startedAt: "2026-12-20T03:42:00Z",
          updatedAt: "2026-12-20T03:43:00Z",
        },
      ],
    });

    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("后台 Worker 运行状态") === true);

    expect(document.body.textContent).toContain("并发运行 2 / 3");
    expect(document.body.textContent).toContain("排队中 4");

    // Fallback check when runtime omits activeWorkerCount / maxConcurrentWorkers / queuedDispatchCount
    await unmountAll();
    stubWorldServer({
      workersOverride: [
        {
          sessionId: "worker-r17-fallback",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          status: "running",
          summary: "单任务回退测试",
          startedAt: "2026-12-20T03:44:00Z",
          updatedAt: "2026-12-20T03:44:30Z",
        },
      ],
    });
    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("并发运行 1 / 3") === true);
    expect(document.body.textContent).not.toContain("排队中");
  });

  it("Round 17: renders chat-inline WorldOnboardCard (oneTimeUrl, copyable CLI, QR hint, security notice) and wires into SessionWorkGroup", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const telegramToolOutput = JSON.stringify({
      ok: true,
      action: "start",
      worldOnboardCard: true,
      challenge: {
        platform: "telegram",
        platformLabel: "Telegram",
        kind: "credential_input",
        title: "接入 Telegram 机器人",
        summary: "通过本机安全录入表或无回显终端命令保存 Bot Token。",
        steps: [
          "在 Telegram 找到 @BotFather 并发送 /newbot 创建机器人",
          "点击下方本机安全录入表粘贴 Bot Token 并完成探活",
          "给机器人发送第一条私聊消息，然后在电脑端确认认主",
        ],
        cliCommand: "penguin world --server http://127.0.0.1:7369 auth set telegram --prompt",
        oneTimeUrl: "http://127.0.0.1:7369/api/world/auth/onetime/tk_r17_abc",
        qrSupported: false,
        fields: [{ key: "botToken", label: "Bot Token", required: true, secret: true }],
        securityNotice: "安全红线：绝不在聊天框发送明文 Bot Token。",
      },
    });

    // Non-card payloads (e.g. action: "status") must not render an onboarding card
    expect(parseWorldOnboardResult(JSON.stringify({ ok: true, action: "status", accounts: [] }))).toBeNull();
    expect(parseWorldOnboardResult("not-json")).toBeNull();

    // 1. Direct WorldOnboardCard rendering for Telegram
    await mount(h(WorldOnboardCard, { rawOutput: telegramToolOutput }));
    expect(document.body.textContent).toContain("Telegram");
    expect(document.body.textContent).toContain("接入 Telegram 机器人");
    expect(document.body.textContent).toContain("在 Telegram 找到 @BotFather 并发送 /newbot 创建机器人");
    expect(document.body.textContent).toContain("密钥直写本机保险库，绝不进入聊天记录和大模型上下文");

    const oneTimeLink = document.querySelector<HTMLAnchorElement>(
      'a[href="http://127.0.0.1:7369/api/world/auth/onetime/tk_r17_abc"]',
    );
    expect(oneTimeLink).not.toBeNull();
    expect(oneTimeLink?.textContent).toContain("🔐 打开本机安全录入表（5 分钟有效，不进聊天记录）");
    expect(oneTimeLink?.getAttribute("target")).toBe("_blank");
    expect(oneTimeLink?.getAttribute("rel")).toBe("noopener noreferrer");

    await click(button("复制命令"));
    await waitFor(() => writeText.mock.calls.length === 1);
    expect(writeText).toHaveBeenCalledWith(
      "penguin world --server http://127.0.0.1:7369 auth set telegram --prompt",
    );
    await waitFor(() => document.body.textContent?.includes("已复制") === true);

    // 2. QR-supported platform (WeChat) renders QR scan hint
    await unmountAll();
    const wechatToolOutput = JSON.stringify({
      ok: true,
      action: "start",
      worldOnboardCard: true,
      challenge: {
        platform: "wechat",
        platformLabel: "微信",
        kind: "qr_scan",
        title: "接入 微信 机器人",
        summary: "支持手机扫码一键登录，无需手动复制密钥。",
        steps: ["打开微信扫一扫完成确认", "自动上线后发送首条消息完成认主"],
        cliCommand: "penguin world --server http://127.0.0.1:7369 auth login wechat --qr",
        qrSupported: true,
        fields: [],
        securityNotice: "密钥直写本机保险库，绝不进入聊天记录和大模型上下文",
      },
    });
    await mount(h(WorldOnboardCard, { rawOutput: wechatToolOutput }));
    expect(document.body.textContent).toContain("支持手机扫码");
    expect(document.body.textContent).toContain("远程控制 → 添加机器人");
    expect(document.body.textContent).toContain("auth login wechat --qr");

    // 3. End-to-end chat stream integration: SessionWorkGroup stays inline even when settled/folded
    await unmountAll();
    const unregister = registerWorldOnboardInlineCard();
    try {
      const toolItem: ToolCallItem = {
        kind: "tool_call",
        id: 101,
        toolCallId: "tc_onboard_1",
        name: "world_onboard",
        argumentsText: JSON.stringify({ action: "start", platform: "telegram" }),
        callStreaming: false,
        callComplete: true,
        output: telegramToolOutput,
        outputStreaming: false,
        outputComplete: true,
      };
      const streamCtx: StreamRenderContext = {
        pendingApprovals: new Map(),
        onApprove: vi.fn().mockResolvedValue(undefined),
        origin: [],
        taskRunning: false,
      };
      // isLast=false mimics a settled turn where SessionStepGroup is collapsed by default
      await mount(
        h(SessionWorkGroup, {
          items: [toolItem],
          ctx: streamCtx,
          isLast: false,
        }),
      );
      const cards = document.querySelectorAll('[data-testid="world-onboard-card"]');
      expect(cards.length).toBe(1);
      expect(cards[0]?.textContent).toContain("🔐 打开本机安全录入表（5 分钟有效，不进聊天记录）");
      expect(cards[0]?.textContent).toContain("密钥直写本机保险库，绝不进入聊天记录和大模型上下文");
    } finally {
      unregister();
    }
  });

  it("Round 18: renders and switches 任务过程反馈 (off / reaction / live_edit) via PATCH /api/world/accounts/:name/security", async () => {
    const server = stubWorldServer();
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("任务过程反馈") === true);

    const reactionBtn = button("表情提示（👀 接单 → ✅ 完成）");
    const liveEditBtn = button("实时刷新进度与「停止」按钮（TG / Discord）");
    const offBtn = button("关闭过程提示（仅发最终回复）");

    expect(reactionBtn.getAttribute("aria-pressed")).toBe("true");
    expect(liveEditBtn.getAttribute("aria-pressed")).toBe("false");
    expect(offBtn.getAttribute("aria-pressed")).toBe("false");

    // Switch to live_edit
    await click(liveEditBtn);
    await waitFor(() => server.lastSecurityPatchRequest?.turnProgressMode === "live_edit");
    expect(server.lastSecurityPatchRequest).toEqual({ turnProgressMode: "live_edit" });
    await waitFor(() => button("实时刷新进度与「停止」按钮（TG / Discord）").getAttribute("aria-pressed") === "true");

    // Switch to off
    await click(button("关闭过程提示（仅发最终回复）"));
    await waitFor(() => server.lastSecurityPatchRequest?.turnProgressMode === "off");
    expect(server.lastSecurityPatchRequest).toEqual({ turnProgressMode: "off" });
    await waitFor(() => button("关闭过程提示（仅发最终回复）").getAttribute("aria-pressed") === "true");

    // Switch back to reaction
    await click(button("表情提示（👀 接单 → ✅ 完成）"));
    await waitFor(() => server.lastSecurityPatchRequest?.turnProgressMode === "reaction");
    expect(server.lastSecurityPatchRequest).toEqual({ turnProgressMode: "reaction" });
    await waitFor(() => button("表情提示（👀 接单 → ✅ 完成）").getAttribute("aria-pressed") === "true");
  });

  it("Round 18: supports 「⏹ 停止当前轮」 on bound scope & running Workers and 「↗ 接力到其他群」 inline relay flow", async () => {
    const server = stubWorldServer({
      workersOverride: [
        {
          sessionId: "worker-r18-run",
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/48",
          branch: "feat/r18-live-progress",
          status: "running",
          summary: "正在运行 R18 后台 Worker",
          startedAt: "2026-12-20T04:50:00Z",
          updatedAt: "2026-12-20T04:51:00Z",
        },
        {
          sessionId: "worker-r18-done",
          scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/47",
          branch: "feat/r18-done",
          status: "completed",
          summary: "已完成的 Worker 不显示停止按钮",
          startedAt: "2026-12-20T04:40:00Z",
          updatedAt: "2026-12-20T04:45:00Z",
        },
      ],
    });

    await mount(inRoutedProject("/chat/s1", h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("后台 Worker 运行状态") === true);

    // Expect 2 "⏹ 停止当前轮" buttons: 1 for the running Worker (not the completed one) + 1 for the selected bound scope
    const stopButtons = [...document.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "⏹ 停止当前轮",
    );
    expect(stopButtons.length).toBe(2);

    // 1. Click Stop on the running Worker row (first in DOM)
    await click(stopButtons[0]!);
    await waitFor(() => server.stopRequests.length === 1);
    expect(server.stopRequests[0]).toEqual({
      scopeKey: "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/48",
      sessionId: "worker-r18-run",
    });

    // 2. Click Stop on the selected bound scope detail card (second in DOM)
    await click(stopButtons[1]!);
    await waitFor(() => server.stopRequests.length === 2);
    expect(server.stopRequests[1]).toEqual({
      scopeKey: "telegram/bot42/group/-10088/topic/7",
      sessionId: "s1",
    });
    await waitFor(
      () =>
        document.body.textContent?.includes(
          "已停止 telegram/bot42/group/-10088/topic/7 当前轮任务并清理 1 条排队消息。",
        ) === true,
    );

    // 3. Open "↗ 接力到其他群" inline mini-form, select discovered peer scope and confirm relay
    await click(button("↗ 接力到其他群"));
    await waitFor(() => document.querySelector('select[aria-label="选择接力目标群"]') !== null);
    const selectEl = document.querySelector<HTMLSelectElement>(
      'select[aria-label="选择接力目标群"]',
    );
    expect(selectEl?.value).toBe("telegram/bot42/group/-10099");

    await click(button("确认接力"));
    await waitFor(() => server.relayRequests.length === 1);
    expect(server.relayRequests[0]).toEqual({
      fromScopeKey: "telegram/bot42/group/-10088/topic/7",
      toScopeKey: "telegram/bot42/group/-10099",
    });
    await waitFor(
      () => document.body.textContent?.includes("原聊天记录留在源群，AI 记忆已无缝衔接") === true,
    );

    // 4. Also supports manually typing a custom target scopeKey
    await click(button("↗ 接力到其他群"));
    const customInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="手动输入接力目标"]',
    );
    expect(customInput).not.toBeNull();
    await type(customInput!, "discord/bot99/group/chan-888");
    await click(button("确认接力"));
    await waitFor(() => server.relayRequests.length === 2);
    expect(server.relayRequests[1]).toEqual({
      fromScopeKey: "telegram/bot42/group/-10088/topic/7",
      toScopeKey: "discord/bot99/group/chan-888",
    });
  });

  it("Round 18: renders interactive 「待确认提问」 cards and supports desktop click-to-answer", async () => {
    const server = stubWorldServer({
      questionsOverride: [
        {
          id: "q_r18_pending",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          sessionId: "s1",
          question: "这次发布要走灰度环境还是直接上生产？",
          options: [
            { id: "opt_canary", label: "先走灰度 10%", description: "稳妥验证后再全量" },
            { id: "opt_prod", label: "直接全量发布" },
          ],
          status: "pending",
          renderMode: "buttons",
          expiresAt: "2026-12-20T06:00:00Z",
          createdAt: "2026-12-20T05:00:00Z",
          updatedAt: "2026-12-20T05:00:00Z",
        },
        {
          id: "q_r18_answered",
          scopeKey: "telegram/bot42/group/-10099",
          sessionId: "s1",
          question: "日志级别要开 debug 吗？",
          options: [
            { id: "opt_info", label: "保持 info" },
            { id: "opt_debug", label: "临时开 debug" },
          ],
          status: "answered",
          selectedOptionId: "opt_info",
          answerText: "保持 info",
          answeredBy: "tg_owner_1",
          renderMode: "text",
          expiresAt: "2026-12-20T05:30:00Z",
          createdAt: "2026-12-20T04:50:00Z",
          updatedAt: "2026-12-20T04:51:00Z",
        },
        {
          id: "q_r18_expired",
          scopeKey: "telegram/bot42/group/-10099",
          question: "是否同步发送邮件通知？",
          options: [{ id: "opt_yes", label: "发送" }],
          status: "expired",
          renderMode: "text",
          expiresAt: "2026-12-20T04:30:00Z",
          createdAt: "2026-12-20T04:00:00Z",
          updatedAt: "2026-12-20T04:30:00Z",
        },
      ],
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("待确认提问") === true);

    // Check badges, render mode pills, target scopes, and answered/expired states
    expect(document.body.textContent).toContain("1 个待回答");
    expect(document.body.textContent).toContain("待回答");
    expect(document.body.textContent).toContain("已回答");
    expect(document.body.textContent).toContain("已超时");
    expect(document.body.textContent).toContain("原生按钮");
    expect(document.body.textContent).toContain("编号文本");
    expect(document.body.textContent).toContain("这次发布要走灰度环境还是直接上生产？");
    expect(document.body.textContent).toContain("✅ 已选择：保持 info（由 tg_owner_1 回答）");

    // Switching to another sub-tab shows subtle top cue banner for pending questions
    await click(button("回复规则"));
    await waitFor(() => document.body.textContent?.includes("前往回答") === true);
    await click(button("前往回答"));
    await waitFor(() => document.body.textContent?.includes("先走灰度 10%") === true);

    // Desktop click-to-answer calls POST /api/world/runtime/questions/:id/answer with answeredBy: "local_desktop"
    await click(button("先走灰度 10%"));
    await waitFor(() => server.questionAnswerRequests.length === 1);
    expect(server.questionAnswerRequests[0]).toEqual({
      id: "q_r18_pending",
      body: {
        optionId: "opt_canary",
        answeredBy: "local_desktop",
      },
    });

    // After refresh, the answered question shows ✅ 已选择 with 电脑端主人
    await waitFor(
      () =>
        document.body.textContent?.includes("✅ 已选择：先走灰度 10%（由 电脑端主人 回答）") ===
        true,
    );
  });

  it("Round 19: renders dual-direction filter sections (被动接收脚本 & 被动发送脚本), binding/fail-safe badges, attached scope filters, and active vs passive copy", async () => {
    stubWorldServer({
      bindingsOverride: [
        {
          name: "tg-release-s1",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          sessionId: "s1",
          botId: "bot42",
          platform: "telegram",
          chatKind: "group",
          chatLabel: "核心研发群",
          topicLabel: "发布频道",
          on: "all",
          observe: true,
          back: "send",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: true,
          inboundFilter: "sample-30pct",
          outboundFilter: "mask-internal-ip",
          enabled: true,
          createdAt: "2026-12-20T06:00:00Z",
          updatedAt: "2026-12-20T06:00:00Z",
        },
      ],
      filtersOverride: [
        {
          name: "sample-30pct",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          direction: "inbound",
          bindingName: "tg-release-s1",
          kind: "command",
          config: { command: "node ./scripts/sample-30pct.mjs", timeoutMs: 5000 },
          onError: "drop",
          enabled: true,
          createdAt: "2026-12-20T06:00:00Z",
          updatedAt: "2026-12-20T06:00:00Z",
        },
        {
          name: "mask-internal-ip",
          scopeKey: "telegram/bot42/group/-10088/topic/7",
          direction: "outbound",
          bindingName: "tg-release-s1",
          kind: "command",
          config: { command: "node ./scripts/mask-ip.mjs", args: ["--redact"], timeoutMs: 5000 },
          onError: "drop",
          enabled: true,
          createdAt: "2026-12-20T06:01:00Z",
          updatedAt: "2026-12-20T06:01:00Z",
        },
        {
          name: "global-debounce",
          scopeKey: "*",
          direction: "inbound",
          kind: "debounce",
          config: { windowMs: 3000 },
          onError: "drop",
          enabled: true,
          createdAt: "2026-12-20T06:02:00Z",
          updatedAt: "2026-12-20T06:02:00Z",
        },
      ],
    });

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("被动接收脚本（进 AI 前）") === true);

    const text = document.body.textContent ?? "";
    // Both dual-direction subsections & plain-Chinese explanations render cleanly
    expect(text).toContain("被动接收脚本（进 AI 前）");
    expect(text).toContain("决定群消息是否唤醒 AI，可配防抖合批或自定义脚本（如 30% 概率触发）");
    expect(text).toContain("被动发送脚本（发出前）");
    expect(text).toContain(
      "在自动回复发出前拦截或改写内容（如内网 IP 打码、屏蔽内部草稿；脚本异常默认安全拦截不发）",
    );

    // Direction, binding/scope, kind, and fail-safe badges
    expect(text).toContain("被动接收");
    expect(text).toContain("被动发送");
    expect(text).toContain("sample-30pct");
    expect(text).toContain("mask-internal-ip");
    expect(text).toContain("global-debounce");
    expect(text).toContain("绑定专属：tg-release-s1");
    expect(text).toContain("空间/通配：*");
    expect(text).toContain("自定义脚本");
    expect(text).toContain("连发防抖");
    expect(text).toContain("3秒合批");
    expect(text).toContain("异常默认拦截");

    // Selected bound scope detail card displays attached inbound/outbound filter badges + active vs passive distinction
    expect(text).toContain("被动接收脚本：sample-30pct");
    expect(text).toContain("被动发送脚本：mask-internal-ip");
    expect(text).toContain("主动看/发（无需绑定，随时按需操作）");
    expect(text).toContain("被动收/发（通过绑定挂在对话两端，可挂脚本）");

    // Verify listWorldFilters query forwarding against stubbed GET /api/world/filters
    const outboundOnly = await listWorldFilters({
      direction: "outbound",
      bindingName: "tg-release-s1",
    });
    expect(outboundOnly.filters.map((f) => f.name)).toEqual(["mask-internal-ip"]);
  });

  it("Round 19: creates an outbound custom script filter via the UI form with direction=outbound and onError=drop", async () => {
    const server = stubWorldServer();

    const changeSelect = async (el: HTMLSelectElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      await run(() => {
        setter?.call(el, value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));
    await waitFor(() => document.body.textContent?.includes("被动发送脚本（发出前）") === true);

    // Open "新增过滤规则" form
    await click(button("+ 新增过滤规则"));
    await waitFor(() => document.querySelector('select[aria-label="过滤方向"]') !== null);

    const dirSelect = document.querySelector<HTMLSelectElement>('select[aria-label="过滤方向"]')!;
    const kindSelect = document.querySelector<HTMLSelectElement>('select[aria-label="规则类型"]')!;
    const bindingSelect = document.querySelector<HTMLSelectElement>('select[aria-label="挂载到绑定"]')!;
    const onErrorSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="异常兜底策略"]',
    )!;

    // Inbound initially offers debounce + command; switching to outbound enforces command-only
    expect([...kindSelect.options].map((o) => o.value)).toEqual(["command", "debounce"]);
    await changeSelect(dirSelect, "outbound");
    expect([...kindSelect.options].map((o) => o.value)).toEqual(["command"]);
    expect(kindSelect.value).toBe("command");
    expect(onErrorSelect.value).toBe("drop");

    // Attach to existing binding "tg-release-s1"
    await changeSelect(bindingSelect, "tg-release-s1");

    // Fill name, command, args, timeout
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="规则名称"]')!;
    const cmdInput = document.querySelector<HTMLInputElement>('input[aria-label="脚本命令"]')!;
    const argsInput = document.querySelector<HTMLInputElement>('input[aria-label="命令参数"]')!;
    const timeoutInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="超时时间（毫秒）"]',
    )!;

    await type(nameInput, "redact-drafts");
    await type(cmdInput, "node ./scripts/redact-outbound.mjs");
    await type(argsInput, "--strict --mask-ip");
    await type(timeoutInput, "4500");

    // Submit form -> POST /api/world/filters
    await click(button("保存过滤规则"));
    await waitFor(() => server.lastUpsertFilterRequest !== null);

    expect(server.lastUpsertFilterRequest).toEqual({
      name: "redact-drafts",
      scopeKey: "telegram/bot42/group/-10088/topic/7",
      direction: "outbound",
      bindingName: "tg-release-s1",
      kind: "command",
      config: {
        command: "node ./scripts/redact-outbound.mjs",
        args: ["--strict", "--mask-ip"],
        timeoutMs: 4500,
      },
      onError: "drop",
      enabled: true,
    });

    // Newly created outbound rule renders with direction, binding, kind, and fail-safe badges
    await waitFor(() => document.body.textContent?.includes("redact-drafts") === true);
    expect(document.body.textContent).toContain("被动发送");
    expect(document.body.textContent).toContain("绑定专属：tg-release-s1");
    expect(document.body.textContent).toContain("异常默认拦截");
    expect(document.body.textContent).toContain("被动发送脚本：redact-drafts");
  });
});
