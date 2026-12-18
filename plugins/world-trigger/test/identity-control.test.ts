import { expect, test } from "vitest";
import { once } from "node:events";
import { Hooks } from "../src/hooks.js";
import { Manager, type Input } from "../src/manager.js";
import { Worker } from "../src/worker.js";
import { controls, request } from "../src/control.js";
import { scopeIdentity, digest } from "../src/delivery.js";

test("identity requires the v4 owner, the selected QQ sender, a current binding and a matching lease", async () => {
  const db = new Hooks(":memory:", "p");
  const channel = {
    bot: "bot",
    peer: "group",
    kind: "group" as const,
    platform: "qq",
    topic: null,
  };
  const key = scopeIdentity(channel).key;
  const source = {
    name: "a",
    session: "s",
    scope: "q/team",
    key,
    kind: "group",
    on: "mention",
    back: "none",
    observe: false,
  } as const;
  const h = db.set(source);
  const m = new Manager(
    db,
    { port: 1, projectId: "p", agentId: "a", workspace: "." },
    async () => {
      throw Error("unexpected_session");
    },
    async (op, params) =>
      op === "subscriptions.create"
        ? { ...params, key, cursor: { epoch: "one", seq: 2 } }
        : { key, channel, exclusive: true, events: ["mention"], on: h.scope },
  );
  const worker = new Worker(m, async () => {
    throw Error("unexpected_task");
  });
  const admin = "a".repeat(48),
    agent = "b".repeat(48),
    observer = "c".repeat(48);
  const workerVersion = "0.1.0-connector.g0123456789ab.p123456789abc";
  expect(() => controls(worker, admin, {}, agent, true, "C:/path")).toThrow(
    "invalid_worker_version",
  );
  const service = controls(worker, admin, { s: observer }, agent, true, workerVersion);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const port = (service.address() as { port: number }).port;
  const sender = digest(["qq-sender"]);
  const begin = { op: "identity.begin", name: "a", version: 1, role: "operator", sender } as const;
  const post = async (path: string, token: string, body: unknown) =>
    fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    for (const bad of [agent, observer])
      expect((await post("/v4/hook", bad, begin)).status).toBe(403);
    for (const path of ["/v1/hook", "/v2/hook", "/v3/hook", "/im/hook"])
      expect((await post(path, admin, begin)).ok).toBe(false);
    expect((await post("/v4/hook", admin, { op: "rm", name: "a", version: 1 })).ok).toBe(false);
    expect(await request({ op: "identity.pending" }, port, admin)).toEqual([]);
    const health = await request({ op: "binding.health" }, port, admin);
    expect(health).toMatchObject({ workerVersion, exclusiveScope: "worker", state: "unavailable" });
    expect(JSON.stringify(health)).not.toContain(h.scope);
    expect((await post("/v4/hook", agent, { op: "binding.health" })).status).toBe(403);
    expect((await post("/v4/hook", observer, { op: "binding.health" })).status).toBe(403);
    const issued = (await request(begin, port, admin)) as { id: string; code: string };
    const e = {
      key,
      kind: "group",
      platform: "qq",
      sender,
      eventId: digest(["pair"]),
      cursor: { epoch: "one", seq: 1 },
      mentioned: true,
      self: false,
      original: true,
      media: [],
      text: "",
      control: { op: "pair", proof: digest(["world.control.v1", "pair", issued.code]) },
    } as unknown as Input;
    const finish = { op: "identity.confirm", id: issued.id, sender } as const;
    await expect(request(finish, port, admin)).rejects.toThrow("pair_unverified");
    expect(db.identity.accept(m.lease, e)).toBe(true);
    expect(JSON.stringify(await request({ op: "identity.pending" }, port, admin))).not.toContain(
      issued.code,
    );
    await expect(request({ ...finish, sender: digest(["wrong"]) }, port, admin)).rejects.toThrow(
      "pair_unverified",
    );
    const grant = (await request(finish, port, admin)) as { id: string };
    expect(await request({ op: "identity.ls" }, port, admin)).toEqual([grant]);
    expect(await request({ op: "identity.revoke", id: grant.id }, port, admin)).toEqual({
      revoked: true,
    });
    expect(await request({ op: "identity.ls" }, port, admin)).toEqual([]);
    const again = (await request(begin, port, admin)) as { id: string; code: string };
    expect(
      db.identity.accept(m.lease, {
        ...e,
        eventId: digest(["pair2"]),
        control: { op: "pair", proof: digest(["world.control.v1", "pair", again.code]) },
      }),
    ).toBe(true);
    await request({ ...finish, id: again.id }, port, admin);
    db.set({ ...source, key: digest(["new"]), session: "clean" }, 1);
    db.set(source, 2);
    expect(db.identity.list(m.lease)).toEqual([]);
  } finally {
    service.close();
    service.closeAllConnections();
    db.close();
  }
});
