import { afterEach, expect, test, vi } from "vitest";
import { digest } from "../src/delivery.js";
import type { Hook } from "../src/hooks.js";
import { IdentityStore, type Role } from "../src/identity.js";
import type { Input } from "../src/manager.js";

const lease = digest(["penguin-im", "project", "agent", "workspace"]);
const other = digest(["penguin-im", "project", "agent2", "workspace"]);
function hook(name: string, kind: Hook["kind"] = "group"): Hook {
  return {
    name,
    kind,
    id: "id_" + name,
    key: digest([name]),
    version: 1,
    scope: "qq/" + name,
    session: "session_" + name,
    observe: false,
    on: kind === "group" ? "mention" : "message",
    back: "origin",
    after: { epoch: "epoch", seq: 1 },
  };
}
let counter = 1;
function event(h: Hook, code?: string): Input {
  const seq = ++counter;
  return {
    platform: "qq",
    key: h.key,
    kind: h.kind,
    eventId: digest([h.key, seq]),
    sender: digest([h.key, "test_openid"]),
    original: true,
    self: false,
    mentioned: h.kind === "group",
    media: [],
    canRotate: false,
    replyAvailable: true,
    cursor: { epoch: "epoch", seq },
    subscription: "sub",
    consumer: "worker",
    deliveryId: digest(["delivery", seq]),
    text: code ? "" : "hello",
    ...(code
      ? { control: { op: "pair", proof: digest(["world.control.v1", "pair", code]) } as const }
      : {}),
  };
}
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) close();
});
function fixture() {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  db.exec("CREATE TABLE contexts(session TEXT,source TEXT)");
  const a = hook("a"),
    b = hook("b"),
    c = hook("c"),
    d = hook("d", "private");
  const all = [a, b, c, d];
  const open = () =>
    new IdentityStore(db, {
      list: () => all,
      get: (name) => all.find((h) => h.name === name),
      transaction<T>(fn: () => T) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    });
  const store = open();
  const begin = (h: Hook, role: Role = "operator", targets?: Hook[]) =>
    store.begin(lease, {
      ...h,
      role,
      targets,
      sender: h.kind === "group" ? event(h).sender : undefined,
    });
  const grant = (h: Hook, role?: Role, targets?: Hook[]) => {
    const { id, code } = begin(h, role, targets);
    const e = event(h, code);
    expect(store.accept(lease, e)).toBe(true);
    return store.confirm(lease, id, e.sender);
  };
  return { a, b, c, d, all, db, store, open, begin, grant };
}

test("group pairing requires a preselected sender and separate local verification", () => {
  const { a, b, store, begin } = fixture();
  const input = event(a);
  expect(() => store.begin(lease, { ...a, role: "operator" })).toThrow("sender_required");
  expect(() => store.begin(lease, { ...a, role: "operator", sender: "nickname" })).toThrow(
    "sender_required",
  );
  expect(() => begin(a, "operator", [b])).toThrow("invalid_targets");
  expect(store.token(lease, { ...input, canRotate: true }, "rotate", [a])).toBeUndefined();
  const { id, code } = begin(a);
  expect(code).toMatch(/^[a-f0-9]{24}$/);
  expect(store.pending(lease)[0]?.sender).toBeUndefined();
  expect(() => store.confirm(lease, id, input.sender)).toThrow("pair_unverified");
  const e = event(a, code);
  expect(store.accept(lease, e)).toBe(true);
  expect(store.accept(lease, e)).toBe(false);
  expect(store.accept(lease, event(a, code))).toBe(false);
  expect(store.pending(lease)[0]).toMatchObject({ id, sender: e.sender, targets: ["a"] });
  expect(store.pending(other)).toEqual([]);
  expect(store.token(lease, input, "rotate", [a])).toBeUndefined();
  expect(() => store.confirm(other, id, e.sender)).toThrow("pair_unverified");
  expect(() => store.confirm(lease, id, digest(["wrong"]))).toThrow("pair_unverified");
  const grant = store.confirm(lease, id, e.sender);
  expect(store.list(lease)).toEqual([grant]);
  expect(store.list(other)).toEqual([]);
  expect(store.token(lease, input, "rotate", [a])).toBeUndefined();
  const fresh = event(a);
  expect(store.token(lease, fresh, "rotate", [a])).toBe(grant.id);
  expect(store.token(lease, fresh, "inspect", [a])).toBe(grant.id);
  expect(store.token(lease, fresh, "report", [a])).toBeUndefined();
  expect(store.token(lease, fresh, "share", [a, b])).toBeUndefined();
  expect(store.token(lease, fresh, "inspect", [b])).toBeUndefined();
  expect(() => store.confirm(lease, id, e.sender)).toThrow("pair_unverified");
});

test("only an admitted original QQ control on this lease and input is evidence", () => {
  const { a, b, store, begin } = fixture();
  const { code } = begin(a);
  expect(store.accept(other, event(a, code))).toBe(false);
  expect(store.accept(lease, event(b, code))).toBe(false);
  const forged: Partial<Input>[] = [
    { original: false },
    { self: true },
    { media: ["image"] },
    { mentioned: false },
    { sender: "nickname" },
    { platform: "other" },
    { platform: undefined },
    { sender: event(b).sender },
    { kind: "private" },
    { cursor: { epoch: "epoch", seq: 1 } },
    { text: "/pair " + code },
    { control: undefined },
    { control: { op: "confirm", proof: event(a, code).control!.proof } },
  ];
  for (const overrides of forged)
    expect(store.accept(lease, { ...event(a, code), ...overrides })).toBe(false);
  expect(store.accept(lease, event(a, code))).toBe(true);
});

test("accepted proofs expire, cannot cross restart and do not survive reviewed version changes", () => {
  const { a, b, d, store, open, begin } = fixture();
  const time = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const p = begin(a);
  expect(p.expiresAt).toBe(301_000);
  expect(store.accept(lease, event(a, p.code))).toBe(true);
  expect(open().pending(lease)).toEqual([]);
  expect(open().accept(lease, event(a, p.code))).toBe(false);
  time.mockReturnValue(p.expiresAt);
  expect(() => store.confirm(lease, p.id, event(a).sender)).toThrow("pair_unverified");
  const q = begin(a);
  a.version++;
  expect(store.accept(lease, event(a, q.code))).toBe(false);
  const r = begin(d, "steward", [a, b]);
  expect(store.accept(lease, event(d, r.code))).toBe(true);
  b.version++;
  expect(() => store.confirm(lease, r.id, event(d).sender)).toThrow("stale_hook");
});

test("persistent grants are generation-bound and replay cannot answer a new challenge", () => {
  const { a, db, store, open, begin } = fixture();
  const first = begin(a);
  const answer = event(a, first.code);
  expect(store.accept(lease, answer)).toBe(true);
  const old = store.confirm(lease, first.id, answer.sender);
  const next = open();
  const input = event(a);
  expect(next.token(lease, input, "rotate", [a])).toBe(old.id);
  expect(next.token(other, input, "rotate", [a])).toBeUndefined();
  expect(next.revoke(other, old.id)).toBe(false);
  expect(next.revoke(lease, old.id)).toBe(true);
  expect(store.token(lease, input, "rotate", [a])).toBeUndefined();
  const p = next.begin(lease, { ...a, role: "operator", sender: input.sender });
  const e = event(a, p.code);
  expect(next.accept(lease, { ...e, eventId: answer.eventId })).toBe(false);
  expect(next.accept(lease, e)).toBe(true);
  const fresh = next.confirm(lease, p.id, e.sender);
  expect(fresh.id).not.toBe(old.id);
  expect(store.token(lease, input, "rotate", [a])).toBeUndefined();
  expect(store.token(lease, event(a), "rotate", [a])).toBe(fresh.id);
  const rows = JSON.stringify(
    ["identity_events", "identity_grants"].map((table) =>
      db.prepare("SELECT * FROM " + table).all(),
    ),
  );
  for (const secret of [
    first.code,
    p.code,
    e.control!.proof,
    "test_openid",
    "hello",
    a.scope,
    a.session,
  ])
    expect(rows).not.toContain(secret);
});

test("stewards manage only explicit groups from an exclusive private session", () => {
  const { a, b, c, d, grant, store, begin, db } = fixture();
  expect(() => begin(d, "steward", [a, a])).toThrow("invalid_targets");
  expect(() => begin(a, "steward", [a, b])).toThrow();
  expect(() => begin(d, "operator")).toThrow();
  const g = grant(d, "steward", [a, b]);
  const e = event(d);
  expect(store.token(lease, e, "inspect", [a])).toBe(g.id);
  expect(store.token(lease, e, "share", [b, a])).toBe(g.id);
  expect(store.token(lease, e, "share", [b, b])).toBeUndefined();
  expect(store.token(lease, e, "share", [a, c])).toBeUndefined();
  expect(store.token(lease, e, "inspect", [c])).toBeUndefined();
  expect(store.token(lease, e, "rotate", [a])).toBeUndefined();
  expect(store.token(lease, e, "report", [a])).toBeUndefined();
  expect(store.token(lease, { ...event(a), sender: e.sender }, "share", [a, b])).toBeUndefined();
  c.session = d.session;
  expect(store.token(lease, e, "share", [a, b])).toBeUndefined();
  c.session = "new";
  db.prepare("INSERT INTO contexts VALUES (?,?)").run(d.session, c.key);
  expect(() => begin(d, "steward", [a, b])).toThrow("ambiguous_current");
  expect(store.token(lease, e, "inspect", [b])).toBeUndefined();
});

test("reporters cannot administer bindings and a replacement hook inherits no authority", () => {
  const { a, b, store, grant, all } = fixture();
  const r = grant(a, "reporter");
  const e = event(a);
  expect(store.token(lease, e, "report", [a])).toBe(r.id);
  expect(store.token(lease, e, "report", [b])).toBeUndefined();
  expect(store.token(lease, e, "inspect", [a])).toBeUndefined();
  expect(store.token(lease, e, "rotate", [a])).toBeUndefined();
  const before = { ...a };
  a.version++;
  a.session = "new";
  expect(store.token(lease, e, "report", [before])).toBeUndefined();
  expect(store.token(lease, e, "report", [a])).toBe(r.id);
  all.push({ ...a, id: "duplicate" });
  expect(store.token(lease, e, "report", [a])).toBeUndefined();
  all.pop();
  a.id = "replacement";
  expect(store.token(lease, e, "report", [a])).toBeUndefined();
});

test("changing a key invalidates both local and delegated access in the caller transaction", () => {
  const { a, b, d, db, store, grant } = fixture();
  grant(a);
  grant(d, "steward", [a, b]);
  db.exec("BEGIN IMMEDIATE");
  store.invalidate(a.id);
  db.exec("COMMIT");
  expect(store.list(lease)).toEqual([]);
  expect(db.prepare("SELECT * FROM identity_checkpoints").all()).toHaveLength(0);
});

test.each(["operator", "reporter", "steward"] as const)(
  "%s cannot use a message received before local confirmation",
  (role) => {
    const { a, b, d, store, open, begin, db } = fixture();
    const dm = role === "steward";
    const h = dm ? d : a;
    const targets = dm ? [a, b] : [a];
    const action = dm ? "share" : role === "operator" ? "rotate" : "report";
    const { id, code } = begin(h, role, dm ? targets : undefined);
    const e = event(h, code);
    expect(store.accept(lease, e)).toBe(true);
    const waiting = event(h);
    const checkpoint = waiting.cursor;
    for (const bad of [
      { ...checkpoint, epoch: "other" },
      { ...checkpoint, seq: e.cursor.seq - 1 },
    ])
      expect(() => store.confirm(lease, id, e.sender, bad)).toThrow("stale_checkpoint");
    expect(store.list(lease)).toEqual([]);
    store.confirm(lease, id, e.sender, checkpoint);
    const reader = open();
    expect(reader.token(lease, waiting, action, targets)).toBeUndefined();
    const current = event(h);
    expect(reader.token(lease, current, action, targets)).toBeDefined();
    const replacement = begin(h, role, dm ? targets : undefined);
    const next = event(h, replacement.code);
    expect(store.accept(lease, next)).toBe(true);
    const grant = store.confirm(lease, replacement.id, next.sender, next.cursor);
    expect(reader.token(lease, current, action, targets)).toBeUndefined();
    expect(db.prepare("SELECT grant_id FROM identity_checkpoints").all()).toEqual([
      { grant_id: grant.id },
    ]);
    expect(reader.token(lease, event(h), action, targets)).toBe(grant.id);
    expect(reader.revoke(lease, grant.id)).toBe(true);
    expect(db.prepare("SELECT * FROM identity_checkpoints").all()).toHaveLength(0);
  },
);
