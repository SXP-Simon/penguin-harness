import { expect, test, vi } from "vitest";
import { scopeIdentity } from "../src/delivery.js";
import { Hooks } from "../src/hooks.js";
import { Manager } from "../src/manager.js";
import { qqHealth } from "../src/qq-health.js";

const bot = "secret_bot";
const roots = [{ platform: "qq", bot, on: "secret_alias" }];
const ready = { mode: "qq-origin-reply", connection: "ready" };
function leaf(peer: string, kind: "group" | "private" = "group") {
  const channel = { platform: "qq", bot, kind, peer, topic: null };
  return {
    channel,
    key: scopeIdentity(channel).key,
    on: "secret_alias/" + peer,
    exclusive: true,
    events: [kind === "group" ? "mention" : "message"],
    reply: {},
    autoSession: kind === "group",
  };
}

function fixture(rows: unknown, status: unknown = ready, catalog: unknown = roots) {
  const hooks = new Hooks(":memory:", "project");
  const call = vi.fn(async (op: string, params: object) => {
    if (op === "status") return status;
    if (op === "ls") return "on" in params ? rows : catalog;
    throw Error("unexpected operation");
  });
  const manager = new Manager(
    hooks,
    { projectId: "project", agentId: "agent", workspace: ".", port: 1 },
    async () => {
      throw Error("unexpected session access");
    },
    call,
  );
  function bind(row: ReturnType<typeof leaf>, observe = false, name = row.channel.peer) {
    return hooks.set({
      key: row.key,
      kind: row.channel.kind,
      on: row.channel.kind === "group" ? "mention" : "message",
      back: observe ? "none" : "origin",
      scope: "former/" + name,
      session: "session_" + name,
      name,
      observe,
    });
  }
  return { hooks, manager, call, bind };
}

test("a healthy group cannot mask an exclusively owned chat with no task binding", async () => {
  const a = leaf("team_a"),
    b = leaf("team_b"),
    d = leaf("private_holder", "private");
  const rows = [
    a,
    b,
    d,
    { ...leaf("legacy"), exclusive: false, autoSession: false, reply: undefined },
  ];
  const hub = { mode: "multi", adapters: [{ mode: "feishu", connection: "idle" }, ready] };
  const { hooks, manager, bind, call } = fixture(rows, hub);
  try {
    const h = bind(a);
    bind(d, true);
    const before = hooks.list();
    const result = await qqHealth(manager, () => true);
    expect(result).toMatchObject({
      connection: "ready",
      coverage: { subscribed: 1, observing: 1, exclusiveWithoutBinding: 1, nonExclusive: 1 },
    });
    expect(call.mock.calls).toEqual([
      ["ls", {}],
      ["ls", { on: bot }],
      ["status", {}],
    ]);
    expect(hooks.list()).toEqual(before);
    const json = JSON.stringify(result);
    for (const s of [bot, h.key, h.session, h.name, h.scope, h.id, d.channel.peer])
      expect(json).not.toContain(s);
    hooks.set({ ...h, name: "second", session: "separate", back: "none", emit: "none" });
    expect((await qqHealth(manager, () => true)).coverage?.multiple).toBe(1);
    expect((await qqHealth(manager)).coverage?.unknown).toBe(2);
  } finally {
    hooks.close();
  }
});

test("separate pending allocation, blocked history, paused accounts and missing feeds", async () => {
  const a = leaf("first"),
    b = leaf("failed"),
    c = leaf("paused"),
    d = leaf("waiting"),
    e = leaf("no_feed"),
    f = leaf("blocked");
  const { hooks, manager, bind } = fixture([a, b, c, d, e, f]);
  try {
    bind(e);
    bind(f);
    vi.spyOn(hooks, "matches").mockImplementation((h) => h.key !== f.key);
    const after = { epoch: "start", seq: 1 };
    vi.spyOn(hooks.accounts, "list").mockReturnValue([
      {
        name: "rule",
        agent: "agent",
        version: 1,
        bot,
        account: "alias",
        back: "origin",
        entries: [
          { key: a.key, scope: a.on, state: "pending", after },
          { key: b.key, scope: b.on, state: "allocating" },
          { key: c.key, scope: c.on, state: "paused" },
          { key: d.key, scope: d.on, state: "pending", after },
        ],
      },
    ]);
    const result = await qqHealth(
      manager,
      (key, on, origin) => key === a.key && on === "mention" && origin,
    );
    expect(result.coverage).toMatchObject({
      subscribed: 0,
      awaitingFirstInput: 1,
      allocationUnconfirmed: 1,
      paused: 2,
      unavailable: 2,
    });
  } finally {
    hooks.close();
  }
});

test("no guesses for disconnected receivers, timeouts or ambiguous and forged catalogs", async () => {
  const row = leaf("sensitive_peer");
  for (const connection of ["connecting", "idle", "interrupted"]) {
    const { hooks, manager } = fixture([row], { ...ready, connection });
    try {
      expect(await qqHealth(manager, () => true)).toEqual({ connection, coverage: null });
    } finally {
      hooks.close();
    }
  }
  const { hooks, manager, call } = fixture([row]);
  try {
    call.mockResolvedValueOnce([{ platform: "feishu" }]);
    expect(await qqHealth(manager)).toEqual({ connection: "absent", coverage: null });
    expect(call).toHaveBeenCalledTimes(1);
    const unknown = { connection: "unknown", coverage: null };
    call.mockRejectedValueOnce(Error("timed out with private details"));
    expect(await qqHealth(manager)).toEqual(unknown);
    for (const rows of [
      [row, row],
      [{ ...row, key: "a".repeat(64) }],
      [{ ...row, exclusive: undefined }],
    ]) {
      call.mockResolvedValueOnce(roots).mockResolvedValueOnce(rows);
      expect(await qqHealth(manager)).toEqual(unknown);
    }
    call
      .mockResolvedValueOnce(roots)
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce({ mode: "multi", adapters: [ready, ready] });
    expect(await qqHealth(manager)).toEqual(unknown);
  } finally {
    hooks.close();
  }
});
