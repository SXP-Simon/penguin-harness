import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MessagingBindingRow } from "@prismshadow/penguin-library-messaging/repos/messaging-bindings";
import { createQQPolicy, createQQReplay } from "../src/runtime/messaging/qq-policy.js";
import { createQQSessionResolver, qqSessionDigest } from "../src/runtime/messaging/qq-sessions.js";
import { sessionRow } from "./fixtures/session.js";
import { makeTempRoot } from "./helpers.js";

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
  const creating = vi.fn(async (_sessionId: string) => {});
  const createSession = vi.fn(async ({ agentId }: { agentId: string }) => {
    const sessionId = `child-${++sequence}`;
    const row = sessionRow(sessionId, {
      agentId,
      workspace: `/tmp/${sessionId}`,
      approvalMode: "deny-all",
      sandbox: { mode: "read-only", network: "none" },
    });
    rows.set(sessionId, row);
    const created = { ...row };
    await creating(sessionId);
    return created;
  });
  const deps: Parameters<typeof createQQSessionResolver>[0] = {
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
  };
  function restart(agentId?: string) {
    return createQQSessionResolver({ ...deps, agentId });
  }
  return {
    deps,
    creating,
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

async function isolated(settings?: (label: string) => Record<string, unknown>) {
  const f = fixture();
  const root = await makeTempRoot();
  await writeFile(
    join(root, "qqbot.json"),
    JSON.stringify([
      {
        sessionId: chat.sessionId,
        projectId: f.parent.projectId,
        agentId: "qq-only",
        dailyTurns: 20,
        groupHours: [0, 24],
        quietMs: 0,
        ...settings?.(qqSessionDigest(chat, f.binding.createdAt, "qq-only").slice(-10)),
      },
    ]),
  );
  const memoryDisabled = vi.fn(async () => true);
  const policy = createQQPolicy({ ...f.deps, root, memoryDisabled })(f.binding)!;
  return {
    ...f,
    memoryDisabled,
    policy,
    root,
    admit: () => policy.resolve(chat.chatId),
    routes: () => [...f.saved.values()].filter((state) => state.sessionId),
  };
}

describe("QQ group hours", () => {
  const hour = 3600000;
  it("keeps hard rest local to the selected group, even for explicit mentions and stops", async () => {
    const f = await isolated((label) => ({
      groupHours: [0, 0],
      allowMentionsOutsideHours: true,
      groupRules: {
        [label]: {
          restHours: [
            [8, 9],
            [13, 15],
          ],
        },
      },
    }));
    expect(f.policy.groupOpen(true, chat.chatId)).toBe(false);
    expect(f.policy.groupOpen(true, chat.chatId, undefined, true)).toBe(false);
    expect(f.policy.groupOpen(true, "group:other")).toBe(true);
    expect(f.policy.groupOpen(false, "group:other")).toBe(false);
    f.advance(hour);
    expect(f.policy.groupOpen(true, chat.chatId)).toBe(true);
    expect(f.policy.groupOpen(true, chat.chatId, hour - 1)).toBe(false);
    f.advance(4 * hour);
    expect(f.policy.groupOpen(true, chat.chatId)).toBe(false);
  });
  it("allows a group to opt out of the mention exception but never out of global rest", async () => {
    const f = await isolated((label) => ({
      allowMentionsOutsideHours: true,
      restHours: [22, 9],
      groupRules: { [label]: { allowMentionsOutsideHours: false, groupHours: [10, 20] } },
    }));
    expect(f.policy.groupOpen(true, "group:other")).toBe(false);
    f.advance(hour);
    expect(f.policy.groupOpen(true, "group:other")).toBe(true);
    expect(f.policy.groupOpen(true, chat.chatId)).toBe(false);
    expect(f.policy.groupOpen(true, chat.chatId, undefined, true)).toBe(true);
    f.advance(hour);
    expect(f.policy.groupOpen(true, chat.chatId)).toBe(true);
  });
  it.each([
    { restHours: [] },
    { restHours: [0, 25] },
    { groupRules: null },
    { groupRules: [] },
    { groupRules: { bad: {} } },
    { groupRules: { abc1234567: { restHour: [9, 12] } } },
    { groupRules: { abc1234567: { allowMentionsOutsideHours: "yes" } } },
  ])("rejects an invalid rule %j", async (settings) => {
    await expect(isolated(() => settings)).rejects.toThrow(/qqbot.json/);
  });
});

describe("QQ group budgets", () => {
  it("persists a capped group across reconnect without stealing other chats' allowance", async () => {
    const f = await isolated((label) => ({
      dailyTurns: 3,
      groupRules: { [label]: { dailyTurns: 1 } },
    }));
    expect(f.policy.reserve(false, chat.chatId)).toBe(true);
    const again = createQQPolicy({ ...f.deps, memoryDisabled: f.memoryDisabled, root: f.root })(
      f.binding,
    )!;
    expect(again.reserve(false, chat.chatId)).toBe(false);
    expect(again.reserve(false, "group:another")).toBe(true);
    expect(again.reserve(true, "c2c:someone")).toBe(true);
    expect(again.reserve(false, "group:another")).toBe(false);
    const usage = f.deps.conversations.get("qq", "app", "usage:v1:binding")!;
    expect(usage).toMatchObject({ dm: 1, group: 2 });
    expect(JSON.stringify(usage)).not.toContain("private-openid");
    f.advance(16 * 3600000);
    expect(again.reserve(false, chat.chatId)).toBe(true);
  });
  it("allows an explicit zero cap and rejects invalid settings", async () => {
    const f = await isolated((label) => ({ groupRules: { [label]: { dailyTurns: 0 } } }));
    expect(f.policy.reserve(false, chat.chatId)).toBe(false);
    expect(f.policy.reserve(true, "c2c:test")).toBe(true);
    await expect(
      isolated((label) => ({ groupRules: { [label]: { dailyTurns: -1 } } })),
    ).rejects.toThrow(/qqbot.json/);
  });
  it("does not reset a damaged counter in the middle of the day", async () => {
    const f = await isolated((label) => ({ groupRules: { [label]: { dailyTurns: 1 } } }));
    f.deps.conversations.put("qq", "app", "usage:v1:binding", {
      date: "1970-01-01",
      group: 1,
      dm: 0,
      groupCounts: { bad: -1 },
    });
    expect(f.policy.reserve(false, chat.chatId)).toBe(false);
  });
});

describe("QQ isolation during admission", () => {
  it("rejects a replacement binding even for the same account during a memory check", async () => {
    const f = await isolated();
    const pending = f.admit();
    f.binding.createdAt = "rebound";
    await expect(pending).rejects.toThrow(/binding/);
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it("checks memory before creation, after creation and once per existing chat", async () => {
    const f = await isolated();
    f.memoryDisabled.mockResolvedValueOnce(false);
    await expect(f.admit()).rejects.toThrow(/Memory/);
    expect(f.createSession).not.toHaveBeenCalled();
    f.creating.mockImplementationOnce(async () => {
      f.memoryDisabled.mockResolvedValueOnce(false);
    });
    await expect(f.admit()).rejects.toThrow(/Memory/);
    expect(f.routes()).toEqual([]);
    const [a, b] = await Promise.all([f.admit(), f.admit()]);
    expect(a).toBe("child-2");
    expect(b).toBe(a);
    f.memoryDisabled.mockClear();
    expect(await f.admit()).toBe(a);
    expect(f.memoryDisabled).toHaveBeenCalledTimes(1);
  });

  it.each(["agentId", "projectId", "workspace", "createdAt"] as const)(
    "refuses a change to the parent's %s during creation before publishing the route",
    async (field) => {
      const f = await isolated();
      f.creating.mockImplementationOnce(async () => {
        f.parent[field] = "qq-only";
      });
      await expect(f.admit()).rejects.toThrow(/parent/);
      expect(f.routes()).toEqual([]);
    },
  );

  it.each(["create", "reuse"] as const)(
    "rechecks the child after the last memory check on %s",
    async (phase) => {
      const f = await isolated();
      if (phase === "reuse") await f.admit();
      else f.memoryDisabled.mockResolvedValueOnce(true);
      f.memoryDisabled.mockImplementationOnce(async () => {
        f.rows.get("child-1")!.workspace = "/tmp/another";
        return true;
      });
      await expect(f.admit()).rejects.toThrow(/changed/);
      expect(f.routes()).toHaveLength(phase === "reuse" ? 1 : 0);
      expect(f.createSession).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects tool and sandbox escalation during or after creation", async () => {
    const f = await isolated();
    f.creating.mockImplementationOnce(async (id) => {
      f.rows.get(id)!.approvalMode = "allow-all";
    });
    await expect(f.admit()).rejects.toThrow(/changed/);
    expect(f.routes()).toEqual([]);
    const id = await f.admit();
    f.rows.get(id)!.sandbox = { mode: "workspace-write", network: "none" };
    await expect(f.admit()).rejects.toThrow(/sandbox/);
  });

  it("does not move an in-flight prompt to a replacement Session", async () => {
    const f = await isolated();
    const id = await f.admit();
    const pending = f.admit();
    f.rows.set(id, { ...f.rows.get(id)!, createdAt: "replacement" });
    await expect(pending).rejects.toThrow(/changed/);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(await f.admit()).toBe("child-2");
  });
});

describe("QQ isolation at task start", () => {
  it("only accepts the admitted chat and child, without reserving or writing a route", async () => {
    const f = await isolated();
    const id = await f.admit();
    const other = await f.policy.resolve("group:other");
    const put = vi.spyOn(f.deps.conversations, "put");
    await expect(f.policy.checkStart!(chat.chatId, id)).resolves.toBeUndefined();
    await expect(f.policy.checkStart!(chat.chatId, other)).rejects.toThrow(/queued Session/);
    await expect(f.policy.checkStart!("c2c:missing", id)).rejects.toThrow(/unavailable|no longer/);
    expect(f.createSession).toHaveBeenCalledTimes(2);
    expect(put).not.toHaveBeenCalled();
  });

  it("rejects shared memory enabled while a task was queued", async () => {
    const f = await isolated();
    const id = await f.admit();
    f.memoryDisabled.mockResolvedValue(false);
    await expect(f.policy.checkStart!(chat.chatId, id)).rejects.toThrow(/Memory/);
  });

  it("never recreates a deleted child for a queued task", async () => {
    const f = await isolated();
    const id = await f.admit();
    f.rows.delete(id);
    await expect(f.policy.checkStart!(chat.chatId, id)).rejects.toThrow(/no longer/);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.routes()).toMatchObject([{ sessionId: id }]);
  });

  it.each(["binding", "parent", "child", "approval", "route"])(
    "rejects a change to the %s during the final memory check",
    async (change) => {
      const f = await isolated();
      const id = await f.admit();
      const pending = f.policy.checkStart!(chat.chatId, id);
      if (change === "binding") f.binding.createdAt = "new";
      if (change === "parent") f.parent.agentId = "qq-only";
      if (change === "child") f.rows.delete(id);
      if (change === "approval") f.rows.get(id)!.approvalMode = "allow-all";
      if (change === "route") f.routes()[0]!.sessionId = "another";
      await expect(pending).rejects.toThrow(/changed/);
      expect(f.createSession).toHaveBeenCalledTimes(1);
    },
  );
});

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
