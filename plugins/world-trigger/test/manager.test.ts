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
