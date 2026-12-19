import { expect, test } from "vitest";
import { delivery, digest } from "../src/delivery.js";

const channel = { platform: "qq", bot: "q1", kind: "private", peer: "same", topic: null };
const key = digest(["qq", "q1", "private", "same", null]);
const eventId = digest(["message.created", key, "m1"]);
const event = {
  version: 1,
  type: "message.created",
  channel,
  key,
  eventId,
  messageId: "m1",
  sender: "same",
  self: false,
  mentioned: false,
  text: "synthetic private text",
};
const packet = {
  consumer: "reader",
  subscription: "s1",
  deliveryId: digest(["reader", "s1", eventId]),
  event,
};

test("validate the source without copying text into routing state", () => {
  expect(delivery(packet).key).toBe(key);
  expect(JSON.stringify(delivery(packet))).not.toContain("synthetic");
});
test("versioned descendant identity cannot be downgraded or retargeted", () => {
  const c = { ...channel, kind: "group", platform: "lark", segments: ["thread", "42"] };
  const key = digest(["lark", "q1", "group", "same", null, "thread", "42"]);
  const eventId = digest([event.type, key, "m1"]);
  const input = {
    ...packet,
    event: { ...event, version: 2, channel: c, key, eventId },
    deliveryId: digest(["reader", "s1", eventId]),
  };
  expect(delivery(input).key).toBe(key);
  for (const segments of [["thread", "43"], [".."], [], null, undefined]) {
    expect(() =>
      delivery({ ...input, event: { ...input.event, channel: { ...c, segments } } }),
    ).toThrow();
  }
  expect(() => delivery({ ...input, event: { ...input.event, version: 1 } })).toThrow(
    "unsupported_event",
  );
});

test("a group cannot inherit the private key", () => {
  expect(() =>
    delivery({ ...packet, event: { ...event, channel: { ...channel, kind: "group" } } }),
  ).toThrow("source_mismatch");
});
test.each(["lark", "discord"])(
  "validates %s origin, rejects relabelled events and unmodelled topics",
  (platform) => {
    const c = { ...channel, platform, kind: "group" };
    const k = digest([platform, c.bot, c.kind, c.peer, null]);
    const eid = digest([event.type, k, event.messageId]);
    const d = {
      ...packet,
      event: { ...event, channel: c, key: k, eventId: eid },
      deliveryId: digest(["reader", "s1", eid]),
    };
    expect(delivery(d).key).toEqual(k);
    expect(() =>
      delivery({ ...d, event: { ...d.event, channel: { ...c, platform: "qq" } } }),
    ).toThrow("source_mismatch");
    expect(() => delivery({ ...d, event: { ...d.event, channel: { ...c, topic: "42" } } })).toThrow(
      "invalid_topic",
    );
  },
);
test("reject a replacement subscription, missing evidence or version drift", () => {
  expect(() => delivery({ ...packet, subscription: "s2" })).toThrow("delivery_mismatch");
  for (const change of [{ mentioned: null }, { version: 2 }, { sender: "" }]) {
    expect(() => delivery({ ...packet, event: { ...event, ...change } })).toThrow();
  }
});

test("preserves structured Message Chain parts when provided and validates shape", () => {
  const richEvent = {
    ...event,
    parts: [
      { type: "mention", target: "bob" },
      { type: "text", text: "hello" },
    ],
  };
  const parsed = delivery({ ...packet, event: richEvent });
  expect(parsed.parts).toEqual([
    { type: "mention", target: "bob" },
    { type: "text", text: "hello" },
  ]);
  expect(() =>
    delivery({ ...packet, event: { ...event, parts: [{ text: "missing type" }] } }),
  ).toThrow("invalid_parts");
});
