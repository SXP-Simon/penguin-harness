import { expect, test, vi } from "vitest";
import { Hooks } from "../src/hooks.js";
import { controls, request } from "../src/control.js";
import { Worker } from "../src/worker.js";
import { once } from "node:events";
import { Manager } from "../src/manager.js";
import { scopeIdentity } from "../src/delivery.js";

const target = { port: 7364, agentId: "ema", projectId: "pr", workspace: "." };
const root = { platform: "qq", bot: "q1", on: "qq1" };
const account = { name: "team", account: root.on, agent: target.agentId, back: "origin" as const };
function channel(peer: string) {
  const channel = { platform: root.platform, bot: root.bot, kind: "group", topic: null, peer };
  return {
    channel,
    on: root.on + "/" + peer,
    key: scopeIdentity(channel).key,
    events: ["mention"],
    autoSession: true,
    reply: { subscription: peer, consumer: "agent" },
  };
}
function api() {
  const hooks = new Hooks(":memory:", target.projectId);
  const a = channel("one"),
    b = channel("two"),
    rows = [a, b];
  let seq = 0;
  const create = vi.fn(async () => ({ sessionId: "s" + ++seq }));
  const call = vi.fn(async (action: string, params: object) => {
    const p = params as { on?: string; scopeId?: string };
    if (action === "ls" && !p.on && !p.scopeId) return [root];
    if (action === "ls" && p.on === root.bot) return rows;
    const row = rows.find((r) => r.key === p.scopeId || r.on === p.on);
    if (action === "ls") return row;
    if (action === "subscriptions.create")
      return { ...params, key: row!.key, cursor: { epoch: "w", seq: ++seq } };
    return {};
  });
  const m = new Manager(hooks, target, async (p) => ({ sessionId: p.sessionId }), call, create);
  const preview = () => m.preview(root.on);
  return { m, hooks, a, b, rows, call, create, preview };
}

test("only the admin can inspect and change account assignments via the versioned protocol", async () => {
  const { m, hooks, a, b, create } = api();
  const admin = "a".repeat(40),
    bearer = "b".repeat(40),
    agent = "c".repeat(40);
  const server = controls(
    new Worker(m, async () => {
      throw Error("unexpected");
    }),
    admin,
    { s: bearer },
    agent,
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const ls = { op: "account.ls" as const, account: "qq1" };
  try {
    for (const token of [bearer, agent]) {
      await expect(request(ls, port, token)).rejects.toThrow("denied");
    }
    const { selection } = (await request(ls, port, admin)) as { selection: string };
    const edit = { ...account, op: "account.set" as const, selection };
    for (const token of [bearer, agent])
      await expect(request(edit, port, token)).rejects.toThrow("denied");
    await expect(request({ ...edit, session: "s" } as typeof edit, port, admin)).rejects.toThrow(
      "unexpected_option",
    );
    expect(await request(edit, port, admin)).toMatchObject({ name: "team", version: 1 });
    await expect(request(edit, port, admin)).rejects.toThrow("selection_changed");
    const toggle = { op: "account.pause" as const, name: "team", key: a.key, version: 1 };
    await expect(request(toggle, port, bearer)).rejects.toThrow("denied");
    expect(await request(toggle, port, admin)).toMatchObject({ version: 2 });
    expect(hooks.accounts.pending().map((s) => s.key)).toEqual([b.key]);
    expect(
      await request({ ...toggle, op: "account.resume", version: 2 }, port, admin),
    ).toMatchObject({ version: 3 });
    expect(await request({ op: "account.ls" }, port, admin)).toHaveLength(1);
    expect(await request({ op: "ls" }, port, bearer)).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    await request({ op: "rm", name: "team", version: 3 }, port, admin);
    expect(await request({ op: "account.ls" }, port, admin)).toEqual([]);
  } finally {
    server.close();
    hooks.close();
  }
});

test("enrolment requires the current host, reviewed set, stable keys and explicit group opt-in", async () => {
  const { m, hooks, a, b, preview, create, call } = api();
  const { selection } = await preview();
  await expect(m.enroll({ ...account, selection, agent: "another" })).rejects.toThrow(
    "wrong_account_host",
  );
  b.autoSession = false;
  await expect(m.enroll({ ...account, selection })).rejects.toThrow("selection_changed");
  const plan = await preview();
  expect(plan.scopes.map((r) => r.key)).toEqual([a.key]);
  expect(await m.enroll({ ...account, selection: plan.selection })).toMatchObject({ version: 1 });
  expect(hooks.list()).toHaveLength(0);
  expect(create).not.toHaveBeenCalled();
  expect(
    () => new Manager(hooks, { ...target, workspace: "other" }, m.session, call, create),
  ).toThrow("wrong_account_host");
  const p = hooks.accounts.pending()[0]!;
  await m.releaseUnused();
  expect(call.mock.calls.filter(([k]) => k === "subscriptions.release")).toHaveLength(0);
  a.autoSession = false;
  await expect(m.provision(p, async () => true)).rejects.toThrow("account_scope_disabled");
  expect(create).not.toHaveBeenCalled();
  a.autoSession = true;
  await expect(m.provision(p, async () => false)).rejects.toThrow("expired_event");
  expect(create).not.toHaveBeenCalled();
  const h = await m.provision(p, async () => true);
  expect(h).toMatchObject({ key: a.key, managedBy: "team", on: "mention" });
  expect(create).toHaveBeenCalledExactlyOnceWith(target);
  a.autoSession = false;
  await expect(m.binding(h)).rejects.toThrow("account_scope_disabled");
  hooks.close();
});
test("pause and resume affect only the chosen enrolled position, never an unknown or fixed topic", async () => {
  const { m, a, b, hooks, preview, rows, create } = api();
  await m.enroll({ ...account, selection: (await preview()).selection });
  const original = hooks.accounts.pending().find((p) => p.key === a.key)!;
  const h = await m.provision(original, async () => true);
  const extra = channel("extra");
  rows.push(extra);
  await expect(m.toggle("team", 1, extra.key, true)).rejects.toThrow("outside_account");
  expect((await m.toggle("team", 1, a.key, false)).version).toBe(2);
  expect(hooks.get(h.name)).toBeUndefined();
  expect(hooks.accounts.pending().map((p) => p.key)).toEqual([b.key]);
  await expect(m.toggle("team", 1, a.key, true)).rejects.toThrow("stale_hook");
  a.autoSession = false;
  await expect(m.toggle("team", 2, a.key, true)).rejects.toThrow("account_scope_disabled");
  a.autoSession = true;
  const manual = await m.set({ name: "fixed", scope: a.on, session: "user" });
  await expect(m.toggle("team", 2, a.key, true)).rejects.toThrow("fixed_binding");
  hooks.remove(manual.name, 1);
  expect((await m.toggle("team", 2, a.key, true)).version).toBe(3);
  const pending = hooks.accounts.pending();
  expect(pending).toHaveLength(2);
  expect(pending.find((p) => p.key === a.key)!.after.seq).toBeGreaterThan(original.after.seq);
  expect(create).toHaveBeenCalledTimes(1);
  hooks.close();
});
