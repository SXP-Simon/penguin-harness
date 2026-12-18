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

function stubWorldServer() {
  let approvalResolved = false;
  let purged = false;

  stubFetch(({ path, method }) => {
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
            createdAt: "2026-12-18T10:05:00Z",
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
          createdAt: "2026-12-18T10:05:00Z",
        },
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

    // View 1: World resource tree + local history
    expect(document.body.textContent).toContain("核心研发群");
    expect(document.body.textContent).toContain("发布频道");
    expect(document.body.textContent).toContain("全量观察");
    expect(document.body.textContent).toContain("可主动发送");
    await waitFor(() => document.body.textContent?.includes("请问今晚发布窗口几点？") === true);

    // Purge local history
    await click(button("清空本地记录"));
    await waitFor(() => document.body.textContent?.includes("已授权本机记录，暂未收到新消息") === true);

    // View 2: Session & Agent bindings
    await click(button("会话与整号"));
    await waitFor(() => document.body.textContent?.includes("Agent 绑定整号（自动按群建会话）") === true);
    expect(document.body.textContent).toContain("只发最终回复");
    expect(document.body.textContent).toContain("渲染 Markdown");

    // View 3: 4-platform zero-CLI wizard
    await click(button("多平台向导"));
    await waitFor(() => document.body.textContent?.includes("权限与能力核对清单") === true);
    await click(button("Discord"));
    expect(document.body.textContent).toContain("Message Content Intent");

    // Visual Approval Modal
    await click(button("立即审核"));
    await waitFor(() => document.body.textContent?.includes("本机敏感操作确认") === true);
    expect(document.body.textContent).toContain("仅转发 3 行脱敏摘要");
    await click(button("批准执行"));
    await waitFor(() => document.body.textContent?.includes("当前没有待确认项") === true);
  });
});
