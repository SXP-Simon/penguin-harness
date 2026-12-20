import { expect, test } from "vitest";
import { digest } from "../src/delivery.js";
import { Routes } from "../src/routes.js";
import { dispatch } from "../src/dispatch.js";

const key = digest(["qq", "q", "group", "same", null]);
const eventId = digest(["message.created", key, "m"]);
const deliveryId = digest(["agent", "ask", eventId]);
const packet = {
  consumer: "agent",
  subscription: "ask",
  deliveryId,
  event: {
    channel: { platform: "qq", bot: "q", kind: "group", peer: "same", topic: null },
    version: 1,
    type: "message.created",
    eventId,
    key,
    messageId: "m",
    sender: "a",
    mentioned: true,
    self: false,
    text: "/new",
  },
};
const spec = {
  name: "dev",
  consumer: "agent",
  subscription: "ask",
  match: "mention",
  session: "s1",
  key,
  back: "origin",
} as const;
test("a media-only turn keeps voice, image and file order, refuses a foreign attachment", async () => {
  const r = setup();
  const options = {
    on: "qq/dev",
    port: "7364",
    projectId: "demo",
    agentId: "bot",
    workspace: ".",
    wait: "0",
  };
  let foreign = true;
  const img = "data:image/png;base64,iVBORw0KGgo=";
  const call = async (action: string) => {
    if (action === "ls") return { key, reply: spec, media: spec };
    if (action === "inbox.pull")
      return {
        ...packet,
        event: { ...packet.event, text: "", media: ["voice", "image", "file", "voice"] },
      };
    if (action === "media.read")
      return {
        eventId: foreign ? "wrong" : eventId,
        deliveryId,
        parts: [" 转写 ", img, "正文", "  "],
      };
    if (action === "reply") return { replied: eventId };
  };
  let count = 0;
  const run = async ({ text, images }: { text: string; images?: string[] }) => {
    count++;
    expect(images).toEqual([img]);
    const { attachments } = JSON.parse(text);
    expect(attachments[0]).toMatchObject({
      kind: "voice",
      transcript: "platform_asr",
      note: expect.stringContaining("先确认"),
    });
    expect(attachments[2]).not.toHaveProperty("transcript");
    expect(attachments[3]).toMatchObject({
      kind: "voice",
      transcript: "unavailable",
      note: expect.stringContaining("补充文字"),
    });
    expect(JSON.parse(text).attachments.map((x: { content: string }) => x.content)).toEqual([
      "转写",
      "附图 1",
      "正文",
      "内容不可用，请勿猜测",
    ]);
    return { sessionId: "x", text: "ok" };
  };
  await expect(dispatch(r, "dev", options, run, call)).rejects.toThrow("media_mismatch");
  foreign = false;
  expect(await dispatch(r, "dev", options, run, call)).toMatchObject({ action: "replied" });
  expect(count).toBe(1);
  r.close();
});
test.each(["hello", ""])(
  "group observation with text %j never starts a Task or reads media",
  async (text) => {
    const r = new Routes(":memory:");
    r.set({ ...spec, match: "message", back: "none" });
    const call = async (action: string) => {
      if (action === "ls") return { key };
      if (action === "inbox.pull")
        return { ...packet, event: { ...packet.event, text, mentioned: false } };
      if (action !== "subscriptions.create") throw Error("unexpected action");
    };
    expect(
      await dispatch(
        r,
        "dev",
        {
          on: "qq/dev",
          port: "7364",
          projectId: "demo",
          agentId: "bot",
          workspace: ".",
          wait: "0",
        },
        async () => {
          throw Error("unexpected Task");
        },
        call,
      ),
    ).toMatchObject({ reason: "observation_only" });
    r.close();
  },
);
test("completed Task only replies to the original event, never retries after an uncertain send", async () => {
  const r = setup();
  const options = {
    on: "qq/dev",
    port: "7364",
    projectId: "demo",
    agentId: "bot",
    workspace: ".",
    wait: "0",
  };
  const calls: string[] = [];
  const call = async (action: string, p: object) => {
    calls.push(action);
    if (action === "ls") return { key, reply: spec };
    if (action === "inbox.pull") return packet;
    if (action === "reply") {
      expect(p).toEqual({
        subscription: "ask",
        consumer: "agent",
        eventId,
        deliveryId,
        text: "done",
      });
      throw Error("timeout");
    }
  };
  let runs = 0;
  const run = async ({ text }: { text: string }) => {
    expect(JSON.parse(text)).toEqual({ sender: "a", text: "/new" });
    runs++;
    return { sessionId: "real", text: "done" };
  };
  await expect(dispatch(r, "dev", options, run, call)).rejects.toThrow("timeout");
  expect(calls.at(-1)).toBe("reply");
  expect(await dispatch(r, "dev", options, run, call)).toMatchObject({ reason: "consumed" });
  expect(runs).toBe(1);
  expect(calls.at(-1)).toBe("inbox.ack");
  r.close();
});
function setup(back: "none" | "origin" = "origin") {
  const r = new Routes(":memory:");
  r.set({ ...spec, back });
  return r;
}
test("live claims survive replay, ignore simulations and reject stale replies", () => {
  const r = setup();
  r.plan("dev", packet);
  expect(r.claim("dev", packet, "local", 1)).toMatchObject({ action: "run", sessionId: undefined });
  expect(r.claim("dev", packet, "local", 1)).toMatchObject({ reason: "pending" });
  const id = digest(["message.created", key, "next"]);
  const next = {
    ...packet,
    event: { ...packet.event, messageId: "next", eventId: id },
    deliveryId: digest(["agent", "ask", id]),
  };
  expect(() => r.claim("dev", next, "local", 1)).toThrow("session_busy");
  expect(r.complete("dev", eventId, 1, "local", "real")).toBe(true);
  expect(r.claim("dev", packet, "local", 1)).toMatchObject({ reason: "consumed" });
  expect(() => r.claim("dev", next, "another", 1)).toThrow("scope_changed");
  expect(r.claim("dev", next, "local", 1)).toMatchObject({ sessionId: "real" });
  expect(() => r.complete("dev", id, 1, "local", "foreign")).toThrow("mismatch");
  r.replace("dev", "s1", 1, "s2");
  expect(r.complete("dev", id, 1, "local", "real")).toBe(false);
  r.close();
});
test("explain is read only, repeated plans are suppressed, chat text cannot move a binding", () => {
  const r = setup();
  expect(r.explain("dev", packet).action).toBe("would_run");
  expect(r.plan("dev", packet)).toMatchObject({ session: "s1", revision: 1 });
  expect(r.plan("dev", packet)).toMatchObject({ reason: "duplicate" });
  expect(r.preview(deliveryId)).toEqual({ action: "check_world_reply", eventId });
  r.close();
});
test("stale writers and results cannot cross a move or recreate", () => {
  const r = setup();
  r.plan("dev", packet);
  r.replace("dev", "s1", 1, "s2");
  expect(() => r.replace("dev", "s2", 1)).toThrow("stale_binding");
  expect(r.preview(deliveryId).reason).toBe("stale_binding");
  r.replace("dev", "s2", 2);
  expect(r.set(spec).revision).toBe(3);
  expect(r.preview(deliveryId).reason).toBe("stale_binding");
  r.close();
});
test("retired sessions cannot be reassigned to another source and failed moves roll back", () => {
  const r = setup();
  r.set({ ...spec, key: digest(["other"]), name: "other", session: "s3" });
  expect(() => r.replace("dev", "s1", 1, "s3")).toThrow("another_channel");
  expect(r.list()[0]?.session).toBe("s1");
  r.replace("dev", "s1", 1);
  expect(() => r.replace("other", "s3", 1, "s1")).toThrow("another_channel");
  r.close();
});
test("mention rules ignore ordinary and self, no back still schedules internal work", () => {
  const r = setup("none");
  for (const change of [{ self: true }, { mentioned: false }])
    expect(r.plan("dev", { ...packet, event: { ...packet.event, ...change } }).action).toBe("skip");
  expect(r.plan("dev", packet).action).toBe("would_run");
  expect(r.preview(deliveryId).reason).toBe("no_auto_reply");
  r.close();
});
test("a delivery fetched before a concurrent move cannot claim the replacement session", () => {
  const r = setup();
  r.replace("dev", "s1", 1, "s2");
  expect(() => r.claim("dev", packet, "local", 1)).toThrow("stale_binding");
  expect(r.claim("dev", packet, "local", 2)).toMatchObject({ action: "run", session: "s2" });
  r.close();
});
