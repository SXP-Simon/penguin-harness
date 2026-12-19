// Test subprocess only. Run the actual Worker against a deterministic in-memory
// inbox, Session host, Task runner and reply transport. Never contact QQ.
import { digest, scopeIdentity } from "../src/delivery.ts";
import { Hooks } from "../src/hooks.ts";
import { workerLock } from "../src/lifetime.ts";
import { Manager } from "../src/manager.ts";
import { Worker } from "../src/worker.ts";

const [, , file, stage] = process.argv;
if (!process.send || !["received", "creating", "running", "sending", "resume"].includes(stage))
  throw Error("test_child_only");

const channel = { platform: "qq", bot: "bot", kind: "group", peer: "team", topic: null };
const { key } = scopeIdentity(channel);
const reply = { consumer: "consumer", subscription: "sub" };
const resource = { on: "qq1/team", channel, key, events: ["mention"], autoSession: true, reply };
const eventId = digest(["message.created", key, "msg"]);
const envelope = {
  ...reply,
  cursor: { epoch: "test", seq: 1 },
  replyAvailable: true,
  deliveryId: digest([reply.consumer, reply.subscription, eventId]),
  event: {
    eventId,
    channel,
    key,
    type: "message.created",
    version: 1,
    messageId: "msg",
    sender: digest(["sender"]),
    self: false,
    original: true,
    mentioned: true,
    text: "test input",
  },
};
const calls = { creates: 0, tasks: 0, replies: 0, acks: 0 };
const hooks = new Hooks(file, "project");
const unlock = workerLock(file);
hooks.recover();

// Pause at a host boundary, after SQLite commits but before returning to the
// Worker. The parent waits for this signal rather than racing a timer.
function pause(checkpoint) {
  process.send({ checkpoint, calls, status: worker.recovery() });
  return new Promise((_, reject) => {
    setTimeout(() => reject(Error("parent_timeout")), 20_000);
  });
}

async function platform(action, params) {
  switch (action) {
    case "ls":
      if (params.on === "bot") return [resource];
      if (params.scopeId || params.on) return resource;
      return [{ platform: "qq", bot: "bot", on: "qq1" }];
    case "subscriptions.create":
      return { ...params, key, cursor: { epoch: "test", seq: 0 } };
    case "inbox.pending":
      // The second read is the liveness check immediately before Task claim.
      if (stage === "received" && worker.recovery().receipts.received === 1)
        return pause("received");
      return [structuredClone(envelope)];
    case "inbox.ack":
      calls.acks++;
      return {};
    case "reply":
      calls.replies++;
      if (stage === "sending") return pause("sending");
      return { replied: eventId };
    default:
      throw Error("unexpected_platform_call");
  }
}

const manager = new Manager(
  hooks,
  { projectId: "project", agentId: "agent", workspace: "test", port: 1 },
  async ({ sessionId }) => ({ sessionId }),
  platform,
  async () => {
    calls.creates++;
    if (stage === "creating") return pause("creating");
    return { sessionId: "new_session" };
  },
);
const worker = new Worker(manager, async ({ sessionId }) => {
  calls.tasks++;
  if (stage === "running") return pause("running");
  return { sessionId, text: "test output" };
});

try {
  if (stage === "creating") {
    const { selection } = await manager.preview("qq1");
    await manager.enroll({
      name: "rule",
      agent: "agent",
      account: "qq1",
      back: "origin",
      selection,
    });
  } else if (stage !== "resume") {
    await manager.set({ name: "chat", scope: resource.on, session: "session", back: "origin" });
  }
  const recovered = worker.recovery();
  // On restart the fake platform supplies the same authenticated input twice,
  // including after ack. No message content is read from the Hook database.
  for (let n = 0; n < 2; n++) {
    await worker.tick();
    await worker.drain();
  }
  if (stage !== "resume") throw Error("checkpoint_not_reached");
  process.send({ checkpoint: "resume", calls, recovered, status: worker.recovery() });
} finally {
  hooks.close();
  unlock();
}
