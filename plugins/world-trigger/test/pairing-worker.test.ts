import { expect, test, vi } from "vitest";
import { Manager } from "../src/manager.js";
import { Hooks } from "../src/hooks.js";
import { Worker } from "../src/worker.js";
import { digest, scopeIdentity } from "../src/delivery.js";

test("the selected sender can reset only after owner verification; revoke while creating prevents commit", async () => {
  const hooks = new Hooks(":memory:", "p");
  const channel = { platform: "qq", bot: "qq1", kind: "group" as const, peer: "g", topic: null };
  const key = scopeIdentity(channel).key;
  const h = hooks.set({
    key,
    session: "s",
    scope: "q/a",
    name: "a",
    kind: "group",
    on: "mention",
    back: "none",
    observe: false,
  });
  const sender = digest(["user"]);
  const session = vi.fn(async () => ({ sessionId: "next" }));
  let packets: unknown[] = [];
  let seq = 0;
  let exclusive = true;
  const m = new Manager(
    hooks,
    { projectId: "p", agentId: "a", workspace: ".", port: 1 },
    session,
    async (op, params) => {
      const p = params as Record<string, unknown>;
      if (op === "ls") return { channel, exclusive, on: h.scope, key, events: ["mention"] };
      if (op === "subscriptions.create") {
        if (!p.controls) throw Error("no control lease");
        return { ...p, key, cursor: { epoch: "t", seq } };
      }
      if (op === "inbox.pending") return packets;
      if (op === "inbox.ack") {
        packets = [];
        return {};
      }
      throw Error(op);
    },
  );
  const run = vi.fn(async () => {
    throw Error("control went to model");
  });
  const worker = new Worker(m, run);
  const feed = m.feed(await m.binding(h), "mention", "none");
  const send = async (
    messageId: string,
    proof?: string,
    actor = sender,
    original = true,
    position = ++seq,
  ) => {
    const eventId = digest(["message.created", key, messageId]);
    const { subscription, consumer } = feed;
    packets = [
      {
        subscription,
        consumer,
        cursor: { epoch: "t", seq: position },
        deliveryId: digest([consumer, subscription, eventId]),
        ...(proof ? { control: { op: "pair", proof } } : {}),
        event: {
          type: "message.created",
          channel,
          key,
          version: 1,
          sender: actor,
          messageId,
          eventId,
          original,
          mentioned: true,
          self: false,
          text: proof ? "" : "/new",
        },
      },
    ];
    await worker.tick();
    await worker.drain();
    expect(packets).toEqual([]);
  };
  try {
    exclusive = false;
    expect(m.feed(await m.binding(h), "mention", "none").controls).toBeUndefined();
    await expect(m.beginPair({ name: "a", version: 1, role: "operator", sender })).rejects.toThrow(
      "not_qq_input",
    );
    exclusive = true;
    const pair = await m.beginPair({ name: "a", version: 1, role: "operator", sender });
    await send("p", digest(["world.control.v1", "pair", pair.code]));
    await send("early");
    expect(worker.activity.read(h).counts.rotation_refused).toBe(1);
    expect(session).not.toHaveBeenCalled();
    exclusive = false;
    await expect(m.confirmPair(pair.id, sender)).rejects.toThrow("not_qq_input");
    exclusive = true;
    // World received this /new after /pair but the Worker has not polled it.
    const delayed = ++seq;
    const grant = await m.confirmPair(pair.id, sender);
    await send("waitingAtReceiver", undefined, sender, true, delayed);
    await send("early");
    await send("quote", undefined, sender, false);
    await send("fake", undefined, digest(["other"]));
    // The early replay and the non-original quote are not new denials.
    expect(worker.activity.read(h).counts.rotation_refused).toBe(3);
    expect(session).not.toHaveBeenCalled();
    await send("valid");
    await send("valid");
    expect(session).toHaveBeenCalledTimes(1);
    expect(hooks.get("a")?.session).toBe("next");
    const current = hooks.get("a")!;
    expect(worker.activity.read(current).counts.rotation_refused).toBeUndefined();
    session.mockImplementationOnce(async () => {
      expect(hooks.identity.revoke(m.lease, grant.id)).toBe(true);
      return { sessionId: "stale" };
    });
    await send("during");
    await send("after");
    await send("after");
    expect(worker.activity.read(current).counts.rotation_refused).toBe(1);
    expect(session).toHaveBeenCalledTimes(2);
    expect(hooks.get("a")?.session).toBe("next");
    expect(run).not.toHaveBeenCalled();
  } finally {
    hooks.close();
  }
});
