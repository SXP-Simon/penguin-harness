import { describe, expect, it, onTestFinished } from "vitest";
import { guardMessagingReply } from "@prismshadow/penguin-library-session";
import { userText } from "@prismshadow/penguin-core";
import { wire } from "@prismshadow/penguin-core/kernel";
import { openDatabase } from "@prismshadow/penguin-library-db";
import { SessionsRepo } from "@prismshadow/penguin-library-session/repos/sessions";
import { ChannelHub } from "@prismshadow/penguin-library-session/runtime/channel";
import { SessionSources } from "@prismshadow/penguin-library-session/runtime/session-sources";
import { SessionManager } from "../src/session-manager.js";
import { fakeSession, sessionRow } from "./fixtures/session.js";
import { waitFor } from "./helpers.js";

const id = "session-1";

function setup() {
  const db = openDatabase(":memory:");
  const sessions = wire(SessionsRepo, { db });
  sessions.insert(sessionRow(id));
  const channels = new ChannelHub();
  const published: number[] = [];
  channels.get(id).subscribe((e) => {
    if (e.event !== "server_event") return;
    const state = JSON.parse(e.data);
    if (state.type === "task_state") published.push(state.queued);
  });
  const runs: { text: string; signal: AbortSignal; finish: () => void }[] = [];
  const session = fakeSession(id, {
    async *run(input, { signal }) {
      const text = (input[0]!.payload as { text: string }).text;
      await new Promise<void>((finish) => {
        runs.push({ text, signal, finish });
      });
    },
  });
  const manager = new SessionManager({
    sessions,
    channels,
    sources: new SessionSources(),
    loader: { load: async () => session },
    recorder: { record: async () => {} },
  });
  onTestFinished(async () => {
    for (const run of runs) run.finish();
    await manager.shutdown();
    channels.dispose();
    db.close();
  });
  const send = (text: string, connectionId?: string, inboundMessageId?: string) =>
    manager.startTask(id, [userText(text)], {
      queueIfBusy: true,
      messagingReply:
        connectionId && inboundMessageId
          ? { connectionId, inboundMessageId, isDirect: false, chatId: "group-A" }
          : undefined,
    });
  return { manager, runs, published, send };
}

describe("SessionManager.cancelMessagingReply", () => {
  it("consumes local replies under the lock and continues the queue without a model turn", async () => {
    const { manager, runs, send, published } = setup();
    const handled: string[] = [];
    const started: string[] = [];
    const local = (ref: string) =>
      manager.startTask(id, [userText(ref)], {
        queueIfBusy: true,
        messagingReply: guardMessagingReply(
          { connectionId: "a", chatId: "c2c:a", isDirect: true, inboundMessageId: ref },
          {
            canStart: () => true,
            checkStart: async () => ref !== "blocked",
            refreshInput() {
              handled.push(ref);
              return null;
            },
            onQueuedStart() {
              started.push(ref);
            },
          },
        ),
      });
    await local("first");
    expect(runs).toHaveLength(0);
    expect(manager.messagingReplyOf(id)).toBeFalsy();
    await send("busy");
    for (const ref of ["recalled", "edit1", "blocked", "edit2"]) await local(ref);
    manager.recallFollowUp(id, manager.pendingFollowUpsOf(id)[0]!.id);
    await send("question");
    expect(handled).toEqual(["first"]);
    runs[0]!.finish();
    await waitFor(() => runs.length === 2);
    expect(handled).toEqual(["first", "edit1", "edit2"]);
    expect(started).toEqual(["edit1", "edit2"]);
    expect(runs.map((r) => r.text)).toEqual(["busy", "question"]);
    await local("last");
    runs[1]!.finish();
    await waitFor(() => started.includes("last"));
    expect(manager.statusOf(id)).toBe("idle");
    expect(published.at(-1)).toBe(0);
    expect(runs).toHaveLength(2);
  });

  it("reports a web recall once and preserves the attachment recall store", async () => {
    const { manager, send } = setup();
    const events: string[] = [];
    await send("busy");
    await manager.startTask(id, [userText("draft")], {
      queueIfBusy: true,
      messagingReply: guardMessagingReply(
        { connectionId: "a", chatId: "c2c:a", isDirect: true, inboundMessageId: "ref" },
        {
          canStart: () => true,
          onRecalled: () => {
            events.push("recalled");
          },
          onDiscard: () => {
            events.push("discard");
          },
        },
      ),
    });
    const [pending] = manager.pendingFollowUpsOf(id);
    expect(manager.recallFollowUp(id, pending!.id).recall.text).toBe("draft");
    expect(() => manager.recallFollowUp(id, pending!.id)).toThrow();
    expect(events).toEqual(["recalled"]);
    expect(manager.pendingFollowUpCount(id)).toBe(0);
  });
  it("withdraws only the matching route and broadcasts once, preserving queue order", async () => {
    const { manager, runs, published, send } = setup();
    await send("busy", "a", "1");
    await send("keep on same connection", "a", "2");
    await send("withdraw", "a", "3");
    await send("web");
    await send("keep on new connection", "b", "3");
    const before = published.length;
    manager.cancelMessagingReply("other", "a", "3");
    manager.cancelMessagingReply(id, "a", "3");
    manager.cancelMessagingReply(id, "a", "3");
    expect(published.slice(before)).toEqual([3]);
    const kept = ["keep on same connection", "web", "keep on new connection"];
    expect(manager.pendingFollowUpsOf(id).map((p) => p.text)).toEqual(kept);
    for (let i = 0; i < kept.length; i++) {
      runs[i]!.finish();
      await waitFor(() => runs.length === i + 2);
    }
    expect(runs.map((r) => r.text)).toEqual(["busy", ...kept]);
    expect(manager.pendingFollowUpCount(id)).toBe(0);
  });

  it("checks the route under the Session lock and at drain; discards only unstarted attachments", async () => {
    const { manager, send, runs } = setup();
    let live = false;
    const discarded: string[] = [];
    const deliver = (ref: string) =>
      manager.startTask(id, [userText(ref)], {
        queueIfBusy: true,
        messagingReply: guardMessagingReply(
          {
            chatId: "group-A",
            inboundMessageId: ref,
            connectionId: "a",
            isDirect: false,
          },
          {
            canStart: () => live,
            onDiscard: () => {
              discarded.push(ref);
            },
          },
        ),
      });
    await deliver("during-load");
    expect(runs).toHaveLength(0);
    live = true;
    await deliver("running");
    await deliver("cancelled");
    await deliver("stale");
    await send("next");
    manager.cancelMessagingReply(id, "a", "cancelled");
    manager.cancelMessagingReply(id, "a", "cancelled");
    live = false;
    runs[0]!.finish();
    await waitFor(() => runs.length === 2);
    expect(runs.map((r) => r.text)).toEqual(["running", "next"]);
    expect(discarded).toEqual(["during-load", "cancelled", "stale"]);
    expect(manager.pendingFollowUpCount(id)).toBe(0);
  });

  it("checks the current policy at launch, including changes after queue admission", async () => {
    const { manager, send, runs } = setup();
    let allowed = false;
    const checks: string[] = [];
    const discards: string[] = [];
    const deliver = (ref: string) =>
      manager.startTask(id, [userText(ref)], {
        queueIfBusy: true,
        messagingReply: guardMessagingReply(
          { chatId: "group-A", inboundMessageId: ref, connectionId: "a", isDirect: false },
          {
            canStart: () => true,
            checkStart: async () => {
              checks.push(ref);
              if (ref === "error") throw new Error("settings unavailable");
              return allowed;
            },
            onDiscard: () => {
              discards.push(ref);
            },
          },
        ),
      });
    await deliver("initial");
    expect(runs).toHaveLength(0);
    allowed = true;
    await deliver("busy");
    await deliver("queued");
    await deliver("error");
    await send("web");
    expect(checks).toEqual(["initial", "busy"]);
    allowed = false;
    runs[0]!.finish();
    await waitFor(() => runs.length === 2);
    expect(runs.map((r) => r.text)).toEqual(["busy", "web"]);
    expect(checks).toEqual(["initial", "busy", "queued", "error"]);
    expect(discards).toEqual(["initial", "queued", "error"]);
  });

  it("checks cancellation again after an asynchronous policy read", async () => {
    const { manager, send, runs } = setup();
    let live = true;
    let discarded = 0;
    await send("busy");
    await manager.startTask(id, [userText("cancelled")], {
      queueIfBusy: true,
      messagingReply: guardMessagingReply(
        { chatId: "group-A", inboundMessageId: "late", connectionId: "a", isDirect: false },
        {
          canStart: () => live,
          checkStart: async () => {
            await Promise.resolve();
            live = false;
            return true;
          },
          onDiscard: () => {
            discarded++;
          },
        },
      ),
    });
    await send("next");
    runs[0]!.finish();
    await waitFor(() => runs.length === 2);
    expect(runs.map((r) => r.text)).toEqual(["busy", "next"]);
    expect(discarded).toBe(1);
  });

  it("does not trigger core carry-over or abort the next run on a late cancellation", async () => {
    const { manager, runs, send } = setup();
    await send("running", "a", "1");
    await send("next", "a", "2");
    manager.cancelMessagingReply(id, "a", "1");
    expect(runs[0]!.signal.aborted).toBe(false);
    expect(manager.messagingReplyOf(id)?.inboundMessageId).toBe("1");
    runs[0]!.finish();
    await waitFor(() => runs.length === 2);
    manager.cancelMessagingReply(id, "a", "1");
    expect(runs[1]!.signal.aborted).toBe(false);
    expect(manager.messagingReplyOf(id)?.inboundMessageId).toBe("2");
  });
});
