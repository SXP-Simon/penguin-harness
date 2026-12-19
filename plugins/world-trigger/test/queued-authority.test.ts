import { expect, onTestFinished, test } from "vitest";
import { digest, scopeIdentity } from "../src/delivery.js";
import { Hooks } from "../src/hooks.js";
import { Manager, type Input } from "../src/manager.js";
import { Worker } from "../src/worker.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// Group B waits behind group A in the same Session. The private management
// binding must stay exclusive, so pause its first live-delivery check instead.
for (const role of ["operator", "reporter", "steward"] as const) {
  test.each(["replace", "first"])(
    "queued " + role + " cannot adopt a later grant: %s",
    async (how) => {
      const hooks = new Hooks(":memory:", "p");
      onTestFinished(() => hooks.close());
      const dm = role === "steward";
      const make = (name: string, privateChat = false) => {
        const channel = {
          platform: "qq",
          bot: "bot",
          kind: privateChat ? ("private" as const) : ("group" as const),
          peer: name,
          topic: null,
        };
        const key = scopeIdentity(channel).key;
        const on = privateChat ? "message" : "mention";
        const hook = hooks.set(
          {
            key,
            kind: channel.kind,
            on,
            name,
            scope: "qq/" + name,
            session: privateChat ? "private" : "shared",
            back: "origin",
            observe: false,
          },
          undefined,
          true,
        );
        const reply = { subscription: name, consumer: "host" };
        return {
          hook,
          channel,
          key,
          reply,
          on: hook.scope,
          exclusive: true,
          events: [on],
        };
      };
      const a = make("a"),
        b = make("b"),
        d = make("d", true);
      const source = dm ? d : b;
      const sender = digest(["sender", source.key]);
      const queues = new Map<string, unknown>();
      const pause = gate();
      const entered = gate();
      let reads = 0;
      const manager = new Manager(
        hooks,
        { projectId: "p", agentId: "agent", port: 1, workspace: "." },
        async () => {
          throw Error("unexpected host operation");
        },
        async (op, params) => {
          const p = params as Record<string, string>;
          if (op === "ls") return [a, b, d].find((r) => r.key === p.scopeId);
          if (op === "subscriptions.create")
            return {
              ...params,
              key: [a, b, d].find((r) => r.on === p.on)!.key,
              cursor: { epoch: "one", seq: 0 },
            };
          const name = p.subscription!;
          if (op === "inbox.pending") {
            if (dm && name === "d" && ++reads === 2) {
              entered.resolve();
              await pause.promise;
            }
            return queues.has(name) ? [queues.get(name)] : [];
          }
          if (op === "inbox.ack") {
            queues.delete(name);
            return {};
          }
          if (op === "reply") return { replied: p.eventId };
          throw Error(op);
        },
      );
      const input = (row: typeof a, seq: number, text: string) => {
        const { channel, key, reply } = row;
        const messageId = "m" + seq;
        const eventId = digest(["message.created", key, messageId]);
        const event = {
          channel,
          key,
          sender,
          mentioned: channel.kind === "group",
          original: true,
          self: false,
          type: "message.created",
          version: 1,
          eventId,
          messageId,
          text,
        };
        const receipt = {
          ...reply,
          deliveryId: digest([reply.consumer, reply.subscription, eventId]),
          cursor: { epoch: "one", seq },
          replyAvailable: true,
        };
        return { event, ...receipt };
      };
      const grant = (seq: number) => {
        const { id, code } = hooks.identity.begin(manager.lease, {
          ...source.hook,
          role,
          sender,
          ...(dm ? { targets: [a.hook, b.hook] } : {}),
        });
        const { event, ...receipt } = input(source, seq, "");
        const e: Input = {
          ...event,
          ...receipt,
          kind: source.channel.kind,
          platform: "qq",
          media: [],
          canRotate: false,
          control: { op: "pair", proof: digest(["world.control.v1", "pair", code]) },
        };
        expect(hooks.identity.accept(manager.lease, e)).toBe(true);
        return hooks.identity.confirm(manager.lease, id, sender);
      };
      const permissions: boolean[] = [];
      const worker = new Worker(
        manager,
        async ({ sessionId, text, approveCurrentRotation, approveDelegatedAction }) => {
          const event = JSON.parse(text).origin;
          if (event.scopeId === a.key) {
            entered.resolve();
            await pause.promise;
          } else {
            permissions.push(
              role === "operator" ? !!approveCurrentRotation : !!approveDelegatedAction,
            );
          }
          return { sessionId: sessionId!, text: "ok" };
        },
        undefined,
        Date.now,
        undefined,
        undefined,
        true,
      );
      const text =
        role === "reporter" ? "请生成报告并发到本群" : dm ? "我能管理哪些群？" : "请重开当前会话";
      const original = how === "replace" ? grant(1) : undefined;
      if (!dm) queues.set("a", input(a, 1, "ordinary"));
      queues.set(source.hook.name, input(source, 2, text));
      await worker.tick();
      await entered.promise;
      if (original) expect(hooks.identity.revoke(manager.lease, original.id)).toBe(true);
      grant(3);
      pause.resolve();
      await worker.drain();
      expect(permissions).toEqual([false]);
      queues.set(source.hook.name, input(source, 4, text));
      await worker.tick();
      await worker.drain();
      expect(permissions).toEqual([false, true]);
    },
  );
}
