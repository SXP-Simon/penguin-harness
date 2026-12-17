import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hooks, type HookInput } from "../src/hooks.js";
import type { AccountEdit } from "../src/accounts.js";
const first = { scope: "fs/team/thread/42", key: "a".repeat(64), reply: true };
const other = { scope: "fs/team/thread/43", key: "b".repeat(64), reply: true };
const catalog = { bot: "b", account: "fs", scopes: [first, other] };
const manual: HookInput = {
  ...first,
  name: "chat",
  on: "mention",
  session: "s2",
  kind: "group",
  observe: false,
  back: "origin",
};
const cursors = new Map(catalog.scopes.map((r) => [r.key, { epoch: "world", seq: 2 }]));
function install(h: Hooks, o: Partial<AccountEdit> = {}, cat = catalog) {
  return h.accounts.set(
    {
      account: "fs",
      agent: "ema",
      name: "team",
      back: "origin",
      selection: h.accounts.preview(cat, "ema").selection,
      ...o,
    },
    cat,
    "owner",
    cursors,
  );
}
test("fixed chat wins, observation coexists, /new stays managed, deleting a rule retains manual sessions", async () => {
  const h = new Hooks(":memory:", "p");
  h.set(manual);
  h.set({ ...manual, ...other, name: "notes", observe: true, back: "none" });
  expect(install(h)).toMatchObject({ name: "team", version: 1 });
  expect(h.list()).toHaveLength(2);
  expect(h.accounts.pending().map((r) => r.key)).toEqual([other.key]);
  const auto = await h.accounts.allocate(h.accounts.pending()[0]!, async () => "s3");
  expect(auto).toMatchObject({
    key: other.key,
    scope: other.scope,
    managedBy: "team",
    after: cursors.get(other.key),
  });
  expect(() => h.set({ ...manual, ...other, name: "override" })).toThrow("pin_existing_binding");
  expect(() => h.set({ ...manual, name: "team" })).toThrow("name_in_use");
  const fresh = await h.rotate(auto.name, 1, async () => "s4", "evt");
  expect(fresh).toMatchObject({ version: 2, managedBy: "team", session: "s4" });
  expect(h.claim(fresh, "m1")).toBe(true);
  expect(() => h.remove("team", 2)).toThrow("stale_hook");
  h.remove("team", 1);
  expect(h.finish(fresh, "m1", true)).toBe(false);
  expect(h.list().map((r) => r.name)).toEqual(["chat", "notes"]);
  expect(h.accounts.list()).toEqual([]);
  expect(install(h).version).toBe(2);
  h.close();
});
test("an in-flight creation cannot overwrite a fixed conversation, and unbinding never enables its parent", async () => {
  const h = new Hooks(":memory:", "p");
  install(h);
  const [a, b] = h.accounts.pending();
  const make = vi.fn(async () => "s4");
  await expect(
    h.accounts.allocate(a!, async () => {
      await expect(h.accounts.allocate(a!, make)).rejects.toThrow("stale_account");
      h.set(manual);
      return "s1";
    }),
  ).rejects.toThrow("stale_account");
  expect(make).not.toHaveBeenCalled();
  h.remove(manual.name, 1);
  expect(h.accounts.pending()).toEqual([b]);
  const auto = await h.accounts.allocate(b!, make);
  const pinned = h.set({ ...auto, session: "chosen" }, 1);
  expect(pinned.managedBy).toBeUndefined();
  h.remove("team", 1);
  expect(h.list()).toEqual([pinned]);
  h.close();
});
test("pausing one topic leaves both pending and in-flight creation in the other intact", async () => {
  const h = new Hooks(":memory:", "p");
  install(h);
  const [a, b] = h.accounts.pending();
  h.accounts.toggle("team", 1, b!.key);
  const active = await h.accounts.allocate(a!, async () => {
    h.accounts.toggle("team", 2, b!.key, { epoch: "world", seq: 12 });
    return "s_topic_a";
  });
  expect(active).toMatchObject({
    managedBy: "team",
    session: "s_topic_a",
    key: a!.key,
    after: a!.after,
  });
  const make = vi.fn(async () => "never");
  await expect(h.accounts.allocate(b!, make)).rejects.toThrow("stale_account");
  expect(make).not.toHaveBeenCalled();
  expect(h.accounts.pending()).toMatchObject([{ key: b!.key, after: { epoch: "world", seq: 12 } }]);
  expect(h.accounts.find("team")?.version).toBe(3);
  h.close();
});

test("a sibling pause cannot strand an allocated Session, but pausing its own topic revokes it", async () => {
  const h = new Hooks(":memory:", "p");
  install(h);
  const [a, b] = h.accounts.pending();
  await h.accounts.allocate(a!, async () => {
    h.accounts.toggle("team", 1, b!.key);
    return "kept";
  });
  h.accounts.toggle("team", 2, b!.key, { epoch: "world", seq: 10 });
  const resumed = h.accounts.pending()[0]!;
  await expect(
    h.accounts.allocate(resumed, async () => {
      h.accounts.toggle("team", 3, b!.key);
      h.accounts.toggle("team", 4, b!.key, { epoch: "world", seq: 20 });
      return "revoked";
    }),
  ).rejects.toThrow("stale_account");
  expect(h.list().map((h) => h.session)).toEqual(["kept"]);
  expect(h.accounts.pending()[0]?.after.seq).toBe(20);
  h.close();
});

test("a replacement account policy revokes preserved sibling approvals too", async () => {
  const h = new Hooks(":memory:", "p");
  install(h);
  const [a, b] = h.accounts.pending();
  h.accounts.toggle("team", 1, b!.key);
  await expect(
    h.accounts.allocate(a!, async () => {
      install(h, { version: 2, back: "none" });
      return "superseded";
    }),
  ).rejects.toThrow("stale_account");
  expect(h.list()).toHaveLength(0);
  expect(h.accounts.pending()).toHaveLength(0);
  expect(h.accounts.preview(catalog, "ema").scopes.map((s) => s.state)).toEqual([
    "allocating",
    "paused",
  ]);
  h.close();
});

test("restart preserves separate pending, committed and uncertain allocations without retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "account-rule-"));
  try {
    const file = join(dir, "test.db");
    const h = new Hooks(file, "p");
    install(h);
    const [a, b] = h.accounts.pending();
    await expect(
      h.accounts.allocate(a!, async () => {
        throw Error("timeout");
      }),
    ).rejects.toThrow("timeout");
    const photo = h.accounts.preview(catalog, "ema");
    await h.accounts.allocate(b!, async () => "s1");
    expect(() => install(h, { version: 1, selection: photo.selection })).toThrow(
      "selection_changed",
    );
    h.close();
    const db = new Hooks(file, "p");
    expect(() => db.accounts.checkOwner("other")).toThrow("wrong_account_host");
    expect(db.accounts.pending()).toEqual([]);
    expect(db.accounts.preview(catalog, "ema").scopes.map((s) => s.state)).toEqual([
      "allocating",
      "managed",
    ]);
    const before = db.list()[0]!;
    expect(() => install(db, { version: 1, back: "none", agent: "a" })).toThrow(
      "wrong_account_host",
    );
    install(db, { version: 1, back: "none" });
    expect(db.list()[0]).toMatchObject({
      session: "s1",
      id: before.id,
      version: 2,
      back: "none",
      emit: "none",
      managedBy: "team",
    });
    expect(db.accounts.pending()).toHaveLength(0);
    install(db, { version: 2 }, { ...catalog, scopes: [] });
    expect(db.list()).toHaveLength(0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a consent change invalidates a pending allocation and old operations never apply to a recreated rule", async () => {
  const h = new Hooks(":memory:", "p");
  install(h);
  const [a, b] = h.accounts.pending();
  await expect(
    h.accounts.allocate(a!, async () => {
      h.remove("team", 1);
      install(h);
      return "empty";
    }),
  ).rejects.toThrow("stale_account");
  await expect(h.accounts.allocate(b!, async () => "never")).rejects.toThrow("stale_account");
  expect(h.list()).toEqual([]);
  expect(h.accounts.pending()).toHaveLength(2);
  h.close();
});
