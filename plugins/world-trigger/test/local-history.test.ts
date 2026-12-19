import { expect, test, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Hooks } from "../src/hooks.js";
import { Manager } from "../src/manager.js";
import { Worker } from "../src/worker.js";
import { controls, request } from "../src/control.js";
import { digest, scopeIdentity } from "../src/delivery.js";
import {
  DEFAULT_MAX_MESSAGES,
  DEFAULT_TTL_MS,
  LocalHistoryStore,
  MAX_MESSAGES_LIMIT,
  purgeLocalHistory,
  queryLocalHistory,
} from "../src/local-history.js";

function setupStore(startNow = 1_700_000_000_000) {
  let clock = startNow;
  const dir = mkdtempSync(join(tmpdir(), "local-history-"));
  const file = join(dir, "history.db");
  const db = new DatabaseSync(file);
  const store = new LocalHistoryStore(db, {
    now: () => clock,
    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  });
  onTestFinished(() => {
    try {
      db.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    file,
    store,
    advance: (ms: number) => {
      clock += ms;
      return clock;
    },
    now: () => clock,
  };
}

test("local history defaults to OFF per scope with zero message writes", () => {
  const { store } = setupStore();
  const scope = digest(["qq", "bot1", "group", "grp1"]);

  expect(store.getPolicy(scope)).toMatchObject({
    scopeKey: scope,
    retain: false,
    maxMessages: DEFAULT_MAX_MESSAGES,
    ttlMs: DEFAULT_TTL_MS,
  });

  const written = store.record({
    scopeKey: scope,
    eventId: digest(["evt1"]),
    platform: "qq",
    kind: "group",
    sender: digest(["u1"]),
    text: "hello while disabled",
    mentioned: true,
  });
  expect(written).toBe(false);
  expect(store.count()).toBe(0);
  expect(queryLocalHistory(store, { scopeKey: scope })).toEqual({
    source: "local_db",
    coverage: "partial",
    complete: false,
    messages: [],
  });
});

test("opt-in retention persists across reopen, isolates scopes, and supports limit/sinceMs", () => {
  const { file, store, now, advance } = setupStore();
  const dmScope = digest(["qq", "bot1", "private", "u1"]);
  const groupScope = digest(["qq", "bot1", "group", "g1"]);
  const topicScope = digest(["telegram", "bot2", "group", "g1", "topic42"]);

  store.setPolicy(dmScope, { retain: true, maxMessages: 200, ttlMs: DEFAULT_TTL_MS });
  store.setPolicy(groupScope, { retain: true, maxMessages: 200, ttlMs: DEFAULT_TTL_MS });
  // topicScope remains default OFF!

  const t1 = now();
  expect(
    store.record({
      scopeKey: dmScope,
      eventId: digest(["dm-1"]),
      platform: "qq",
      kind: "private",
      sender: digest(["u1"]),
      text: "dm first",
      receivedAt: t1,
    }),
  ).toBe(true);
  const t2 = advance(5000);
  expect(
    store.record({
      scopeKey: dmScope,
      eventId: digest(["dm-2"]),
      platform: "qq",
      kind: "private",
      sender: digest(["u1"]),
      text: "dm second",
      media: ["image"],
      receivedAt: t2,
    }),
  ).toBe(true);
  expect(
    store.record({
      scopeKey: groupScope,
      eventId: digest(["grp-1"]),
      platform: "qq",
      kind: "group",
      sender: digest(["u2"]),
      text: "group only message",
      mentioned: true,
      receivedAt: t2,
    }),
  ).toBe(true);
  expect(
    store.record({
      scopeKey: topicScope,
      eventId: digest(["topic-1"]),
      platform: "telegram",
      kind: "group",
      sender: digest(["u3"]),
      text: "should not be written",
      receivedAt: t2,
    }),
  ).toBe(false);

  // Strict scope isolation
  const dmRes = store.queryLocalHistory({ scopeKey: dmScope, limit: 10 });
  expect(dmRes.source).toBe("local_db");
  expect(dmRes.coverage).toBe("partial");
  expect(dmRes.complete).toBe(false);
  expect(dmRes.messages.map((m) => m.text)).toEqual(["dm first", "dm second"]);
  expect(dmRes.messages[1]?.media).toEqual(["image"]);

  const sinceRes = store.queryLocalHistory({ scopeKey: dmScope, sinceMs: t2 });
  expect(sinceRes.messages.map((m) => m.text)).toEqual(["dm second"]);

  const limitRes = store.queryLocalHistory({ scopeKey: dmScope, limit: 1 });
  expect(limitRes.messages.map((m) => m.text)).toEqual(["dm second"]);

  const grpRes = store.queryLocalHistory({ scopeKey: groupScope });
  expect(grpRes.messages.map((m) => m.text)).toEqual(["group only message"]);

  expect(store.queryLocalHistory({ scopeKey: topicScope }).messages).toEqual([]);

  // Reopen the SQLite file to verify durable persistence (using same clock so TTL is deterministic)
  const reopenedDb = new DatabaseSync(file);
  try {
    const reopened = new LocalHistoryStore(reopenedDb, {
      now,
      transaction(fn) {
        reopenedDb.exec("BEGIN IMMEDIATE");
        try {
          const res = fn();
          reopenedDb.exec("COMMIT");
          return res;
        } catch (err) {
          reopenedDb.exec("ROLLBACK");
          throw err;
        }
      },
    });
    expect(reopened.queryLocalHistory({ scopeKey: dmScope }).messages).toHaveLength(2);
    expect(reopened.queryLocalHistory({ scopeKey: groupScope }).messages).toHaveLength(1);
  } finally {
    reopenedDb.close();
  }
});

test("enforces maxMessages bounds, automatic max/TTL pruning, and rejects control codes or raw secrets", () => {
  const { store, now, advance } = setupStore();
  const scope = digest(["wechat", "bot1", "group", "room"]);

  expect(() => store.setPolicy(scope, { retain: true, maxMessages: 0 })).toThrow("invalid_max_messages");
  expect(() =>
    store.setPolicy(scope, { retain: true, maxMessages: MAX_MESSAGES_LIMIT + 1 }),
  ).toThrow("invalid_max_messages");

  store.setPolicy(scope, { retain: true, maxMessages: 3, ttlMs: 120_000 });

  // Control commands and raw secrets MUST NOT be persisted
  const forbidden = [
    { text: "/pair " + "a".repeat(24) },
    { text: "/confirm " + "b".repeat(24) },
    { text: "联接码 " + "c".repeat(24) },
    { text: "normal text", control: { op: "pair", proof: "d".repeat(64) } },
    { text: "Authorization: Bearer " + "x".repeat(32) },
    { text: "my key is sk-1234567890abcdefghijklmno" },
    { text: "appSecret=superSecretValue123456" },
    { text: "-----BEGIN PRIVATE KEY-----\nMIIE..." },
  ];
  for (const [i, item] of forbidden.entries()) {
    expect(
      store.record({
        scopeKey: scope,
        eventId: digest(["forbidden", i]),
        platform: "qq",
        kind: "group",
        sender: digest(["u"]),
        text: item.text,
        control: item.control,
        receivedAt: now(),
      }),
    ).toBe(false);
  }
  expect(store.count(scope)).toBe(0);

  // Max messages pruning keeps only the newest 3
  for (let i = 1; i <= 5; i++) {
    expect(
      store.record({
        scopeKey: scope,
        eventId: digest(["msg", i]),
        platform: "qq",
        kind: "group",
        sender: digest(["u"]),
        text: "msg-" + i,
        receivedAt: advance(1000),
      }),
    ).toBe(true);
  }
  expect(store.count(scope)).toBe(3);
  expect(store.queryLocalHistory({ scopeKey: scope }).messages.map((m) => m.text)).toEqual([
    "msg-3",
    "msg-4",
    "msg-5",
  ]);

  // TTL pruning expires old messages automatically
  advance(125_000);
  expect(store.queryLocalHistory({ scopeKey: scope }).messages).toEqual([]);
  expect(store.count(scope)).toBe(0);
});

test("Hooks.remove purges local history on unlink, and /v4/hook control APIs enforce admin auth", async () => {
  const db = new Hooks(":memory:", "proj1");
  const channelA = { bot: "bot1", peer: "grpA", kind: "group" as const, platform: "qq", topic: null };
  const channelB = { bot: "bot1", peer: "grpB", kind: "group" as const, platform: "qq", topic: null };
  const keyA = scopeIdentity(channelA).key;
  const keyB = scopeIdentity(channelB).key;

  const hA = db.set({
    name: "grpA",
    session: "sessA",
    scope: "qq/grpA",
    key: keyA,
    kind: "group",
    on: "mention",
    back: "none",
    observe: false,
  });
  db.set({
    name: "grpB",
    session: "sessB",
    scope: "qq/grpB",
    key: keyB,
    kind: "group",
    on: "mention",
    back: "none",
    observe: false,
  });

  const m = new Manager(
    db,
    { port: 1, projectId: "proj1", agentId: "agent1", workspace: "." },
    async () => {
      throw Error("unexpected_session");
    },
    async () => {
      throw Error("unexpected_world");
    },
  );
  const worker = new Worker(m, async () => {
    throw Error("unexpected_task");
  });

  const admin = "a".repeat(48);
  const agent = "b".repeat(48);
  const observer = "c".repeat(48);
  const srv = controls(worker, admin, { sessA: observer }, agent, true);
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as { port: number }).port;

  try {
    // Non-admin tokens are denied on /v4/hook history endpoints
    for (const badToken of [agent, observer]) {
      const res = await fetch(`http://127.0.0.1:${port}/v4/hook`, {
        method: "POST",
        headers: { authorization: "Bearer " + badToken, "content-type": "application/json" },
        body: JSON.stringify({ op: "history.query", scopeKey: keyA }),
      });
      expect(res.status).toBe(403);
    }

    // Opt-in via /v4/hook control API
    const policyA = await request(
      { op: "history.policy.set", scopeKey: keyA, retain: true, maxMessages: 50 },
      port,
      admin,
    );
    expect(policyA).toMatchObject({ scopeKey: keyA, retain: true, maxMessages: 50 });
    await request({ op: "history.policy.set", scopeKey: keyB, retain: true }, port, admin);

    db.history.record({
      scopeKey: keyA,
      eventId: digest(["a1"]),
      platform: "qq",
      kind: "group",
      sender: digest(["u1"]),
      text: "alpha message",
    });
    db.history.record({
      scopeKey: keyB,
      eventId: digest(["b1"]),
      platform: "qq",
      kind: "group",
      sender: digest(["u2"]),
      text: "beta message",
    });

    const queriedA = (await request({ op: "history.query", scopeKey: keyA }, port, admin)) as {
      source: string;
      coverage: string;
      complete: boolean;
      messages: Array<{ text: string }>;
    };
    expect(queriedA.source).toBe("local_db");
    expect(queriedA.coverage).toBe("partial");
    expect(queriedA.complete).toBe(false);
    expect(queriedA.messages.map((x) => x.text)).toEqual(["alpha message"]);

    // Unlinking grpA immediately purges grpA's local history and resets its policy,
    // without touching grpB!
    db.remove(hA.name, hA.version);
    expect(db.history.count(keyA)).toBe(0);
    expect(db.history.getPolicy(keyA).retain).toBe(false);
    expect(db.history.count(keyB)).toBe(1);

    // Explicit purge via control API clears grpB
    const purgedB = await request({ op: "history.purge", scopeKey: keyB }, port, admin);
    expect(purgedB).toEqual({ purged: 1 });
    expect(purgeLocalHistory(db.history, keyB)).toEqual({ purged: 0 });
  } finally {
    srv.close();
    srv.closeAllConnections();
    db.close();
  }
});

test("Worker records admitted messages only when opted in and skips control commands", async () => {
  const db = new Hooks(":memory:", "proj_worker");
  const channel = { bot: "bot1", peer: "grpW", kind: "group" as const, platform: "qq", topic: null };
  const key = scopeIdentity(channel).key;
  db.set({
    name: "grpW",
    session: "sessW",
    scope: "qq/grpW",
    key,
    kind: "group",
    on: "mention",
    back: "none",
    observe: false,
  });

  const pending: Array<Record<string, unknown>> = [];
  let subName = "";
  let consumerName = "";
  let seq = 0;

  function enqueue(text: string, control?: { op: "pair" | "confirm"; proof: string }) {
    const messageId = "m_" + ++seq;
    const eventId = digest(["message.created", key, messageId]);
    const deliveryId = digest([consumerName, subName, eventId]);
    pending.push({
      subscription: subName,
      consumer: consumerName,
      deliveryId,
      cursor: { epoch: "ep1", seq },
      replyAvailable: false,
      ...(control ? { control } : {}),
      event: {
        version: 1,
        type: "message.created",
        channel,
        key,
        messageId,
        eventId,
        sender: digest(["u_worker"]),
        self: false,
        mentioned: true,
        original: true,
        text,
      },
    });
  }

  const m = new Manager(
    db,
    { port: 1, projectId: "proj_worker", agentId: "agent1", workspace: "." },
    async () => {
      throw Error("unexpected_session");
    },
    async (op, params) => {
      if (op === "ls") {
        return { key, channel, exclusive: true, events: ["mention"], on: "qq/grpW" };
      }
      if (op === "subscriptions.create") {
        subName = String((params as { subscription: string }).subscription);
        consumerName = String((params as { consumer: string }).consumer);
        return { ...(params as object), key, cursor: { epoch: "ep1", seq: 0 } };
      }
      if (op === "inbox.pending") return [...pending];
      if (op === "inbox.ack") {
        const id = (params as { deliveryId: string }).deliveryId;
        const idx = pending.findIndex((p) => p.deliveryId === id);
        if (idx >= 0) pending.splice(idx, 1);
        return { ok: true };
      }
      return { ok: true };
    },
  );
  const worker = new Worker(m, async ({ sessionId }) => ({ sessionId: sessionId ?? "sessW", text: "ok" }));

  try {
    // Prime subscription
    await worker.tick();

    // 1. Default OFF: message processed, zero local history rows written
    enqueue("before opt in");
    await worker.tick();
    await worker.drain();
    expect(db.history.count(key)).toBe(0);

    // 2. Opt in: normal message recorded, control command skipped
    db.history.setPolicy(key, { retain: true, maxMessages: 20 });
    enqueue("", { op: "pair", proof: "a".repeat(64) });
    await worker.tick();
    await worker.drain();
    expect(db.history.count(key)).toBe(0);

    enqueue("after opt in");
    await worker.tick();
    await worker.drain();
    const result = db.history.queryLocalHistory({ scopeKey: key });
    expect(result.source).toBe("local_db");
    expect(result.coverage).toBe("partial");
    expect(result.complete).toBe(false);
    expect(result.messages.map((item) => item.text)).toEqual(["after opt in"]);
  } finally {
    db.close();
  }
});
