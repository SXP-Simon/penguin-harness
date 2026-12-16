import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MessagingBindingRow } from "@prismshadow/penguin-library-messaging/repos/messaging-bindings";
import { createQQPolicy, createQQReplay } from "../src/runtime/messaging/qq-policy.js";
import {
  createQQSessionResolver,
  qqSessionDigest,
  qqPrivateRouteKey,
} from "../src/runtime/messaging/qq-sessions.js";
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

describe("private QQ route lifetime", () => {
  const dm = { ...chat, chatId: "c2c:alpha" };
  const fresh = { reset: "session" as const, active: () => true, sentAtMs: 20 };
  function setup() {
    const f = fixture();
    const handle = (on: boolean, eraseRetained = false) =>
      createQQSessionResolver(
        { ...f.deps, agentId: "private" },
        {
          parent: f.parent,
          boundAt: f.binding.createdAt,
          privatePreferences: on,
          eraseRetained,
          checkMemory: async () => {},
        },
      );
    const key = qqPrivateRouteKey(dm, f.binding.createdAt, "private");
    const read = () => f.deps.conversations.get("qq", dm.accountId, key);
    const seed = () =>
      f.deps.conversations.put("qq", dm.accountId, key, {
        ...read(),
        preferences: { name: "小林", avoid: ["香菜"], updatedAt: 10 },
      });
    return { ...f, handle, read, seed, resolve: handle(true) };
  }

  it("separates modes without touching the two group routes", async () => {
    const f = setup();
    const first = await f.resolve(dm);
    f.seed();
    expect(await f.handle(false)(dm)).not.toBe(first);
    expect(await f.handle(true)(dm)).toBe(first);
    for (const chatId of ["group:g1", "group:g2"]) {
      const group = { ...chat, chatId };
      expect(await f.resolve(group)).toBe(await f.handle(false)(group));
      await expect(f.resolve(group, fresh)).rejects.toThrow("disabled");
      expect(() => qqPrivateRouteKey(group, "a", "b")).toThrow("private");
    }
    await expect(f.handle(false)(dm, fresh)).rejects.toThrow("disabled");
    expect(f.read()?.preferences).toMatchObject({ name: "小林" });
  });

  it("moves only the two opted-in fields and rejects an earlier queued task", async () => {
    const f = setup();
    const first = await f.resolve(dm);
    f.seed();
    const next = await f.resolve(dm, fresh);
    expect(next).not.toBe(first);
    expect(f.read()?.preferences).toMatchObject({ name: "小林", avoid: ["香菜"] });
    await expect(f.resolve(dm, { childId: first })).rejects.toThrow("queued");
    f.rows.delete(next);
    const replacement = await f.resolve(dm);
    expect(replacement).not.toBe(next);
    expect(f.read()?.preferences).toMatchObject({ name: "小林" });
    const cleared = await f.resolve(dm, { ...fresh, reset: "name", sentAtMs: 21 });
    expect(cleared).not.toBe(replacement);
    expect(f.read()).toMatchObject({ sessionId: cleared });
    expect(f.read()?.preferences).toEqual({ avoid: ["香菜"], updatedAt: 21, clearedAt: 21 });
    expect(f.rows.has(first)).toBe(true);
  });

  it("limits paused rotation to private erasure and rejects a stale request", async () => {
    const f = setup();
    const first = await f.resolve(dm);
    f.seed();
    const paused = f.handle(false, true);
    const erase = { ...fresh, reset: "name" as const };
    await expect(paused(chat, erase)).rejects.toThrow("disabled");
    await expect(paused(dm, fresh)).rejects.toThrow("disabled");
    await expect(paused(dm, { ...erase, sentAtMs: 9 })).rejects.toThrow("Stale");
    expect(f.read()).toMatchObject({ sessionId: first, preferences: { name: "小林" } });
  });

  it("cannot restore an erased name if publishing the ordinary route fails", async () => {
    const f = setup();
    const original = await f.resolve(dm);
    f.seed();
    const paused = f.handle(false, true);
    const put = f.deps.conversations.put;
    const write = vi.spyOn(f.deps.conversations, "put").mockImplementation((...args) => {
      if (args[2].startsWith("session:v1:")) throw new Error("Disk full");
      put(...args);
    });
    await expect(paused(dm, { ...fresh, reset: "name" })).rejects.toThrow("Disk full");
    write.mockRestore();
    expect(f.read()?.sessionId).toBeUndefined();
    expect(f.read()?.preferences).toEqual({ avoid: ["香菜"], updatedAt: 20, clearedAt: 20 });
    expect(await f.resolve(dm)).not.toBe(original);
    expect(f.read()?.preferences).toEqual({ avoid: ["香菜"], updatedAt: 20, clearedAt: 20 });
  });

  it("keeps a newer connection's route if an old allocation finishes last", async () => {
    const f = setup();
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { resolve, promise };
    }
    const started = gate();
    const finish = gate();
    f.creating.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
    });
    const late = f.resolve(dm);
    await started.promise;
    const current = await f.handle(true)(dm);
    f.seed();
    finish.resolve();
    await expect(late).rejects.toThrow("changed during creation");
    expect(await f.resolve(dm)).toBe(current);
    expect(f.read()?.preferences).toMatchObject({ name: "小林" });
  });

  it("never publishes a cancelled, stale or unbound rotation", async () => {
    const f = setup();
    await f.resolve(dm);
    f.seed();
    const prev = f.read();
    await expect(f.resolve(dm, { ...fresh, sentAtMs: 9 })).rejects.toThrow("Stale");
    let live = true;
    f.creating.mockImplementationOnce(async () => {
      live = false;
    });
    await expect(f.resolve(dm, { ...fresh, reset: "all", active: () => live })).rejects.toThrow(
      "cancelled",
    );
    f.creating.mockImplementationOnce(async () => {
      f.enabled.clear();
    });
    await expect(f.resolve(dm, fresh)).rejects.toThrow("binding");
    expect(f.read()).toEqual(prev);
  });
});

describe("opt-in private QQ preferences", () => {
  const dm = "c2c:member";
  const active = () => true;
  async function pauseProfile() {
    const f = await isolated(() => ({ privatePreferences: true }));
    const original = await f.policy.resolve(dm);
    f.policy.privateContext!(dm, original, "以后叫我青芒", 1);
    f.policy.privateContext!(dm, original, "我不吃香菜", 2);
    f.policy.close!();
    const reopen = async (enabled: boolean) => {
      f.advance(10);
      await writeFile(
        join(f.root, "qqbot.json"),
        JSON.stringify([
          {
            sessionId: f.binding.sessionId,
            projectId: f.parent.projectId,
            agentId: "qq-only",
            privatePreferences: enabled,
            dailyTurns: 0,
            groupHours: [0, 24],
            quietMs: 0,
          },
        ]),
      );
      return createQQPolicy({ ...f.deps, root: f.root, memoryDisabled: f.memoryDisabled })(
        f.binding,
      )!;
    };
    return { ...f, original, reopen, paused: await reopen(false) };
  }
  it("only permits erasure while paused and detaches both traces without exposing retained fields", async () => {
    const f = await pauseProfile();
    const p = f.paused;
    expect(p.privateContext).toBeUndefined();
    expect(p.privateBatchContext).toBeUndefined();
    const ordinary = await p.resolve(dm);
    expect(ordinary).not.toBe(f.original);
    const before = structuredClone(f.saved);
    for (const text of ["我不吃蒜", "查看我的偏好", "/新会话"])
      expect(await p.privateCommand!(dm, text, 11, active)).toBeUndefined();
    expect(await p.privateCommand!("group:member", "忘记我的偏好", 11, active)).toBeUndefined();
    expect(f.saved).toEqual(before);
    const erased = await p.privateCommand!(dm, "忘记我的称呼", 12, active);
    expect(erased?.rotated).toBe(true);
    expect(erased?.notice).not.toMatch(/青芒|香菜/);
    expect(erased?.sessionId).not.toBe(ordinary);
    expect(p.privateOpen!(dm, 12)).toBe(false);
    expect(p.privateOpen!(dm, 13)).toBe(true);
    expect(f.routes().every((r) => !r.preferences)).toBe(true);
    p.close!();
    const resumed = await f.reopen(true);
    const id = await resumed.resolve(dm);
    expect([f.original, ordinary, erased?.sessionId]).not.toContain(id);
    expect(resumed.privateContext!(dm, id, "查看我的偏好")).toEqual({
      notice: "还没保存称呼，你不吃香菜。",
    });
  });
  it("can erase the remaining suspended field after reactivation at the daily cap", async () => {
    const f = await pauseProfile();
    const capped = { pending: false };
    const erase = f.paused.privateCommand!;
    expect(await erase("c2c:other", "忘记我的偏好", 11, active, { pending: true })).toBeUndefined();
    expect((await erase(dm, "忘记我的忌口", 12, active, capped))?.rotated).toBe(true);
    f.paused.close!();
    const resumed = await f.reopen(true);
    expect(await resumed.privateCommand!(dm, "忘记我的忌口", 21, active, capped)).toBeUndefined();
    const result = await resumed.privateCommand!(dm, "忘记我的称呼", 22, active, capped);
    expect(result?.rotated).toBe(true);
    expect(resumed.privateContext!(dm, result!.sessionId, "查看我的偏好")).toEqual({
      notice: "还没保存称呼，还没保存忌口。",
    });
  });
  it("keeps the retained route when a suspended erase is cancelled during admission", async () => {
    const f = await pauseProfile();
    let current = true;
    f.creating.mockImplementationOnce(async () => {
      current = false;
    });
    await expect(f.paused.privateCommand!(dm, "忘记我的偏好", 12, () => current)).rejects.toThrow(
      "cancelled",
    );
    f.paused.close!();
    const resumed = await f.reopen(true);
    expect(await resumed.resolve(dm)).toBe(f.original);
    expect(resumed.privateContext!(dm, f.original, "查看我的偏好")).toEqual({
      notice: "你让我叫你青芒，你不吃香菜。",
    });
  });
  it("stays absent by default and rejects invalid opt-ins", async () => {
    const { policy } = await isolated();
    expect(policy.privateContext).toBeUndefined();
    expect(policy.privateBatchContext).toBeUndefined();
    expect(policy.privateCommand).toBeUndefined();
    await expect(isolated(() => ({ privatePreferences: "yes" }))).rejects.toThrow("qqbot.json");
  });
  it("reads the relevant field of an ordinary batch without making any changes", async () => {
    const { policy, saved } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    const other = await policy.resolve("c2c:other");
    const group = await policy.resolve("group:member");
    const read = policy.privateBatchContext!;
    policy.privateContext!(dm, id, "以后叫我青芒", 1);
    policy.privateContext!(dm, id, "我不吃茴香", 2);
    const before = structuredClone(saved);
    const menu = ["选个晚餐", "两人份的"];
    expect(read(dm, id, menu)).toContain("茴香");
    expect(read(dm, id, menu)).not.toContain("青芒");
    expect(read(dm, id, ["最近怎样", "有趣吗"])).toBeUndefined();
    for (const s of ["以后叫我小明", "我不吃西芹", "忘记我的偏好", "/新会话"]) {
      expect(read(dm, id, [...menu, s])).toBeUndefined();
      expect(read(dm, id, [s, ...menu])).toBeUndefined();
    }
    expect(read("c2c:other", other, menu)).toBeUndefined();
    expect(() => read(dm, other, menu)).toThrow("route");
    expect(() => read("group:member", group, menu)).toThrow("private");
    expect(saved).toEqual(before);
    await policy.privateCommand!(dm, "忘记我的偏好", 3, active);
    expect(() => read(dm, id, menu)).toThrow("route");
    expect(read(dm, await policy.resolve(dm), menu)).toBeUndefined();
  });

  it("only lets the original current private route read or write", async () => {
    const { policy, binding, saved } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    const other = await policy.resolve("c2c:other");
    const group = await policy.resolve("group:member");
    const access = policy.privateContext!;
    expect(access(dm, id, "以后叫我小林", 1)).toEqual({
      notice: "好，以后私聊就叫你小林，换个会话也记得。",
    });
    expect(access(dm, id, "我不吃香菜", 2)).toEqual({
      notice: "这条忌口记下了，以后私聊推荐吃的会避开香菜。",
    });
    expect(access(dm, id, "我一直不吃蒜", 3)).toEqual({
      notice: "这条忌口记下了，以后私聊推荐吃的会避开蒜。",
    });
    expect(access(dm, id, "你应该怎么称呼我")).toContain("小林");
    expect(access(dm, id, "我有什么忌口")).toContain("蒜");
    expect(access(dm, id, "聊聊天")).toBeUndefined();
    expect(access("c2c:other", other, "我有什么忌口")).toBeUndefined();
    expect(() => access(dm, other, "以后叫我张三", 4)).toThrow("route");
    expect(() => access("group:member", group, "我有什么忌口")).toThrow("private");
    expect(await policy.privateCommand!("group:member", "/新会话", 4, active)).toBeUndefined();
    expect([...saved.keys()].join(" ")).not.toContain("member");
    binding.createdAt = "another";
    expect(() => access(dm, id, "你应该怎么称呼我")).toThrow("binding");
  });
  it("anchors a lookup to the active DM and keeps suggestions as model tasks", async () => {
    const { policy } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    const other = await policy.resolve("c2c:other");
    const access = policy.privateContext!;
    access(dm, id, "以后叫我暮云", 1);
    access(dm, id, "我不吃花生", 2);
    await policy.privateCommand!(dm, "/新会话", 3, active);
    const next = await policy.resolve(dm);
    expect(() => access(dm, id, "查看我的偏好")).toThrow("route");
    expect(() => access(dm, other, "查看我的偏好")).toThrow("route");
    expect(access(dm, next, "上次我让你叫我什么")).toEqual({ notice: "你让我叫你暮云。" });
    expect(access(dm, next, "我的晚餐吃什么")).toContain("花生");
    expect(access(dm, next, "我的晚餐吃什么")).not.toContain("暮云");
    expect(access("c2c:other", other, "查看我的偏好")).toEqual({
      notice: "还没保存称呼，还没保存忌口。",
    });
    await policy.privateCommand!(dm, "忘记我的称呼", 4, active);
    expect(access(dm, await policy.resolve(dm), "查看我的偏好")).toEqual({
      notice: "还没保存称呼，你不吃花生。",
    });
  });

  it("allows only an existing owner's local erasure after the daily limit", async () => {
    const { policy, rows } = await isolated(() => ({ privatePreferences: true, dailyTurns: 0 }));
    const capped = { pending: false };
    const clear = (s: string) => policy.privateCommand!(dm, s, 3, active, capped);
    expect(policy.reserve(true, dm)).toBe(false);
    expect(policy.isErase!("忘记我的忌口")).toBe(true);
    expect(policy.isErase!("/新会话")).toBe(false);
    const n = rows.size;
    expect(await clear("忘记我的偏好")).toBeUndefined();
    expect(rows.size).toBe(n);
    const id = await policy.resolve(dm);
    policy.privateContext!(dm, id, "我不吃香菜", 1);
    expect(await clear("/新会话")).toBeUndefined();
    expect(await clear("忘记我的称呼")).toBeUndefined();
    expect(rows.size).toBe(n + 1);
    expect((await clear("忘记我的忌口"))?.rotated).toBe(true);
    expect(await clear("忘记我的偏好")).toBeUndefined();
    expect(policy.reserve(true, dm)).toBe(false);
    expect(rows.size).toBe(n + 2);
  });

  it("never reports storage on missing time or an outdated edit", async () => {
    const { policy } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    const access = policy.privateContext!;
    expect(access(dm, id, "以后叫我小林")).toEqual({ notice: expect.stringContaining("未保存") });
    access(dm, id, "以后叫我小林", 5);
    expect(access(dm, id, "以后叫我老王", 4)).toEqual({
      notice: expect.stringContaining("未保存"),
    });
    expect(access(dm, id, "我叫什么")).toContain("小林");
    const failed = await policy.privateCommand!(dm, "忘记我的称呼", undefined, active);
    expect(failed).toMatchObject({ sessionId: id, rotated: false });
    expect(failed?.notice).toContain("未完成");
    expect(access(dm, id, "我叫什么")).toContain("小林");
  });
  it("retires earlier traces when forgetting one field, without copying old turns", async () => {
    const { policy } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    const access = policy.privateContext!;
    access(dm, id, "以后叫我小林", 1);
    access(dm, id, "我不吃香菜", 2);
    const cmd = await policy.privateCommand!(dm, "忘记我的称呼", 3, active);
    expect(cmd?.rotated).toBe(true);
    expect(cmd?.notice).not.toContain("小林");
    const next = await policy.resolve(dm);
    expect(next).not.toBe(id);
    expect(access(dm, next, "我叫什么")).toBeUndefined();
    expect(access(dm, next, "我有什么忌口")).toContain("香菜");
    expect(access(dm, next, "以后叫我旧名", 2)).toEqual({
      notice: expect.stringContaining("未保存"),
    });
    expect(() => access(dm, id, "我有什么忌口")).toThrow("route");
    expect((await policy.privateCommand!(dm, "忘记我的偏好", 4, active))?.rotated).toBe(true);
    expect(access(dm, await policy.resolve(dm), "我的偏好")).toBeUndefined();
  });
  it("keeps a reset boundary even after losing a child or restarting the connection", async () => {
    const f = await isolated(() => ({ privatePreferences: true }));
    await f.policy.resolve(dm);
    f.advance(5000);
    const result = await f.policy.privateCommand!(dm, "/新会话", 5000, active);
    expect(result?.rotated).toBe(true);
    for (const at of [undefined, NaN, 4000, 5000])
      expect(f.policy.privateOpen!(dm, at)).toBe(false);
    expect(f.policy.privateOpen!("c2c:b", 4000)).toBe(true);
    f.rows.delete(result!.sessionId);
    await f.policy.resolve(dm);
    f.policy.close!();
    f.advance(7000);
    const next = createQQPolicy({ ...f.deps, root: f.root, memoryDisabled: f.memoryDisabled })(
      f.binding,
    )!;
    expect(next.privateOpen!(dm, 5000)).toBe(false);
    expect(next.privateOpen!(dm, 5001)).toBe(true);
  });

  it("does not publish a new route after its connection closes", async () => {
    const f = await isolated(() => ({ privatePreferences: true }));
    f.creating.mockImplementationOnce(async () => {
      f.policy.close!();
    });
    await expect(f.policy.resolve(dm)).rejects.toThrow("closed");
    expect(f.routes()).toHaveLength(0);
  });

  it("requires shared memory to stay off for a private command", async () => {
    const { policy, memoryDisabled, routes } = await isolated(() => ({ privatePreferences: true }));
    const id = await policy.resolve(dm);
    memoryDisabled.mockResolvedValue(false);
    await expect(policy.privateCommand!(dm, "/新会话", 1, active)).rejects.toThrow("Memory");
    expect(routes().map((x) => x.sessionId)).toEqual([id]);
  });
});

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
