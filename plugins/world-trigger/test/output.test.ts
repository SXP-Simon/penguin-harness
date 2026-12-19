import { test, expect } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Manager } from "../src/manager.js";
import { Output } from "../src/output.js";
import { scopeIdentity } from "../src/delivery.js";

function fixture() {
  const hooks = new Hooks(":memory:", "p");
  const channel = {
    platform: "lark",
    bot: "fs1",
    kind: "group" as const,
    peer: "team",
    topic: null,
    segments: ["thread", "42"],
  };
  const key = scopeIdentity(channel).key;
  const row = {
    on: "fs1/team/thread/42",
    key,
    channel,
    events: ["mention"],
    actions: ["send"],
    output: { scope: { maxMessages: 3, maxChars: 100, markdown: true } },
  };
  const h = hooks.set({
    name: "daily",
    scope: row.on,
    key,
    session: "s2",
    kind: "group",
    on: "none",
    back: "scope",
    emit: "each",
    split: "line",
    markdown: true,
    observe: false,
  });
  const sent: any[] = [];
  const mgr = new Manager(
    hooks,
    { port: 1, projectId: "p", agentId: "a", workspace: "." },
    async () => {
      throw Error("no task");
    },
    async (op, args: any) => {
      if (op === "ls") {
        expect(args.scopeId).toBe(key);
        return row;
      }
      if (op === "send") {
        sent.push(args);
        return { sent: args.idempotencyKey, scopeId: args.scopeId };
      }
      throw Error("wrong_operation");
    },
  );
  const out = new Output(mgr, () => {});
  const msg = { taskId: "task", index: 1, text: "one\n\ntwo", final: false };
  return { out, h, row, sent, hooks, mgr, msg };
}
test("output never needs an incoming receipt, uses stable address and idempotency per public line", async () => {
  const { out, h, row, sent, hooks, msg } = fixture();
  row.on = "fs1/renamed/thread/42";
  expect(await out.route(h, msg, () => true)).toBe(2);
  expect(await out.route(h, msg, () => true)).toBe(0);
  expect(await out.route(h, { ...msg, final: true }, () => true)).toBe(0);
  expect(await out.route(h, { ...msg, index: 2, text: "end" }, () => true)).toBe(1);
  expect(sent.map((x) => x.text)).toEqual(["one", "two", "end"]);
  expect(
    sent.every((x) => x.on === row.on && x.scopeId === h.key && x.markdown && !x.eventId),
  ).toBe(true);
  expect(new Set(sent.map((x) => x.idempotencyKey)).size).toBe(3);
  await expect(out.route(h, { ...msg, index: 3, text: "excess" }, () => true)).rejects.toThrow(
    "output_limit",
  );
  hooks.close();
});
test("permissions, current binding and target identity are all checked again between lines", async () => {
  for (const change of ["revoke", "remove", "replace", "unknown", "detach"]) {
    const { out, h, row, sent, hooks, msg, mgr } = fixture();
    const orig = mgr.call;
    let live = true;
    Object.assign(mgr, {
      call: async (op: string, p: object) => {
        const receipt = await orig(op, p);
        if (op === "send") {
          if (change === "revoke") row.actions = [];
          if (change === "remove") hooks.remove(h.name, h.version);
          if (change === "replace") row.channel.segments = ["thread", "43"];
          if (change === "unknown") return { sent: "wrong" };
          if (change === "detach") live = false;
        }
        return receipt;
      },
    });
    const op = out.route(h, msg, () => live);
    if (change === "remove" || change === "detach") expect(await op).toBe(1);
    else await expect(op).rejects.toThrow();
    expect(sent).toHaveLength(1);
    hooks.close();
  }
});
