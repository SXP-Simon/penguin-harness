import { expect, onTestFinished, test, vi } from "vitest";
import { digest } from "../src/delivery.js";
import type { Hook } from "../src/hooks.js";
import { IdentityStore } from "../src/identity.js";
import type { Input } from "../src/manager.js";
import { Proposals } from "../src/proposals.js";

const sender = digest(["requester"]);
const live = async () => true;
const lease = digest(["worker"]);
const denied = "proposal_denied";

function hook(name: string, kind: Hook["kind"] = "group"): Hook {
  return {
    name,
    kind,
    version: 1,
    id: "id_" + name,
    session: "session_" + name,
    scope: "qq/" + name,
    key: digest([name]),
    observe: false,
    on: kind === "private" ? "message" : "mention",
    back: "origin",
    after: { epoch: "epoch", seq: 0 },
  };
}

function fixture() {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE contexts(session TEXT,source TEXT)");
  const a = hook("alpha"),
    b = hook("beta"),
    c = hook("restricted"),
    d = hook("private", "private");
  const all = [a, b, c, d];
  let seq = 0;
  const message = (overrides: Partial<Input> = {}): Input => ({
    original: true,
    self: false,
    platform: "qq",
    kind: "private",
    key: d.key,
    eventId: digest(["input", ++seq]),
    cursor: { epoch: "epoch", seq },
    sender,
    text: "request",
    mentioned: false,
    media: [],
    canRotate: false,
    replyAvailable: true,
    consumer: "consumer",
    subscription: "sub",
    deliveryId: digest(["delivery", seq]),
    ...overrides,
  });
  const approval = (proposalId: string, overrides: Partial<Input> = {}) =>
    message({
      text: "",
      control: { op: "confirm", proof: digest(["world.control.v1", "confirm", proposalId]) },
      ...overrides,
    });
  const list = () => structuredClone(all);
  const identity = new IdentityStore(db, {
    list,
    get: (name) => all.find((h) => h.name === name),
    transaction: (fn) => fn(),
  });
  const grant = (who = sender, targets = [a, b]) => {
    const { code, id } = identity.begin(lease, { ...d, role: "steward", targets });
    const e = message({
      sender: who,
      text: "",
      control: { op: "pair", proof: digest(["world.control.v1", "pair", code]) },
    });
    expect(identity.accept(lease, e)).toBe(true);
    return identity.confirm(lease, id, who);
  };
  const original = grant();
  const commit = vi.fn();
  const host = {
    lease,
    hooks: { list, identity },
    beforeCommit: () => {},
    switchGroup: vi.fn(
      async (
        targets: Hook[],
        mode: "share" | "split",
        eligible: () => Promise<boolean>,
        current: () => boolean,
      ) => {
        if (!(await eligible())) throw Error("lost_permission");
        host.beforeCommit();
        if (!current()) throw Error("stale");
        commit(targets, mode);
        return targets.map((h, i) => ({
          ...h,
          version: h.version + 1,
          session: mode === "share" ? "shared" : "new_" + i,
        }));
      },
    ),
  };
  const clock = { now: 1000 };
  const open = () => new Proposals(host, () => clock.now);
  const service = open();
  const names = [a.name, b.name];
  const propose = () => service.propose(message(), d, "share", names);
  return {
    a,
    b,
    c,
    d,
    all,
    identity,
    grant,
    original,
    host,
    clock,
    open,
    service,
    commit,
    propose,
    message,
    approval,
    names,
  };
}

test("the preview is stable when the model selects the same groups in reverse order", () => {
  const { service, message, d, propose, names } = fixture();
  const forward = propose();
  const back = service.propose(message(), d, "share", [...names].reverse());
  expect(back.proposalId).not.toBe(forward.proposalId);
  expect(back.summary.slice(0, -24)).toBe(forward.summary.slice(0, -24));
});

test("inspection and review only expose authorized groups, with local Session labels", () => {
  const { service, message, a, b, c, d, names, propose } = fixture();
  expect(service.list(message())).toEqual(
    [a, b].map(({ name, scope, version }) => ({ name, scope, version })),
  );
  expect(service.list(message({ sender: digest(["other"]) }))).toEqual([]);
  for (const bad of [
    [a.name],
    [a.name, a.name],
    [a.name, c.name],
    [a.name, "missing"],
    [a.name, d.name],
    Array.from({ length: 9 }, (_, i) => "g" + i),
  ])
    expect(() => service.propose(message(), d, "share", bad)).toThrow(denied);
  expect(() => service.propose(message(), { ...d, version: 2 }, "share", names)).toThrow(denied);
  expect(() => service.propose(message(), d, "split", names)).toThrow(denied);
  expect(() => service.propose(message({ kind: "group", key: a.key }), d, "share", names)).toThrow(
    denied,
  );
  const { proposalId, summary } = propose();
  expect(proposalId).toMatch(/^[a-f0-9]{24}$/);
  for (const visible of [a.scope, b.scope, "共用一个新会话", "保留历史", "/confirm " + proposalId])
    expect(summary).toContain(visible);
  for (const secret of [a.session, b.session, c.name, c.scope, sender, d.scope, a.id, a.key])
    expect(summary).not.toContain(secret);
});

test("a proof and its direct confirmation can be consumed only once, even concurrently", async () => {
  const { propose, approval, service, host, commit, a, b } = fixture();
  const e = approval(propose().proposalId);
  const first = service.confirm(e, live);
  await expect(service.confirm(e, live)).rejects.toThrow(denied);
  expect((await first).map((h) => h.session)).toEqual(["shared", "shared"]);
  expect(commit).toHaveBeenCalledWith([a, b], "share");
  await expect(service.confirm(e, live)).rejects.toThrow(denied);
  const forged = approval(propose().proposalId, { eventId: e.eventId });
  await expect(service.confirm(forged, live)).rejects.toThrow(denied);
  expect(host.switchGroup).toHaveBeenCalledTimes(1);
});

test("split starts fresh Sessions for the entire selected context, never a hidden peer", async () => {
  const { a, b, c, d, service, message, approval, names } = fixture();
  b.session = a.session;
  c.session = a.session;
  for (const mode of ["share", "split"] as const)
    expect(() => service.propose(message(), d, mode, names)).toThrow(denied);
  c.session = "unrelated";
  const p = service.propose(message(), d, "split", names);
  expect(p.summary).toContain("每个群各用一个独立的新会话");
  const result = await service.confirm(approval(p.proposalId), live);
  expect(result.map((h) => h.session)).toEqual(["new_0", "new_1"]);
});

test("only the direct private sender can confirm, and a failed attempt consumes its proof", async () => {
  const { service, propose, approval, host, grant } = fixture();
  const other = digest(["also_authorized"]);
  grant(other);
  const bad: Partial<Input>[] = [
    { sender: other },
    { original: false },
    { self: true },
    { kind: "group", mentioned: true },
    { key: digest(["different private"]) },
    { media: ["image"] },
    { platform: "other" },
    { cursor: { epoch: "epoch", seq: 0 } },
    { text: "/confirm from a quote" },
  ];
  for (const overrides of bad) {
    const p = propose();
    await expect(service.confirm(approval(p.proposalId, overrides), live)).rejects.toThrow(denied);
    await expect(service.confirm(approval(p.proposalId), live)).rejects.toThrow(denied);
  }
  expect(host.switchGroup).not.toHaveBeenCalled();
});

test("pending reviews are capped per sender and invalid after expiry, rollback or restart", async () => {
  const { service, clock, propose, approval, open, grant, message, names, d } = fixture();
  const e = approval(propose().proposalId);
  await expect(open().confirm(e, live)).rejects.toThrow(denied);
  for (let i = 0; i < 3; i++) propose();
  expect(propose).toThrow(denied);
  const other = digest(["other"]);
  grant(other);
  expect(service.propose(message({ sender: other }), d, "share", names).proposalId).toHaveLength(
    24,
  );
  clock.now += 300_000;
  await expect(service.confirm(e, live)).rejects.toThrow(denied);
  const newer = approval(propose().proposalId);
  clock.now--;
  await expect(service.confirm(newer, live)).rejects.toThrow(denied);
});

test("recheck source, targets and grant generation at the final write boundary", async () => {
  const changes: ((f: ReturnType<typeof fixture>) => void)[] = [
    ({ d }) => d.version++,
    ({ d }) => {
      d.id = "replacement";
    },
    ({ a }) => a.version++,
    ({ b }) => {
      b.scope = "qq/renamed";
    },
    ({ a, c }) => {
      c.session = a.session;
    },
    ({ host }) => {
      host.lease = digest(["other"]);
    },
    ({ clock }) => {
      clock.now += 300_000;
    },
    ({ identity, original, grant }) => {
      identity.revoke(lease, original.id);
      grant();
    },
  ];
  for (const change of changes) {
    const f = fixture();
    const e = f.approval(f.propose().proposalId);
    f.host.beforeCommit = () => change(f);
    await expect(f.service.confirm(e, live)).rejects.toThrow(denied);
    expect(f.host.switchGroup).toHaveBeenCalledTimes(1);
    expect(f.commit).not.toHaveBeenCalled();
  }
});

test("loss of live authority or transport failure never retries a consumed proposal", async () => {
  const { propose, approval, service, host, commit } = fixture();
  const first = approval(propose().proposalId);
  await expect(service.confirm(first, async () => false)).rejects.toThrow(denied);
  await expect(service.confirm(first, live)).rejects.toThrow(denied);
  expect(host.switchGroup).not.toHaveBeenCalled();
  const second = approval(propose().proposalId);
  const lost = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  await expect(service.confirm(second, lost)).rejects.toThrow(denied);
  expect(commit).not.toHaveBeenCalled();
  host.switchGroup.mockRejectedValueOnce(Error("restricted / private Session details"));
  const third = approval(propose().proposalId);
  await expect(service.confirm(third, live)).rejects.toThrow(denied);
  await expect(service.confirm(third, live)).rejects.toThrow(denied);
  expect(host.switchGroup).toHaveBeenCalledTimes(2);
});
