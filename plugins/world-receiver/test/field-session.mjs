// Disposable Penguin lab. The caller owns the QQ connection, the operator
// prompt and all credentials. Never load a saved profile or synthesize a reply.
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { body, delegatedModel, report, share } from "./delegated-model.mjs";
import { fieldModel, sample } from "./field-model.mjs";
import { qqFieldWire } from "./qq-field-wire.mjs";

const rooms = ["a", "b", "dm"];
const ref = ({ name, version }) => ({ name, version });
const safeId = (s) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
function check(ok) {
  if (!ok) throw Error("field_check_failed");
}

export function fieldTargets(targets) {
  const result = {};
  for (const room of rooms) {
    const { openid, senderOpenid } = targets[room];
    check(safeId(openid) && safeId(senderOpenid));
    if (room === "dm") check(openid === senderOpenid);
    result[room] = { kind: room === "dm" ? "c2c" : "group", openid, senderOpenid };
  }
  check(result.a.openid !== result.b.openid);
  return result;
}

// The bundled QQ transport validates the business status and message ID for
// guarded replies. A pre-guard implementation must never pass field evidence.
export async function fieldReply(client, args, live) {
  check(live());
  let checked = false;
  await client.sendMessage({
    ...args,
    replyValid() {
      if (checked || !live()) return false;
      checked = true;
      return true;
    },
  });
  check(checked && live());
}

export function fieldPreview(first) {
  // Both the binding list and proposal use the store's name ordering.
  const groups = [first.a, first.b].sort((a, b) => (a.name < b.name ? -1 : 1));
  return [
    "以下群将共用一个新会话，后续对话可跨群影响回答。",
    ...groups.map(
      (g, i) => g.name + "（" + g.scope + "，版本 " + g.version + "，当前会话 " + (i + 1) + "）",
    ),
    "只变更以上群。旧会话保留历史，历史不会转入新会话。",
    "请在 5 分钟内于本私聊直接发送 /confirm ",
  ].join("\n");
}

export function plainMatch(event, expected, label) {
  return (
    event?.kind === "group" &&
    event.full === true &&
    event.mentioned === false &&
    event.openid === expected.openid &&
    event.senderOpenid === expected.senderOpenid &&
    typeof event.messageId === "string" &&
    !!event.messageId.trim() &&
    event.messageId.length <= 1024 &&
    event.content === label &&
    Object.keys(event).every((k) =>
      ["kind", "openid", "senderOpenid", "messageId", "content", "full", "mentioned"].includes(k),
    )
  );
}

// The sender UI and the gateway can complete in either order. Only the
// operator's positive acknowledgement permits the first matching delivery.
export function fieldStep(mode) {
  let posted = false,
    candidate;
  return {
    confirm(result) {
      check(mode === "mock" || result?.posted === true);
      posted = true;
    },
    offer(deliver) {
      candidate ??= deliver;
    },
    async dispatch() {
      if (!posted || !candidate) return;
      const deliver = candidate;
      candidate = undefined;
      await deliver();
    },
  };
}

export async function observePlain(call, deliver, label) {
  // Acquire the short lease after posting. A manual step can take longer
  // than a lease and no later group commands belong in this queue.
  const spec = await call("subscriptions.create", {
    on: "qq1/b",
    match: "message",
    subscription: "field",
    consumer: "passive",
    lease: randomUUID(),
  });
  try {
    deliver();
    const pending = await call("inbox.pending", spec);
    check(pending.length === 1);
    const [item] = pending;
    check(
      item.event.mentioned === false && item.event.text === label && item.replyAvailable === false,
    );
    const ack = await call("inbox.ack", { ...spec, deliveryId: item.deliveryId });
    check(ack.acknowledged === item.deliveryId);
  } finally {
    await call("subscriptions.release", spec);
  }
}

export function checkRotation(first, shared, split, study) {
  const used = new Set([study, ...rooms.map((room) => first[room].session), shared.a.session]);
  check(split.a.session && !used.has(split.a.session));
  check(split.a.version === shared.a.version + 1 && split.a.activity.counts.rotated === 1);
  for (const room of ["b", "dm"])
    check(
      split[room].session === shared[room].session && split[room].version === shared[room].version,
    );
}

async function trace(history, session, turns, tools = []) {
  const log = (await history(session)).map((row) => row.payload);
  const of = (type) => log.filter((m) => m?.type === type);
  check(of("task_begin").length === turns && of("task_end").length === turns);
  check(of("tool_call").length === tools.length && of("tool_call_output").length === tools.length);
  check(of("tool_call").every((m, i) => m.name === "mcp__world__" + tools[i]));
  const approvals = of("approval_decision");
  check(approvals.length === tools.length && approvals.every((m) => m.decision === "allow"));
  check(!log.some((m) => m?.role === "user" && /\/(?:pair|confirm) /.test(m.text)));
}

export function workerFailure(counts) {
  return [
    "task_failed",
    "task_timeout",
    "reply_unconfirmed",
    "reply_check_failed",
    "incomplete_task",
    "input_expired",
    "completed_without_reply",
    "reply_not_available",
    "unsafe_session",
    "session_busy",
  ].find((reason) => counts[reason] > 0);
}

export async function fieldSession({
  world,
  trigger,
  appId,
  targets,
  client,
  dial,
  op,
  mode,
  provider,
  plain = false,
  progress = () => {},
  signal,
}) {
  check((mode === "mock" || mode === "live") && safeId(appId));
  check(typeof plain === "boolean" && typeof op === "function" && typeof dial === "function");
  check(
    !signal?.aborted &&
      ["permissions", "prepareMedia", "sendMessage"].every(
        (k) => typeof client?.[k] === "function",
      ),
  );
  const endpoints = fieldTargets(targets);
  const load = (root, file) => import(pathToFileURL(resolve(root, file)).href);
  const { negotiate } = await load(world, "src/protocol.mjs");
  negotiate({
    major: 1,
    required: [
      "inbox.controls",
      "inbox.lease",
      "accounts.autoSession",
      "origin.reply",
      "qq.permissions",
      "qq.media",
    ],
  });
  const { digest } = await load(world, "src/event.mjs");
  const { qqPeer } = await load(world, "src/qq-receiver.mjs");
  const labRoot = resolve(trigger, "plugins/world-receiver/test");
  const { agentLab } = await load(labRoot, "agent-lab.mjs");
  const { host } = await load(labRoot, "qq-host.mjs");
  const channels = rooms.map((name) => {
    const kind = name === "dm" ? "private" : "group";
    return {
      name,
      kind,
      peer: qqPeer(appId, kind, endpoints[name].openid),
      reply: { subscription: name, consumer: "penguin" },
      ...(kind === "group" && { autoSession: true, receive: name === "b" ? "all" : "mention" }),
      ...(name === "b" && { send: true, sendMedia: true }),
    };
  });
  const source = provider === undefined ? body : sample;
  const sha256 = createHash("sha256").update(source).digest("hex");
  const stats = {
    mode,
    model: provider === undefined ? "loopback" : "provider",
    plain,
    controls: {},
    steps: 0,
    replies: 0,
    queries: 0,
    uploads: 0,
    files: 0,
    sha256,
  };
  let step = "start",
    failure;
  async function run(
    { hook, chat, study, history, packageVersion },
    { receiver, call },
    modelCheck,
  ) {
    if (packageVersion) stats.packageVersion = packageVersion;
    let wire,
      active,
      ready = false;
    const fail = (reason) => {
      failure ??= reason;
    };
    const current = () =>
      ready && active && !failure && !signal?.aborted && Date.now() < active.end;
    const wait = async (test, end = Date.now() + 45000) => {
      for (;;) {
        if (signal?.aborted) fail("cancelled");
        if (Date.now() >= end) fail("timeout");
        if (failure) throw Error(failure);
        modelCheck();
        if (await test()) return;
        await delay(200);
      }
    };
    const limited = {
      async sendMessage(args) {
        try {
          check(current() && active.reply && !active.sent);
          const turn = active;
          await fieldReply(client, args, () => active === turn && current());
          active.sent = true;
          stats.replies++;
        } catch {
          fail("reply_unconfirmed");
          throw Error("send_unconfirmed");
        }
      },
      async permissions(kind, id) {
        stats.queries++;
        return client.permissions(kind, id);
      },
      async prepareMedia(kind, id, file, live) {
        check(current() && step === "report" && active.seen && !stats.uploads && live());
        check(file.data.equals(Buffer.from(source)));
        stats.uploads++;
        const commit = await client.prepareMedia(kind, id, file, () => current() && live());
        return async (fresh) => {
          check(current() && step === "report" && fresh() && !stats.files);
          await commit(() => current() && fresh());
          stats.files++;
        };
      },
    };
    const connection = await receiver.open(appId, async (observer) => {
      wire = qqFieldWire({
        observer: {
          ...observer,
          onOwned(event, reply) {
            active.seen = true;
            observer.onOwned(event, reply);
          },
        },
        client: limited,
        targets: Object.values(endpoints).map(({ kind, openid, senderOpenid }) => ({
          kind,
          openid,
          senders: [senderOpenid],
        })),
        media: [{ ...endpoints.b, type: "file", name: "report.txt", sha256 }],
      });
      const handlers = wire.handlers;
      const link = await dial({
        ...handlers,
        onReady() {
          if (ready || failure) return fail("reconnected");
          handlers.onReady();
          ready = true;
        },
        onError() {
          fail("interrupted");
          handlers.onError();
        },
        receivesGroup(id, mentioned) {
          // For a single negative control, inspect the normalized full
          // dispatch without widening the receiver's admission policy.
          if (
            current() &&
            active.plain &&
            mentioned === false &&
            endpoints[active.room].openid === id
          )
            return true;
          return handlers.receivesGroup(id, mentioned);
        },
        onMessage(event) {
          if (!current() || active.seen || Date.now() >= active.observeUntil) {
            wire.firstDelivery(event);
            return;
          }
          if (!active.plain) return active.gate.offer(wire.capture(event));
          const { room } = active;
          const expected = endpoints[room];
          if (!wire.firstDelivery(event) || !plainMatch(event, expected, step)) return;
          const input = Object.freeze({ ...event });
          active.gate.offer(async () => {
            const admitted = observer.receivesGroup(input.openid, false);
            if (admitted !== (room === "b")) return fail("receive_scope");
            if (admitted)
              await observePlain(
                call,
                () => {
                  check(current() && observer.receivesGroup(input.openid, false));
                  observer.onMessage(input);
                },
                step,
              );
            active.seen = true;
          });
        },
      });
      return {
        close() {
          ready = false;
          wire.close();
          link.close();
        },
      };
    });
    const list = async () => {
      const rows = await hook({ op: "ls", status: true });
      const result = {};
      for (const row of rows) {
        const room = rooms.find((r) => row.scope === "qq1/" + r);
        check(room && !result[room]);
        const reason = workerFailure(row.activity.counts);
        if (reason) fail(reason);
        result[room] = row;
      }
      return result;
    };
    async function ask(room, label, text, reply, done, passive = false) {
      step = label;
      check(!active && !failure && !signal?.aborted);
      if (!passive) wire.allow({ ...endpoints[room], text, reply });
      const end = Date.now() + (mode === "live" ? 240000 : 45000);
      progress({ step, state: "waiting" });
      const turn = (active = {
        room,
        plain: passive,
        reply: !!reply,
        end,
        observeUntil: Infinity,
        gate: fieldStep(mode),
      });
      Promise.resolve(op({ room, step, text, mention: room !== "dm" && !passive }))
        .then((result) => {
          if (active !== turn || !current()) return;
          turn.gate.confirm(result);
          if (passive && mode === "live")
            turn.observeUntil = Date.now() + (room === "a" ? 6000 : 20000);
        })
        .catch(() => fail("operator"));
      let snapshot;
      await wait(async () => {
        await turn.gate.dispatch();
        if (!active.seen && Date.now() >= active.observeUntil) return true;
        if (!active.seen) return false;
        snapshot = await list();
        return (!reply || active.sent) && (await done(snapshot));
      }, end);
      check(current());
      const state = !passive
        ? "verified"
        : !active.seen
          ? "not_observed"
          : room === "a"
            ? "filtered"
            : "observed";
      if (passive) stats.controls[label] = state;
      active = undefined;
      stats.steps++;
      progress({ step, state });
      if (state === "not_observed" && room === "b") throw Error("missing_control");
      return snapshot;
    }
    async function echo(room, label) {
      const before = (await list())[room]?.activity.counts.replied ?? 0;
      return ask(
        room,
        label,
        "只回复 " + label,
        label,
        (r) => r[room]?.activity.counts.replied === before + 1,
      );
    }
    async function contrast(room, label) {
      if (!plain) return;
      await ask(room, label, label, undefined, () => true, true);
    }
    async function pair(room, row, role, groups) {
      step = role;
      const sender = digest([row.key, endpoints[room].senderOpenid]);
      const issued = await hook({
        op: "identity.begin",
        ...ref(row),
        role,
        sender,
        ...(groups && { targets: groups.map(ref) }),
      });
      check(/^[a-f0-9]{24}$/.test(issued.code));
      await ask(room, role, "/pair " + issued.code, undefined, async () => {
        const pending = (await hook({ op: "identity.pending" })).find((p) => p.id === issued.id);
        if (!pending?.sender) return false;
        check(pending.sender === sender && pending.role === role && pending.name === row.name);
        const names = (groups ?? [row]).map((h) => h.name);
        check(
          pending.targets.length === names.length &&
            names.every((n) => pending.targets.includes(n)),
        );
        const grant = await hook({ op: "identity.confirm", id: issued.id, sender });
        check(grant.role === role && grant.name === row.name && grant.sender === sender);
        return true;
      });
    }
    try {
      await wait(() => ready);
      const plan = await hook({ op: "account.ls", account: "qq1" });
      check(
        plan.scopes
          .map((s) => s.scope)
          .sort()
          .join() === "qq1/a,qq1/b",
      );
      await hook({
        op: "account.set",
        account: "qq1",
        name: "qq1",
        agent: plan.agent,
        selection: plan.selection,
        back: "origin",
      });
      check(!Object.keys(await list()).length);
      await hook({
        op: "set",
        name: "private",
        session: chat,
        scope: "qq1/dm",
        on: "message",
        back: "origin",
      });
      await echo("a", "A01");
      await contrast("a", "A00");
      await echo("b", "B01");
      await contrast("b", "B00");
      const first = await echo("dm", "D01");
      check(first.a.managedBy && first.b.managedBy && first.dm.session === chat);
      check(new Set([first.a.session, first.b.session, chat]).size === 3);
      await pair("dm", first.dm, "steward", [first.a, first.b]);
      let code;
      const pending = await ask(
        "dm",
        "share",
        share,
        {
          confirmPrefix: fieldPreview(first),
          onConfirm(value) {
            code = value;
          },
        },
        ({ dm }) => code && dm.activity.counts.replied === 2,
      );
      check(rooms.every((r) => first[r].session === pending[r].session));
      const shared = await ask(
        "dm",
        "confirm",
        "/confirm " + code,
        undefined,
        ({ a, b }) => a.session === b.session,
      );
      code = undefined;
      const joint = shared.a.session;
      check(![first.a.session, first.b.session, chat, study].includes(joint));
      check(shared.dm.session === chat && shared.dm.version === first.dm.version);
      for (const room of ["a", "b"]) check(shared[room].version === first[room].version + 1);
      await trace(history, joint, 0);
      await echo("a", "A02");
      await echo("b", "B02");
      await pair("a", shared.a, "operator");
      const split = await ask("a", "new", "/new", undefined, (rows) => {
        if (rows.a.session === joint) return false;
        checkRotation(first, shared, rows, study);
        return true;
      });
      await trace(history, split.a.session, 0);
      await echo("a", "A03");
      await pair("b", split.b, "reporter");
      const before = (await list()).b.activity.counts.task_completed ?? 0;
      await ask(
        "b",
        "report",
        report,
        undefined,
        ({ b }) => stats.files === 1 && b.activity.counts.task_completed === before + 1,
      );
      await echo("b", "B03");
      for (const h of [first.a, first.b, split.a]) await trace(history, h.session, 1);
      await trace(history, joint, 4, ["create_report", "send_artifact"]);
      await trace(history, chat, 2, ["list_bindings", "propose_bindings"]);
      check(stats.replies === 8 && stats.queries >= 2 && stats.uploads === 1 && stats.files === 1);
    } finally {
      active = undefined;
      connection.close();
    }
  }
  try {
    const exercise = (options, modelCheck) =>
      agentLab(
        world,
        trigger,
        (lab) => host(world, { appId, alias: "qq1", channels }, (ctx) => run(lab, ctx, modelCheck)),
        { ...options, delegated: true, pairedServer: true },
      );
    if (provider === undefined) await delegatedModel(exercise);
    else
      stats.usage = await fieldModel(
        { ...provider, interactive: mode === "live", signal, progress },
        exercise,
      );
    return { ...stats, sessions: 5, tasks: 9, toolCalls: 4 };
  } catch {
    progress({ step, state: "failed", reason: failure ?? "check" });
    throw Error("field_session_failed_" + step);
  }
}

// Explicit in-memory replay using QQ's normalizer. No live adapter, target or
// operator callback can be passed into this entry point.
export async function mockFieldSession({ world, trigger, progress, signal }) {
  return simulatedPlatform({ world, trigger, progress, signal });
}

// Explicitly opt in to a configured model. Targets and uploads remain local.
export async function providerReplay({ world, trigger, provider, progress, signal }) {
  check(provider && typeof provider === "object");
  return simulatedPlatform({ world, trigger, provider, progress, signal });
}

async function simulatedPlatform({ world, trigger, provider, progress, signal }) {
  const { normalizeDispatch } = await import(
    pathToFileURL(resolve(trigger, "library/messaging/dist/qq-api.js")).href
  );
  const targets = {
    a: { openid: "one", senderOpenid: "first" },
    b: { openid: "two", senderOpenid: "second" },
    dm: { openid: "one", senderOpenid: "one" },
  };
  let gateway,
    serial = 0,
    waiting;
  const client = {
    async sendMessage({ kind, openid, msgId, msgSeq, content, replyValid }) {
      check(replyValid());
      check(waiting && waiting.id === msgId && msgSeq === 1);
      check(kind === waiting.kind && openid === waiting.idOfChat);
      if (waiting.step === "share") check(/\/confirm [0-9a-f]{24}$/.test(content));
      else check(content === waiting.step);
      waiting = undefined;
    },
    async permissions(kind, id) {
      return { allow: kind === "group" && id === targets.b.openid };
    },
    async prepareMedia(kind, id, file, live) {
      check(kind === "group" && id === targets.b.openid && live());
      check(
        file.name === "report.txt" &&
          file.kind === "file" &&
          file.data.equals(Buffer.from(provider === undefined ? body : sample)),
      );
      return async (fresh) => check(fresh());
    },
  };
  return fieldSession({
    world,
    trigger,
    appId: "12345",
    targets,
    mode: "mock",
    provider,
    plain: true,
    progress,
    signal,
    client,
    async dial(handlers) {
      gateway = handlers;
      handlers.onReady();
      return {
        close() {
          gateway = undefined;
        },
      };
    },
    op({ room, step, text, mention }) {
      const chat = targets[room],
        dm = room === "dm";
      const id = String(++serial);
      waiting = { id, step, kind: dm ? "c2c" : "group", idOfChat: chat.openid };
      const event = normalizeDispatch(
        {
          op: 0,
          t: dm ? "C2C_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE",
          d: {
            id,
            content: " " + text + " ",
            ...(dm
              ? { author: { user_openid: chat.openid } }
              : {
                  group_openid: chat.openid,
                  author: { member_openid: chat.senderOpenid },
                  mentions: mention ? [{ id: "bot", is_you: true }] : [],
                }),
          },
        },
        gateway.receivesGroup,
      );
      check(event);
      gateway.onMessage(event);
      gateway.onMessage(event);
    },
  });
}
