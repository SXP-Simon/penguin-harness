import { expect, test, onTestFinished, vi } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Worker } from "../src/worker.js";
import { Manager, type Input } from "../src/manager.js";
import { digest, scopeIdentity } from "../src/delivery.js";

test.each(["current", "steward", "concurrent"])(
  "a private controller can also steward groups without mixing approvals: %s",
  async (how) => {
    const hooks = new Hooks(":memory:", "p");
    onTestFinished(() => hooks.close());
    const channel = (peer: string) => ({
      platform: "qq",
      bot: "bot",
      peer,
      kind: peer === "dm" ? ("private" as const) : ("group" as const),
      topic: null,
    });
    const rows = ["dm", "a", "b"].map((name) => {
      const c = channel(name);
      return {
        channel: c,
        key: scopeIdentity(c).key,
        on: "qq/" + name,
        events: ["mention", "message"],
        reply: { subscription: name, consumer: "host" },
        exclusive: true,
      };
    });
    const [dm, a, b] = rows.map((row) =>
      hooks.set({
        key: row.key,
        name: row.channel.peer,
        scope: row.on,
        session: "s" + row.channel.peer,
        kind: row.channel.kind,
        on: row.channel.kind === "group" ? "mention" : "message",
        back: "origin",
        observe: false,
      }),
    );
    const key = dm!.key,
      sender = digest(["person"]);
    let q: unknown[] = [];
    const create = vi.fn(async () => ({ sessionId: "newDM" }));
    const m = new Manager(
      hooks,
      { projectId: "p", agentId: "a", workspace: ".", port: 1 },
      create,
      async (op, params) => {
        const p = params as Record<string, unknown>;
        switch (op) {
          case "ls":
            return rows.find((r) => r.key === p.scopeId || r.on === p.on);
          case "subscriptions.create":
            return {
              ...p,
              key: rows.find((r) => r.on === p.on)!.key,
              cursor: { epoch: "e", seq: 0 },
            };
          case "inbox.pending":
            return p.subscription === "dm" ? q : [];
          case "inbox.ack":
            q = [];
            return {};
          case "reply":
            return { replied: p.eventId };
          default:
            throw Error(op);
        }
      },
    );
    const challenge = hooks.identity.begin(m.lease, {
      name: "dm",
      version: 1,
      role: "steward",
      targets: [a!, b!],
    });
    const event = digest(["message.created", key, "in"]);
    const fields = {
      subscription: "dm",
      consumer: "host",
      deliveryId: digest(["host", "dm", event]),
      cursor: { epoch: "e", seq: 1 },
      replyAvailable: true,
    };
    const p: Input = {
      ...fields,
      cursor: { epoch: "e", seq: 0 },
      key,
      platform: "qq",
      sender,
      kind: "private",
      original: true,
      text: "",
      eventId: digest(["challenge"]),
      media: [],
      mentioned: false,
      self: false,
      canRotate: true,
      control: { op: "pair", proof: digest(["world.control.v1", "pair", challenge.code]) },
    };
    expect(hooks.identity.accept(m.lease, p)).toBe(true);
    hooks.identity.confirm(m.lease, challenge.id, sender);
    const answers: boolean[] = [];
    const w = new Worker(
      m,
      async ({ approveCurrentRotation: rotate, approveDelegatedAction: manage }) => {
        const task = { op: "bindings" as const, event };
        if (how === "steward") {
          answers.push(await manage!(task), await rotate!(event));
          const info = (await w.agentAction(task)) as { bindings: unknown[] };
          answers.push(info.bindings.length === 2);
        } else {
          if (how === "concurrent")
            answers.push(...(await Promise.all([rotate!(event), manage!(task)])));
          else answers.push(await rotate!(event), await manage!(task));
          answers.push((await w.agentRotate(event)).rotated);
        }
        return { sessionId: dm!.session, text: "回答" };
      },
      undefined,
      Date.now,
      undefined,
      undefined,
      true,
    );
    q = [
      {
        ...fields,
        event: {
          version: 1,
          type: "message.created",
          channel: channel("dm"),
          key,
          messageId: "in",
          eventId: event,
          sender,
          original: true,
          self: false,
          mentioned: false,
          canRotate: true,
          text: how === "steward" ? "我能管理哪些群？" : "我们重新开个对话吧",
        },
      },
    ];
    await w.tick();
    await w.drain();
    expect(answers).toEqual([true, false, true]);
    expect(hooks.get("dm")!.session).toBe(how === "steward" ? "sdm" : "newDM");
    expect(hooks.get("a")).toEqual(a);
    expect(hooks.get("b")).toEqual(b);
    expect(create).toHaveBeenCalledTimes(how === "steward" ? 0 : 1);
  },
);
