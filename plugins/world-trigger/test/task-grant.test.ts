import { test, expect, vi, onTestFinished } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Worker } from "../src/worker.js";
import { Manager, type Input } from "../src/manager.js";
import { digest, scopeIdentity } from "../src/delivery.js";

test.each(["before", "during", "lostScope", "same"])(
  "natural request uses the original operator authority: %s",
  async (how) => {
    const hooks = new Hooks(":memory:", "p");
    onTestFinished(() => hooks.close());
    const channel = { platform: "qq", bot: "bot", kind: "group" as const, peer: "a", topic: null };
    const key = scopeIdentity(channel).key;
    const h = hooks.set({
      key,
      kind: "group",
      on: "mention",
      back: "none",
      name: "a",
      scope: "qq/a",
      session: "s",
      observe: false,
    });
    let pending: unknown[] = [],
      exclusive = true;
    const sender = digest(["person"]);
    const create = vi.fn(async () => ({ sessionId: "fresh" }));
    const m = new Manager(
      hooks,
      { projectId: "p", agentId: "a", workspace: ".", port: 1 },
      create,
      async (op, params) => {
        switch (op) {
          case "ls":
            return { channel, key, exclusive, on: h.scope, events: ["mention"] };
          case "subscriptions.create":
            return { ...params, key, cursor: { epoch: "t", seq: 0 } };
          case "inbox.pending":
            return pending;
          case "inbox.ack":
            pending = [];
            return {};
          default:
            throw Error(op);
        }
      },
    );
    const { subscription, consumer } = m.feed(await m.binding(h), "mention", "none");
    const eventId = digest(["message.created", key, "in"]);
    const input: Input = {
      subscription,
      consumer,
      platform: "qq",
      sender,
      kind: "group",
      key,
      eventId,
      deliveryId: digest([consumer, subscription, eventId]),
      media: [],
      text: "我们重新开个对话吧",
      cursor: { epoch: "t", seq: 1 },
      replyAvailable: false,
      original: true,
      mentioned: true,
      self: false,
      canRotate: false,
    };
    let seq = 0;
    const grant = () => {
      const p = hooks.identity.begin(m.lease, { name: "a", version: 1, role: "operator", sender });
      expect(
        hooks.identity.accept(m.lease, {
          ...input,
          cursor: { epoch: "t", seq: 0 },
          eventId: digest(["pair", ++seq]),
          text: "",
          control: { op: "pair", proof: digest(["world.control.v1", "pair", p.code]) },
        }),
      ).toBe(true);
      return hooks.identity.confirm(m.lease, p.id, sender);
    };
    const first = grant();
    const replace = () => {
      expect(hooks.identity.revoke(m.lease, first.id)).toBe(true);
      expect(grant().id).not.toBe(first.id);
    };
    let allowed = false,
      rotated = false;
    const worker = new Worker(m, async ({ approveCurrentRotation }) => {
      if (how === "before") replace();
      allowed = await approveCurrentRotation!(eventId);
      if (how === "during") replace();
      if (how === "lostScope") exclusive = false;
      try {
        rotated = (await worker.agentRotate(eventId)).rotated;
      } catch {}
      return { sessionId: "s", text: "done" };
    });
    pending = [
      {
        subscription,
        consumer,
        cursor: input.cursor,
        deliveryId: input.deliveryId,
        event: {
          type: "message.created",
          channel,
          key,
          version: 1,
          sender,
          messageId: "in",
          eventId,
          original: true,
          mentioned: true,
          self: false,
          text: input.text,
        },
      },
    ];
    await worker.tick();
    await worker.drain();
    expect(pending).toEqual([]);
    expect(seq).toBe(how === "during" || how === "before" ? 2 : 1);
    expect(allowed).toBe(how !== "before");
    expect(rotated).toBe(how === "same");
    expect(hooks.get("a")?.session).toBe(how === "same" ? "fresh" : "s");
    expect(create).toHaveBeenCalledTimes(how === "same" ? 1 : 0);
  },
);
