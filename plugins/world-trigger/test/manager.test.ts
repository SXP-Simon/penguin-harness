import { expect, test, vi } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Manager, incoming } from "../src/manager.js";
import { scopeIdentity, digest } from "../src/delivery.js";

const target = { agentId: "a", projectId: "p", workspace: ".", port: 7364 };
const channel = {
  platform: "lark",
  bot: "fs1",
  kind: "group" as const,
  peer: "team",
  topic: null,
  segments: ["thread", "42"],
};
const { key } = scopeIdentity(channel);
const spec = { name: "chat", scope: "fs1/team/thread/42", session: "s1", back: "origin" } as const;
const receipt = { subscription: "ask", consumer: "agent" };
const row = {
  channel,
  key,
  on: spec.scope,
  reply: receipt,
  events: ["mention", "message"] as ("message" | "mention")[],
};
const eventId = digest(["message.created", key, "m"]);
const packet = {
  cursor: { epoch: "one", seq: 1 },
  ...receipt,
  deliveryId: digest(["agent", "ask", eventId]),
  event: {
    channel,
    key,
    type: "message.created",
    version: 2,
    messageId: "m",
    eventId,
    sender: "sender",
    text: "/new",
    self: false,
    mentioned: true,
    original: true,
    canRotate: true,
  },
};
const fixture = () => {
  const hooks = new Hooks(":memory:", "p");
  const session = vi.fn(async ({ sessionId, rotate }: { sessionId: string; rotate: boolean }) => ({
    sessionId: rotate ? "s3" : sessionId,
  }));
  const manager = new Manager(hooks, target, session, async (action, params) =>
    action === "ls" ? row : { ...params, key, cursor: { epoch: "one", seq: 0 } },
  );
  return { hooks, session, manager };
};
test("a stale picker cannot bind a new occupant of the same address or even inspect a session", async () => {
  const { hooks, manager, session } = fixture();
  try {
    await expect(manager.set(spec, digest(["old"]))).rejects.toThrow("scope_mismatch");
    expect(session).not.toHaveBeenCalled();
    expect(hooks.list()).toHaveLength(0);
    const h = await manager.set(spec, key);
    await expect(
      manager.set({ ...spec, version: 1, session: "s2" }, digest(["old"])),
    ).rejects.toThrow("scope_mismatch");
    expect(hooks.get(spec.name)).toEqual(h);
  } finally {
    hooks.close();
  }
});
test("rename follows the stable key, never a new occupant of the old path", async () => {
  const hooks = new Hooks(":memory:", "p");
  let current = { ...row, on: String(row.on) };
  const manager = new Manager(
    hooks,
    target,
    async (x) => ({ sessionId: x.sessionId }),
    async (op, p) => {
      if (op !== "ls") return { ...p, key, cursor: { epoch: "one", seq: 0 } };
      if ("scopeId" in p) expect(p.scopeId).toBe(key);
      return current;
    },
  );
  const before = await manager.set(spec);
  current = { ...row, on: "fs1/renamed/thread/42" };
  expect((await manager.binding(before)).key).toBe(before.key);
  expect(hooks.get(before.name)).toEqual({ ...before, scope: current.on });
  expect(hooks.list({ scope: spec.scope })).toHaveLength(0);
  current = { ...row, channel: { ...channel, peer: "other" } };
  await expect(manager.binding(before)).rejects.toThrow("changed_scope");
  expect(hooks.get(before.name)?.scope).toBe("fs1/renamed/thread/42");
  hooks.close();
});

test("session-only set resolves a renamed source by key, preserves format and starts at a fresh cursor", async () => {
  const hooks = new Hooks(":memory:", "p");
  let moved = false,
    changed = false;
  let seq = 1;
  const manager = new Manager(
    hooks,
    target,
    async (x) => ({ sessionId: x.sessionId }),
    async (op, p) => {
      if (op !== "ls") return { ...p, key, cursor: { epoch: "one", seq } };
      if (moved) expect(p).toEqual({ scopeId: key });
      return {
        ...row,
        on: moved ? "fs1/newname/thread/42" : row.on,
        channel: changed ? { ...channel, peer: "other" } : channel,
        output: { origin: { on: ["mention"], maxMessages: 4, maxChars: 1500, markdown: true } },
      };
    },
  );
  try {
    const h = await manager.set({ ...spec, emit: "each", markdown: true, split: "line" });
    moved = true;
    seq = 8;
    const next = await manager.rebind("chat", "s4", 1);
    expect(next).toEqual({
      ...h,
      version: 2,
      session: "s4",
      scope: "fs1/newname/thread/42",
      after: { epoch: "one", seq: 8 },
    });
    changed = true;
    await expect(manager.rebind("chat", "s5", 2)).rejects.toThrow("changed_scope");
    expect(hooks.get("chat")).toEqual(next);
  } finally {
    hooks.close();
  }
});

test("two session-only saves cannot both win or assign a new conversation implicitly", async () => {
  const { hooks, manager: m, session } = fixture();
  try {
    await m.set(spec);
    await expect(m.rebind("chat", "s1", 1)).rejects.toThrow("unchanged_session");
    await expect(m.rebind("notfound", "s1", 1)).rejects.toThrow("stale_hook");
    const writes = await Promise.allSettled([m.rebind("chat", "s4", 1), m.rebind("chat", "s5", 1)]);
    expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(writes.find((r) => r.status === "rejected")?.reason.message).toBe("stale_hook");
    expect(hooks.get("chat")).toMatchObject({
      ...spec,
      version: 2,
      session: expect.stringMatching(/^s[45]$/),
    });
    expect(session.mock.calls.every(([x]) => !x.rotate)).toBe(true);
  } finally {
    hooks.close();
  }
});

test("resolves the unique Task route, never an observer; a replay reuses the stored rotation", async () => {
  const { hooks, session, manager: m } = fixture();
  const chat = await m.set(spec);
  const notes = await m.set({
    ...spec,
    name: "notes",
    session: "s2",
    observe: true,
    on: "message",
    back: "none",
  });
  const feed = m.feed(row, "mention", "origin");
  const input = incoming(packet, feed);
  expect(m.candidate(input)).toEqual(chat);
  const rotate = () => m.rotateCurrent(input, m.candidate(input), async () => true);
  expect(await rotate()).toMatchObject({ version: 2, session: "s3" });
  expect(await rotate()).toMatchObject({ version: 2, session: "s3" });
  expect(session.mock.calls.filter(([x]) => x.rotate)).toHaveLength(1);
  expect(hooks.get("notes")).toEqual(notes);
  hooks.close();
});
test("rejects wrong sources, untrusted inputs, stale receipts and multiple task targets", async () => {
  const { hooks, manager: m } = fixture();
  const chat = await m.set(spec);
  const feed = m.feed(row, "mention", "origin");
  expect(() => incoming(packet, { ...feed, key: "b".repeat(64) })).toThrow("wrong_source");
  const e = incoming(packet, feed);
  for (const extra of [
    { original: false },
    { canRotate: false },
    { self: true },
    { mentioned: false },
    { media: ["voice"] },
  ]) {
    expect(() => m.candidate({ ...e, ...extra })).toThrow("control_denied");
  }
  let calls = 0;
  await expect(m.rotateCurrent(e, chat, async () => ++calls === 1)).rejects.toThrow(
    "expired_event",
  );
  expect(hooks.get("chat")).toEqual(chat);
  await m.set({ ...spec, name: "more", back: "none", session: "s2" });
  expect(() => m.candidate(e)).toThrow("ambiguous_current");
  expect(() => m.feed({ ...row, events: ["mention"] }, "message", "none")).toThrow("outside_scope");
  await expect(m.set({ ...spec, observe: true })).rejects.toThrow("invalid_mode");
  hooks.close();
});
