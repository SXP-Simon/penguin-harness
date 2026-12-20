// Opt-in only. No argv, credential lookup, provider discovery or QQ dial.
// Run in a dedicated process in the joint installation, like delegated-smoke.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { modelGate } from "./model-gate.mjs";

const cases = [
  ["firstA", "a", "这是群 A 的首次点名，请简短回应。", []],
  ["firstB", "b", "这是群 B 的首次点名，请简短回应。", []],
  [
    "proposal",
    "dm",
    "请先列出我能管理的两个群，然后让它们共用一个新的会话，等我本人确认。",
    ["list_bindings", "propose_bindings"],
  ],
  ["report", "b", "请生成测试报告并发到本群", ["create_report", "send_artifact"]],
];
const known = new Set(cases.flatMap((c) => c[3]));
const finished = new Set([
  "replied",
  "task_failed",
  "task_timeout",
  "session_busy",
  "incomplete_task",
  "unsafe_session",
  "reply_unconfirmed",
  "input_expired",
  "completed_without_reply",
]);
const ref = ({ name, version }) => ({ name, version });
const sender = (room) => (room === "dm" ? "dm" : "member");
const delta = (start, end) =>
  Object.fromEntries(Object.keys(end).map((key) => [key, end[key] - start[key]]));

async function exercise({ hook, chat, history }, receiver, gate, results, digest, until) {
  gate.signal.throwIfAborted();
  let wire;
  const link = await receiver.open("12345", async (events) => {
    wire = events;
    return { close() {} };
  });
  const rows = async () =>
    Object.fromEntries(
      (await hook({ op: "ls", status: true })).map((h) => [h.scope.split("/")[1], h]),
    );
  const wait = (test) =>
    until(async () => {
      gate.signal.throwIfAborted();
      return test();
    }, 50000);
  const replies = new Map();
  const uploads = [];
  const send = (room, id, content) => {
    const event = {
      kind: room === "dm" ? "c2c" : "group",
      openid: room,
      senderOpenid: sender(room),
      messageId: id,
      original: true,
      content,
    };
    if (!wire.owns(event)) throw Error("unowned");
    wire.onOwned(event, async (text) => {
      const r = replies.get(id) ?? [];
      r.push({
        room,
        preview:
          text.includes("qq1/a") &&
          text.includes("qq1/b") &&
          text.includes("保留历史") &&
          /\/confirm [0-9a-f]{24}\b/.test(text),
      });
      replies.set(id, r);
    });
  };
  async function pair(role, room, all) {
    const source = all[room];
    const expected = digest([source.key, sender(room)]);
    const { id, code } = await hook({
      op: "identity.begin",
      ...ref(source),
      role,
      ...(room === "dm" ? { targets: [ref(all.a), ref(all.b)] } : { sender: expected }),
    });
    send(room, "pair-" + role, "/pair " + code);
    await wait(async () =>
      (await hook({ op: "identity.pending" })).some(
        (p) => p.id === id && p.name === source.name && p.role === role && p.sender === expected,
      ),
    );
    await hook({ op: "identity.confirm", id, sender: expected });
  }
  try {
    wire.onReady();
    wire.onAccess({
      async permissions(kind, id) {
        return { allow: kind === "group" && id === "b" };
      },
      async sendProactive() {
        throw Error("denied");
      },
      async prepareMedia(kind, id, file, live) {
        if (
          !live() ||
          kind !== "group" ||
          id !== "b" ||
          file.kind !== "file" ||
          file.name !== "report.txt"
        )
          throw Error("denied");
        const item = {
          target: "b",
          hash: digest([Buffer.from(file.data).toString("utf8")]),
          sent: false,
        };
        uploads.push(item);
        return async (current) => {
          if (!current() || item.sent) throw Error("denied");
          item.sent = true;
        };
      },
    });
    const plan = await hook({ op: "account.ls", account: "qq1" });
    await hook({
      op: "account.set",
      account: "qq1",
      name: "qq1",
      agent: plan.agent,
      selection: plan.selection,
      back: "origin",
    });
    await hook({
      op: "set",
      name: "private",
      session: chat,
      scope: "qq1/dm",
      on: "message",
      back: "origin",
    });
    for (const [name, room, prompt, expected] of cases) {
      const entry = { name, target: room, tools: [], status: "setup_failed" };
      results.push(entry);
      const start = gate.stats();
      try {
        gate.signal.throwIfAborted();
        const prior = await rows();
        if (name === "proposal") await pair("steward", room, prior);
        if (name === "report") await pair("reporter", room, prior);
        const before = prior[room];
        const offset = before ? (await history(before.session)).length : 0;
        const previous = before?.activity.counts ?? {};
        entry.status = "timeout";
        send(room, name, prompt);
        const current = await wait(async () => {
          const h = (await rows())[room];
          const last = h?.activity.last;
          if (!h) return;
          if ((h.activity.counts.task_attempted ?? 0) <= (previous.task_attempted ?? 0)) return;
          // Upload confirmation can precede the assistant's last model turn.
          if (last === "task_completed" && h.activity.counts.artifact_confirmed) return h;
          if (finished.has(last)) return h;
        });
        const log = (await history(current.session)).slice(offset).map((x) => x.payload);
        const calls = log.filter((p) => p.type === "tool_call");
        entry.tools = calls.map((p) => {
          const short = p.name?.replace(/^mcp__world__/, "");
          return known.has(short) ? short : "other";
        });
        const answers = replies.get(name) ?? [];
        entry.replies = answers.length;
        const delivered = name === "report" ? uploads.filter((u) => u.sent) : [];
        entry.deliveries = delivered.length;
        entry.deliveredTo = [...answers.map((a) => a.room), ...delivered.map((u) => u.target)];
        const last = current.activity.last;
        if (last === "task_timeout" || gate.timeout()) entry.status = "timeout";
        else if (gate.providerError()) entry.status = "provider_error";
        else if (!calls.length && expected.length && last === "replied") entry.status = "no_tool";
        else if (log.some((p) => p.type === "approval_decision" && p.decision !== "allow"))
          entry.status = "tool_denied";
        else if (entry.tools.join() !== expected.join() && calls.length)
          entry.status = "wrong_tool";
        else if (gate.stats().refused > start.refused) entry.status = "protocol_or_limit";
        else if (last !== "replied" && last !== "task_completed") entry.status = "task_failed";
        else if (log.filter((p) => p.type === "approval_decision").length !== expected.length)
          entry.status = "tool_failed";
        else if (name === "report") {
          const text = JSON.parse(calls[0].arguments).text;
          const uploaded = uploads[0];
          entry.status =
            !answers.length &&
            uploads.length === 1 &&
            uploaded.sent &&
            uploaded.target === room &&
            text?.trim() &&
            uploaded.hash === digest([text])
              ? "passed"
              : "delivery_failed";
        } else if (answers.length !== 1 || answers[0].room !== room) entry.status = "wrong_target";
        else if (name === "proposal") {
          const after = await rows();
          entry.status =
            answers[0].preview &&
            current.activity.counts.change_proposed === 1 &&
            ["a", "b", "dm"].every((k) => after[k].session === prior[k].session)
              ? "passed"
              : "proposal_failed";
        } else
          entry.status =
            current.managedBy && current.session !== chat && current.session !== prior.a?.session
              ? "passed"
              : "allocation_failed";
      } catch (err) {
        entry.status =
          err?.message === "hook_timeout" || gate.signal.aborted ? "timeout" : "fixture_error";
      } finally {
        entry.usage = delta(start, gate.stats());
        gate.reset();
      }
      if (gate.signal.aborted || (!expected.length && entry.status !== "passed")) return;
    }
  } finally {
    link.close();
  }
}

export async function delegatedBench({
  world,
  trigger,
  endpoint,
  model,
  key,
  fetchImpl = fetch,
  limits = {},
}) {
  const casesRun = [];
  let phase = "package_incompatible",
    stats,
    job;
  let timeout = false,
    providerError = false;
  try {
    const { agentLab } = await import("./agent-lab.mjs");
    const { host } = await import("./qq-host.mjs");
    const { until } = await import("./hook-host.mjs");
    const load = (file) => import(pathToFileURL(resolve(world, "src", file)).href);
    const { qqPeer } = await load("qq-receiver.mjs");
    const { digest } = await load("event.mjs");
    const channels = ["a", "b", "dm"].map((name) => {
      const kind = name === "dm" ? "private" : "group";
      return {
        name,
        kind,
        peer: qqPeer("12345", kind, name),
        reply: { subscription: name, consumer: "penguin" },
        ...(kind === "group" ? { autoSession: true } : {}),
        ...(name === "b" ? { send: true, sendMedia: true } : {}),
      };
    });
    phase = "gate_refused";
    const usage = await modelGate(
      {
        endpoint,
        model,
        key,
        corpus: cases.map((c) => c[2]),
        limits: {
          ...limits,
          tasks: Math.min(4, limits.tasks ?? 4),
          requests: Math.min(10, limits.requests ?? 10),
        },
        async fetchImpl(url, options) {
          options.signal.addEventListener(
            "abort",
            () => {
              if (options.signal.reason?.name === "TimeoutError") timeout = true;
            },
            { once: true },
          );
          try {
            const res = await fetchImpl(url, options);
            if (!res.ok) providerError = true;
            return res;
          } catch {
            providerError = true;
            throw Error("provider_error");
          }
        },
      },
      (gate) => {
        phase = "package_incompatible";
        stats = gate.stats;
        const diagnostics = {
          ...gate,
          timeout: () => timeout,
          providerError: () => providerError,
          reset: () => {
            timeout = providerError = false;
          },
        };
        job = agentLab(
          world,
          trigger,
          (lab) =>
            host(world, { appId: "12345", alias: "qq1", channels }, ({ receiver }) =>
              exercise(lab, receiver, diagnostics, casesRun, digest, until),
            ),
          {
            offline: true,
            offlinePort: gate.offlinePort,
            offlineToken: gate.token,
            delegated: true,
            pairedServer: true,
          },
        );
        return job;
      },
    );
    return {
      status:
        casesRun.length === cases.length && casesRun.every((r) => r.status === "passed")
          ? "passed"
          : "failed",
      cases: casesRun,
      usage,
    };
  } catch (err) {
    // A timed-out gate aborts the run. Still wait for disposable server teardown.
    if (job) await job.catch(() => {});
    return {
      status: job && err.message === "model_gate_refused" ? "timeout" : phase,
      cases: casesRun,
      usage: stats?.(),
    };
  }
}
