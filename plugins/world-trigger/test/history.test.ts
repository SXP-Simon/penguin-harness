import { test, expect, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hooks, type Hook } from "../src/hooks.js";
import { digest } from "../src/delivery.js";
import type { Input } from "../src/manager.js";

const lease = digest(["lease"]),
  sender = digest(["sender"]);
const yes = () => true;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "history-guard-"));
  const file = join(dir, "store.db");
  const open = () => new Hooks(file, "project");
  const h = open();
  onTestFinished(() => {
    h.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const make = (name: string, dm = false) =>
    h.set({
      name,
      key: digest([name]),
      kind: dm ? "private" : "group",
      scope: "qq/" + name,
      session: "clean" + name,
      on: dm ? "message" : "mention",
      observe: false,
      back: "origin",
    });
  const a = make("a"),
    b = make("b"),
    d = make("d", true);
  let seq = 0;
  const grant = () => {
    const p = h.identity.begin(lease, {
      ...d,
      role: "steward",
      targets: [h.get("a")!, h.get("b")!],
    });
    const e: Input = {
      kind: "private",
      key: d.key,
      platform: "qq",
      sender,
      original: true,
      self: false,
      media: [],
      eventId: digest([++seq]),
      text: "",
      cursor: { epoch: "epoch", seq },
      mentioned: false,
      canRotate: false,
      replyAvailable: true,
      consumer: "consumer",
      subscription: "sub",
      deliveryId: digest(["delivery", seq]),
      control: { op: "pair", proof: digest(["world.control.v1", "pair", p.code]) },
    };
    expect(h.identity.accept(lease, e)).toBe(true);
    return h.identity.confirm(lease, p.id, sender);
  };
  const g = grant();
  function move(before: Hook[], ids: string[], mode: "share" | "split") {
    const event = digest(["move", ++seq]);
    h.beginGroupChange(event, yes);
    return h.switchGroup(
      before,
      ids,
      ids.map(() => ({ epoch: "epoch", seq })),
      { event, mode, generation: digest([g.id]) },
      yes,
    );
  }
  const shared = move([a, b], ["common", "common"], "share");
  return { h, open, a: shared[0]!, b: shared[1]!, d, g, grant, move };
}
test("revocation fences pending work across handles, preserves audit history and permits a fresh rotation", async () => {
  const { h, open, a, b, d, g } = setup();
  const reader = open();
  try {
    expect(reader.claim(a, "running")).toBe(true);
    expect(h.identity.revoke(digest(["other"]), g.id)).toBe(false);
    expect(reader.matches(a)).toBe(true);
    expect(h.identity.revoke(lease, g.id)).toBe(true);
    expect(reader.finish(a, "running", true)).toBe(false);
    expect(() => reader.reserveOutput(b, "late", 0, 1)).toThrow("stale_hook");
    expect(reader.claim(b, "next")).toBe(false);
    expect(reader.matches(d)).toBe(true);
    expect(reader.recovery({ exclusive: true, subscribed: yes })).toMatchObject({
      bindings: { blocked: 2, subscribed: 1 },
      history: { blockedSessions: 1, previouslySharedSessions: 1 },
    });
    expect(() => reader.set(a, a.version, true)).toThrow("context_blocked");
    const clean = await reader.rotate(a.name, a.version, async () => "fresh");
    expect(reader.claim(clean, "freshEvent")).toBe(true);
    expect(h.matches(b)).toBe(false);
    const again = open();
    try {
      expect(again.matches(b)).toBe(false);
      expect(again.matches(clean)).toBe(true);
    } finally {
      again.close();
    }
  } finally {
    reader.close();
  }
});
test.each(["replace", "removeDM", "removeGroup", "stopInput"])(
  "%s retires the old grant without deleting history",
  (how) => {
    const { h, a, b, d, grant } = setup();
    if (how === "replace") grant();
    if (how === "removeDM") h.remove(d.name, d.version);
    if (how === "removeGroup") h.remove(a.name, a.version);
    if (how === "stopInput")
      h.set({ ...a, session: "observation", observe: true, back: "none", emit: "none" }, a.version);
    expect(h.matches(b)).toBe(false);
    expect(h.get(b.name)).toEqual(b);
  },
);
test("a single /new lets B stay until the original authority is withdrawn", async () => {
  const { h, a, b, g } = setup();
  const clean = await h.rotate(a.name, a.version, async () => "newA", "command");
  expect(h.matches(b)).toBe(true);
  expect(h.identity.revoke(lease, g.id)).toBe(true);
  expect(h.matches(b)).toBe(false);
  expect(h.matches(clean)).toBe(true);
});
test("explicit split blocks reattachment of the old shared ID, not the replacement Sessions", () => {
  const { h, a, b, move } = setup();
  const next = move([a, b], ["newA", "newB"], "split");
  expect(next.every((t) => h.matches(t))).toBe(true);
  expect(() =>
    h.set({ ...a, name: "reused", back: "none", emit: "none" }, undefined, true),
  ).toThrow("context_blocked");
});
test("manual cross-source history is fenced on unbinding, while a failed edit rolls back", () => {
  const { h } = setup();
  const c = h.set({
    name: "c",
    key: digest(["C"]),
    kind: "group",
    scope: "qq/c",
    session: "manual",
    on: "mention",
    observe: false,
    back: "origin",
  });
  const peer = h.set({ ...c, name: "e", key: digest(["E"]), scope: "qq/e" }, undefined, true);
  expect(() => h.set({ ...c, key: digest(["a"]), session: "other" }, c.version)).toThrow(
    "ambiguous_reply",
  );
  expect(h.matches(peer)).toBe(true);
  h.remove(c.name, c.version);
  expect(h.matches(peer)).toBe(false);
});
