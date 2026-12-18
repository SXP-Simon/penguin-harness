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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement as h, Fragment } from "react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { MessagingPanel } from "@prismshadow/penguin-library-messaging/web/messaging-panel";
import { ProjectProvider } from "../src/state/project";
import { json, stubFetch } from "./helpers/fetch";
import { button, click, mount, unmountAll, waitFor } from "./helpers/dom";
import { stubLocalStorage } from "./helpers/storage";

const inProject = (...children: ReactNode[]) =>
  h(ProjectProvider, null, h(Fragment, null, ...children));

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

function stubWorldServer(opts: { conflictOnResolve?: boolean; approvalNewSessionId?: string } = {}) {
  let approvalResolved = false;
  let purged = false;
  let conflictMode = opts.conflictOnResolve === true;
  let testCalls = 0;

  stubFetch(({ path, method, body }) => {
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
      const req = (body ?? {}) as { platform?: string; botId?: string };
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
        },
        bots: [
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
          },
        ],
        scopes: [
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
        bindings: [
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
        approvals: [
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
    if (path.includes("/api/world/scopes/") && path.endsWith("/messages")) {
      if (method === "DELETE") {
        purged = true;
        return json({ ok: true, scopeKey: "telegram/bot42/group/-10088/topic/7", deleted: 1 });
      }
      return json({
        source: "local_db",
        coverage: "partial",
        complete: false,
        scopeKey: "telegram/bot42/group/-10088/topic/7",
        retained: true,
        count: purged ? 0 : 1,
        messages: purged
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
                createdAtMs: Date.parse("2026-12-18T10:01:00Z"),
              },
            ],
      });
    }
    if (path === "/api/world/approvals/apr_001/resolve" && method === "POST") {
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
              },
            }
          : {}),
        duplicate: false,
      });
    }
    return json({ bindings: [] });
  });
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
    await waitFor(() => document.body.textContent?.includes("什么时候唤醒 AI") === true);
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
});
