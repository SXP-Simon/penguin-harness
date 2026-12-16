import { describe, expect, it, vi } from "vitest";
import type { MessagingBindingRow } from "@prismshadow/penguin-library-messaging/repos/messaging-bindings";
import { createQQReplay } from "../src/runtime/messaging/qq-policy.js";
import { createQQSessionResolver } from "../src/runtime/messaging/qq-sessions.js";
import { sessionRow } from "./fixtures/session.js";

describe("QQ binding replay state", () => {
  function start() {
    let saved: Record<string, unknown> | null = null;
    const put = vi.fn(
      (_channel: string, _account: string, _key: string, state: Record<string, unknown>) => {
        saved = state;
      },
    );
    return {
      reopen: (account = "bot", sid = "session", boundAt = "t") =>
        createQQReplay({ get: () => saved, put }, account, sid, boundAt),
      put,
      damage() {
        saved = { boundAt: "t", digests: ["not-a-digest"] };
      },
    };
  }
  it("scopes digests by account, session, lifetime and chat, without storing raw references", () => {
    const { reopen, put } = start();
    const ref = "group:hidden-openid:m1";
    const initial = reopen();
    initial.record([ref, ref, ""]);
    initial.record([ref]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(put.mock.calls)).not.toContain("hidden-openid");
    expect(reopen().has(ref)).toBe(true);
    expect(reopen().has("c2c:hidden-openid:m1")).toBe(false);
    expect(reopen("bot", "other").has(ref)).toBe(false);
    expect(reopen("other").has(ref)).toBe(false);
    expect(reopen("bot", "session", "new").has(ref)).toBe(false);
  });
  it("bounds remembered ids and refuses damaged state for a matching binding", () => {
    const f = start();
    f.reopen().record(Array.from({ length: 513 }, (_, i) => "ref" + i));
    const again = f.reopen();
    expect(again.has("ref0")).toBe(false);
    expect(again.has("ref1")).toBe(true);
    expect(again.has("ref512")).toBe(true);
    f.damage();
    expect(() => f.reopen()).toThrow(/replay/);
  });
});

const chat = { sessionId: "binding", accountId: "app", chatId: "group:private-openid" };

function fixture() {
  const parent = sessionRow(chat.sessionId, { thinkingLevel: "medium" });
  const rows = new Map([[parent.sessionId, parent]]);
  const binding: MessagingBindingRow = {
    sessionId: parent.sessionId,
    channel: "qq",
    accountId: chat.accountId,
    enabled: true,
    config: {},
    finalReplyOnly: false,
    linePerMessage: false,
    renderMarkdown: true,
    lastChatId: null,
    lastChatIsDirect: true,
    lastInboundMessageId: null,
    createdAt: parent.createdAt,
    updatedAt: parent.createdAt,
  };
  const enabled = new Map([[parent.sessionId, binding]]);
  const saved = new Map<string, Record<string, unknown>>();
  let sequence = 0;
  let now = 0;
  const createSession = vi.fn(async ({ agentId }: { agentId: string }) => {
    const sessionId = `child-${++sequence}`;
    rows.set(
      sessionId,
      sessionRow(sessionId, {
        agentId,
        workspace: `/tmp/${sessionId}`,
        approvalMode: "deny-all",
      }),
    );
    return { sessionId };
  });
  function restart(agentId?: string) {
    return createQQSessionResolver({
      agentId,
      sessions: {
        findById: (id) => rows.get(id) ?? null,
        updateTitleIfNull: (id, title) => {
          rows.get(id)!.title ??= title;
        },
      },
      service: { createSession },
      conversations: {
        get: (channel, account, key) => saved.get(JSON.stringify([channel, account, key])) ?? null,
        put: (channel, account, key, state) => {
          saved.set(JSON.stringify([channel, account, key]), state);
        },
      },
      bindings: { findEnabled: (id) => enabled.get(id) ?? null },
      now: () => now,
    });
  }
  return {
    resolve: restart(),
    restart,
    parent,
    binding,
    rows,
    enabled,
    saved,
    createSession,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("QQ chat Sessions", () => {
  it("shares one creation per chat, separates direct and group identities, and survives restart", async () => {
    const f = fixture();
    const direct = { ...chat, chatId: "c2c:private-openid" };
    const [a, b, c] = await Promise.all([f.resolve(chat), f.resolve(chat), f.resolve(direct)]);
    expect(a).toBe(b);
    expect(new Set([a, c, chat.sessionId]).size).toBe(3);
    expect(f.rows.get(a)?.title).toMatch(/^QQ 群聊 · [0-9a-f]{10}$/);
    expect(f.rows.get(c)?.title).toMatch(/^QQ 私聊 · [0-9a-f]{10}$/);
    expect(JSON.stringify([...f.saved])).not.toContain("private-openid");
    expect(f.createSession).toHaveBeenCalledWith({
      projectId: f.parent.projectId,
      agentId: f.parent.agentId,
      provider: f.parent.provider,
      modelId: f.parent.modelId,
      thinkingLevel: "medium",
      approvalMode: "deny-all",
      sandbox: { mode: "read-only", network: "none" },
    });
    f.rows.get(a)!.title = "custom";
    expect(await f.restart()(chat)).toBe(a);
    expect(f.rows.get(a)?.title).toBe("custom");
    expect(f.createSession).toHaveBeenCalledTimes(2);
  });

  it("routes a dedicated Agent inside the parent's Project without inheriting earlier chats", async () => {
    const f = fixture();
    const ordinary = await f.resolve(chat);
    expect(await f.restart("  ")(chat)).toBe(ordinary);
    const dedicated = await f.restart("qq-only")(chat);
    expect(dedicated).not.toBe(ordinary);
    expect(f.rows.get(dedicated)).toMatchObject({
      agentId: "qq-only",
      projectId: f.parent.projectId,
    });
    expect(await f.restart("qq-only")(chat)).toBe(dedicated);
    expect(await f.restart("second-bot")(chat)).not.toBe(dedicated);
  });

  it("replaces deleted children and starts fresh after unbinding or moving the bot", async () => {
    const f = fixture();
    const first = await f.resolve(chat);
    f.rows.delete(first);
    const second = await f.resolve(chat);
    f.binding.createdAt = "2027-01-01T00:00:00.000Z";
    const rebound = await f.resolve(chat);
    const sessionId = "another-parent";
    f.enabled.delete(chat.sessionId);
    f.enabled.set(sessionId, { ...f.binding, sessionId });
    f.rows.set(sessionId, sessionRow(sessionId));
    const moved = await f.resolve({ ...chat, sessionId });
    expect(new Set([first, second, rebound, moved]).size).toBe(4);
    await expect(f.resolve(chat)).rejects.toThrow(/binding/);
  });

  it("refuses malformed chats, a different account and a deleted parent before creation", async () => {
    const f = fixture();
    await expect(f.resolve({ ...chat, chatId: "group:" })).rejects.toThrow(/identity/);
    await expect(f.resolve({ ...chat, accountId: "other" })).rejects.toThrow(/binding/);
    f.rows.delete(chat.sessionId);
    await expect(f.resolve(chat)).rejects.toThrow(/binding/);
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it("rejects a child that has gained another connection, automatic tools or a different owner", async () => {
    const f = fixture();
    const sessionId = await f.resolve(chat);
    f.enabled.set(sessionId, { ...f.binding, sessionId, channel: "telegram" });
    await expect(f.resolve(chat)).rejects.toThrow(/isolated/);
    f.enabled.delete(sessionId);
    const child = f.rows.get(sessionId)!;
    child.approvalMode = "read-only";
    await expect(f.resolve(chat)).rejects.toThrow(/approval/);
    child.approvalMode = "always-ask";
    expect(await f.resolve(chat)).toBe(sessionId);
    child.agentId = "foreign";
    await expect(f.resolve(chat)).rejects.toThrow(/isolated/);
    child.agentId = f.parent.agentId;
    child.projectId = "foreign";
    await expect(f.resolve(chat)).rejects.toThrow(/isolated/);
    expect(f.createSession).toHaveBeenCalledTimes(1);
  });

  it("drops failed creations and rechecks the binding after an asynchronous create", async () => {
    const f = fixture();
    f.createSession.mockRejectedValueOnce(new Error("offline"));
    await expect(f.resolve(chat)).rejects.toThrow("offline");
    const pending = f.resolve(chat);
    f.enabled.clear();
    await expect(pending).rejects.toThrow(/binding/);
    expect(f.saved.size).toBe(0);
    f.enabled.set(chat.sessionId, f.binding);
    expect(await f.resolve(chat)).toBe("child-2");
  });

  it("limits parallel openings per bot without interrupting existing chats", async () => {
    const f = fixture();
    const first = await f.resolve(chat);
    const open = (i: number) => f.resolve({ ...chat, chatId: `c2c:${i}` });
    await Promise.all(Array.from({ length: 11 }, (_, i) => open(i)));
    await expect(open(11)).rejects.toThrow(/Too many/);
    expect(await f.resolve(chat)).toBe(first);
    f.advance(60_000);
    expect(await open(11)).not.toBe(first);
  });
});
