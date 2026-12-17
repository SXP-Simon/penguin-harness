import { expect, it, vi } from "vitest";

it("keeps a route's guard across module instances without serializing it", async () => {
  const sender = await import("../src/session.js");
  vi.resetModules();
  const receiver = await import("../src/session.js");
  expect(sender.messagingReplyGuard).not.toBe(receiver.messagingReplyGuard);
  const route = Object.freeze({
    connectionId: "connection",
    chatId: "room",
    isDirect: false,
    inboundMessageId: "queued",
  });
  const guard = { canStart: () => false };
  sender.guardMessagingReply(route, guard);
  expect(receiver.messagingReplyGuard(route)).toBe(guard);
  expect(receiver.messagingReplyGuard({ ...route })).toBeUndefined();
  expect(receiver.messagingReplyGuard(JSON.parse(JSON.stringify(route)))).toBeUndefined();
  expect(Reflect.ownKeys(route)).toEqual(Object.keys(route));
});
