// @vitest-environment jsdom
/**
 * Product UI tests for the World Workspace Panel inside MessagingPanel:
 * - Default tab stays "通道配置" (non-breaking).
 * - Switching to "World 空间与挂载" loads /api/world/overview, renders the 3-level World tree
 *   with capability badges, opens local history & purge, switches to Session/Agent bindings view,
 *   opens the 4-platform zero-CLI setup wizard (QQ/Feishu/Telegram/Discord), and resolves a
 *   pending local approval inside the visual approval modal.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createElement as h, Fragment } from "react";
import type { ReactNode } from "react";
import { MessagingPanel } from "@prismshadow/penguin-library-messaging/web/messaging-panel";
import { ProjectProvider } from "../src/state/project";
import { json, stubFetch } from "./helpers/fetch";
import { button, click, mount, unmountAll, waitFor } from "./helpers/dom";

const inProject = (...children: ReactNode[]) =>
  h(ProjectProvider, null, h(Fragment, null, ...children));

function stubWorldServer(opts: { conflictOnResolve?: boolean } = {}) {
  let approvalResolved = false;
  let purged = false;
  let conflictMode = opts.conflictOnResolve === true;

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
      return json({ sessions: [] });
    }
    if (path === "/api/world/overview") {
      return json({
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
            scopeCount: 1,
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
              warnings: ["Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。"],
            },
            boundSessionIds: ["s1"],
            bindingNames: ["tg-release-s1"],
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
              warnings: ["Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。"],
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
        duplicate: false,
      });
    }
    return json({ bindings: [] });
  });
}

describe("World Workspace Panel inside MessagingPanel", () => {
  afterEach(async () => {
    await unmountAll();
  });

  it("renders the three World views, local history purge, and visual approval resolution", async () => {
    stubWorldServer();
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));

    // Switch to World tab
    await click(button("World 空间与挂载"));
    await waitFor(() => document.body.textContent?.includes("研发通知机器人") === true);

    // View 1: World resource tree + local history + compatibility & delivery badges
    expect(document.body.textContent).toContain("核心研发群");
    expect(document.body.textContent).toContain("发布频道");
    expect(document.body.textContent).toContain("全量观察");
    expect(document.body.textContent).toContain("可主动发送");
    expect(document.body.textContent).toContain("降级兼容");
    expect(document.body.textContent).toContain("后台运行·延迟投递");
    expect(document.body.textContent).toContain("回复已过期");
    await waitFor(() => document.body.textContent?.includes("请问今晚发布窗口几点？") === true);

    // Purge local history
    await click(button("清空本地记录"));
    await waitFor(() => document.body.textContent?.includes("已授权本机记录，暂未收到新消息") === true);

    // View 2: Session & Agent bindings + compatibility warning + delivery status badge
    await click(button("会话与账号"));
    await waitFor(() => document.body.textContent?.includes("Agent 绑定整号（自动按群建会话）") === true);
    expect(document.body.textContent).toContain("只发最终回复");
    expect(document.body.textContent).toContain("渲染 Markdown");
    expect(document.body.textContent).toContain("降级兼容");
    expect(document.body.textContent).toContain("后台运行·延迟投递");

    // View 3: Side-effect-free Routing & Capability Explain tab
    await click(button("路由预演"));
    await waitFor(() => document.body.textContent?.includes("运行无副作用预演") === true);
    await click(button("带提及消息链"));
    await click(button("运行无副作用预演"));
    await waitFor(() => document.body.textContent?.includes("无副作用 · 未写入未外发") === true);
    expect(document.body.textContent).toContain("命中");
    expect(document.body.textContent).toContain("当前事件动态可用动作清单");

    await click(button("看板事件"));
    await click(button("运行无副作用预演"));
    await waitFor(() => document.body.textContent?.includes("不兼容") === true);
    expect(document.body.textContent).toContain("只读适配器");

    // View 4: 4-platform zero-CLI wizard
    await click(button("多平台向导"));
    await waitFor(() => document.body.textContent?.includes("权限与能力核对清单") === true);
    await click(button("Discord"));
    expect(document.body.textContent).toContain("Message Content Intent");

    // Visual Approval Modal with revision badge (版本 v1)
    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("本机敏感操作确认") === true);
    expect(document.body.textContent).toContain("版本 v1");
    expect(document.body.textContent).toContain("仅转发 3 行脱敏摘要");
    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("当前没有待确认项") === true);
  });

  it("displays a friendly Chinese stale_view conflict banner with one-click refresh when two approval views race", async () => {
    stubWorldServer({ conflictOnResolve: true });
    await mount(inProject(h(MessagingPanel, { sessionId: "s1", active: false })));

    await click(button("World 空间与挂载"));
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
