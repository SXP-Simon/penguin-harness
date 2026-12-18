// From a joint installation:
// node --import tsx plugins/world-receiver/test/delegated-smoke.mjs <world> <penguin> --offline
// Only the QQ gateway and the Chat Completions endpoint are simulated.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentLab } from "./agent-lab.mjs";
import { delegatedModel, body, report, share } from "./delegated-model.mjs";
import { until } from "./hook-host.mjs";
import { host } from "./qq-host.mjs";

const [world, trigger, mode] = process.argv.slice(2);
assert.ok(world && trigger && mode === "--offline" && process.argv.length === 5, "offline only");
const load = (file) => import(pathToFileURL(resolve(world, "src", file)).href);
const { digest } = await load("event.mjs");
const { qqPeer } = await load("qq-receiver.mjs");
const appId = "12345";
const channels = ["a", "b", "dm"].map((name) => {
  const kind = name === "dm" ? "private" : "group";
  return {
    name,
    kind,
    peer: qqPeer(appId, kind, name),
    reply: { subscription: name, consumer: "penguin" },
    ...(kind === "group" ? { autoSession: true, receive: name === "b" ? "all" : "mention" } : {}),
    ...(name === "b" ? { send: true, sendMedia: true } : {}),
  };
});
const qq = { appId, alias: "qq1", channels };
const ref = ({ name, version }) => ({ name, version });
const sender = (room) => (room === "dm" ? room : "member");

async function exercise({ hook, chat, history }, receiver, check) {
  let wire;
  const connection = await receiver.open(appId, async (events) => {
    wire = events;
    return { close() {} };
  });
  const replies = new Map();
  const media = [];
  const list = async () => {
    const rows = await hook({ op: "ls", status: true });
    assert.equal(new Set(rows.map((h) => h.scope)).size, rows.length);
    return Object.fromEntries(rows.map((h) => [h.scope.split("/")[1], h]));
  };
  const wait = (label, ready) =>
    until(async () => {
      check();
      const rows = await list();
      const failed = Object.values(rows).some(
        (r) => r.activity.counts.task_failed || r.activity.counts.task_timeout,
      );
      assert.ok(!failed, "failed task in " + label);
      return (await ready(rows)) && rows;
    }).catch((e) => {
      if (e.message === "hook_timeout") throw Error("timeout in " + label);
      throw e;
    });
  function send(room, id, content) {
    const event = {
      kind: room === "dm" ? "c2c" : "group",
      openid: room,
      senderOpenid: sender(room),
      messageId: id,
      original: true,
      ...(room === "b" ? { full: true, mentioned: true } : {}),
      content,
    };
    assert.ok(wire.owns(event));
    wire.onOwned(event, async (text) => {
      const key = room + "/" + id;
      const messages = replies.get(key) ?? [];
      messages.push(text.trim());
      replies.set(key, messages);
    });
  }
  async function pair(source, room, role, targets) {
    const expected = digest([source.key, sender(room)]);
    const issued = await hook({
      op: "identity.begin",
      ...ref(source),
      role,
      ...(targets ? { targets: targets.map(ref) } : { sender: expected }),
    });
    assert.ok(/^[a-f0-9]{24}$/.test(issued.code));
    send(room, "pair-" + role, "/pair " + issued.code);
    await wait("pair " + role, async () => {
      const pending = await hook({ op: "identity.pending" });
      const match = pending.find((p) => p.id === issued.id);
      if (!match?.sender) return false;
      assert.ok(match.sender === expected && match.name === source.name && match.role === role);
      assert.deepEqual(match.targets.sort(), (targets ?? [source]).map((h) => h.name).sort());
      return true;
    });
    const grant = await hook({ op: "identity.confirm", id: issued.id, sender: expected });
    assert.ok(grant.role === role && grant.name === source.name && grant.sender === expected);
  }
  async function trace(session, turns, names = []) {
    const log = await history(session);
    const count = (type) => log.filter((m) => m.payload?.type === type).length;
    assert.equal(count("task_begin"), turns);
    assert.equal(count("task_end"), turns);
    assert.deepEqual(
      log.filter((m) => m.payload?.type === "tool_call").map((m) => m.payload.name),
      names.map((n) => "mcp__world__" + n),
    );
    assert.equal(count("tool_call_output"), names.length);
    assert.deepEqual(
      log.filter((m) => m.payload?.type === "approval_decision").map((m) => m.payload.decision),
      names.map(() => "allow"),
    );
    assert.ok(
      !log.some((m) => m.payload?.role === "user" && /\/(pair|confirm) /.test(m.payload.text)),
    );
  }
  try {
    wire.onReady();
    wire.onAccess({
      async permissions(kind, id) {
        return { allow: kind === "group" && id === "b" };
      },
      async sendProactive() {
        throw Error("unexpected proactive text");
      },
      async prepareMedia(kind, id, file, live) {
        assert.ok(live() && kind === "group" && id === "b" && file.kind === "file");
        assert.ok(file.name === "report.txt" && Buffer.from(file.data).equals(Buffer.from(body)));
        media.push("registered");
        return async (current) => {
          assert.ok(current());
          media.push("sent");
        };
      },
    });
    const plan = await hook({ op: "account.ls", account: "qq1" });
    assert.deepEqual(plan.scopes.map((h) => h.scope).sort(), ["qq1/a", "qq1/b"]);
    await hook({
      op: "account.set",
      account: "qq1",
      name: "qq1",
      agent: plan.agent,
      selection: plan.selection,
      back: "origin",
    });
    assert.deepEqual(await list(), {});
    await hook({
      op: "set",
      name: "private",
      session: chat,
      scope: "qq1/dm",
      on: "message",
      back: "origin",
    });
    send("a", "same", "只回复 A01");
    send("b", "same", "只回复 B01");
    send("dm", "same", "只回复 D01");
    const first = await wait("automatic sessions", ({ a, b, dm }) =>
      [a, b, dm].every((h) => h?.activity.counts.replied === 1),
    );
    assert.ok(first.a.managedBy && first.b.managedBy && first.dm.session === chat);
    assert.equal(new Set([first.a.session, first.b.session, chat]).size, 3);
    console.log("PASS: same upstream id, two automatic group Sessions and a separate DM");

    await pair(first.dm, "dm", "steward", [first.a, first.b]);
    send("dm", "proposal", share);
    const pending = await wait("trusted proposal", () => replies.has("dm/proposal"));
    const [summary] = replies.get("dm/proposal");
    const code = /\/confirm ([a-f0-9]{24})\b/.exec(summary)?.[1];
    assert.ok(code && !summary.includes("UNTRUSTED_PROPOSAL_TEXT"));
    for (const value of ["qq1/a", "qq1/b", "共用一个新会话", "保留历史"])
      assert.ok(summary.includes(value));
    for (const name of ["a", "b", "dm"]) assert.ok(pending[name].session === first[name].session);
    await trace(chat, 2, ["list_bindings", "propose_bindings"]);
    const checkSecret = async () =>
      assert.ok(!JSON.stringify(await history(chat)).includes(code), "private code in session");
    await checkSecret();
    send("dm", "confirm", "/confirm " + code);
    const shared = await wait("private confirmation", ({ a, b }) => a.session === b.session);
    await checkSecret();
    const session = shared.a.session;
    assert.ok(![first.a.session, first.b.session, chat].includes(session));
    assert.ok(shared.dm.session === chat && shared.dm.version === first.dm.version);
    for (const room of ["a", "b"]) assert.equal(shared[room].version, first[room].version + 1);
    await trace(session, 0);
    console.log(
      "PASS: owner verified pairing, two native MCP calls, trusted preview and explicit DM confirmation",
    );

    send("a", "shared", "只回复 A02");
    send("b", "shared", "只回复 B02");
    await wait("shared replies", () => replies.has("a/shared") && replies.has("b/shared"));
    await trace(session, 2);
    await pair(shared.a, "a", "operator");
    send("a", "rotate", "/new");
    const split = await wait("single group rotation", ({ a }) => a.session !== session);
    assert.ok(split.b.session === session && split.dm.session === chat);
    assert.equal(split.a.version, shared.a.version + 1);
    assert.equal(split.b.version, shared.b.version);
    await trace(split.a.session, 0);
    send("a", "after", "只回复 A03");
    await wait("new group reply", () => replies.has("a/after"));
    console.log("PASS: shared Session answered each origin and verified /new moved only group A");

    await pair(split.b, "b", "reporter");
    const completed = (await list()).b.activity.counts.task_completed ?? 0;
    send("b", "report", report);
    await wait("report delivery", ({ b }) => b.activity.counts.task_completed === completed + 1);
    // Wait for a later event on this same subscription. A premature snapshot
    // at task_completed could miss a second, unwanted automatic text reply.
    send("b", "after", "只回复 B03");
    await wait("post-report reply", () => replies.has("b/after"));
    assert.deepEqual(media, ["registered", "sent"]);
    await trace(session, 4, ["create_report", "send_artifact"]);
    await trace(chat, 2, ["list_bindings", "propose_bindings"]);
    for (const hook of [first.a, first.b, split.a]) await trace(hook.session, 1);
    // The review includes a transient private confirmation code. Never
    // print it in an assertion diff, even on failure.
    assert.equal(replies.get("dm/proposal").length, 1);
    replies.delete("dm/proposal");
    const expected = {
      "a/same": ["A01"],
      "b/same": ["B01"],
      "dm/same": ["D01"],
      "a/shared": ["A02"],
      "b/shared": ["B02"],
      "a/after": ["A03"],
      "b/after": ["B03"],
    };
    assert.deepEqual([...replies.keys()].sort(), Object.keys(expected).sort());
    for (const [key, [text]] of Object.entries(expected)) {
      const received = replies.get(key);
      assert.ok(received.length === 1 && received[0] === text, "unexpected reply for " + key);
    }
  } finally {
    connection.close();
  }
}

await delegatedModel((options, check) =>
  agentLab(
    world,
    trigger,
    (lab) => host(world, qq, ({ receiver }) => exercise(lab, receiver, check)),
    { ...options, delegated: true, pairedServer: true },
  ),
);
console.log("PASS: report bytes verified at group B, one mock upload and no second delivery");
