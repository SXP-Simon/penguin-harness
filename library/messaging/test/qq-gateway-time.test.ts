import { expect, it, vi } from "vitest";
import type { QQGatewayHandlers } from "../src/qq-api.js";
import { QQConnector } from "../src/qq-connector.js";

it("passes each anchor's own gateway time, clamping future stamps and preserving missing ones", async () => {
  let gateway!: QQGatewayHandlers;
  const connector = new QQConnector(
    {
      openGateway: async (_, handlers) => {
        gateway = handlers;
        return { close() {} };
      },
      createClient: vi.fn(),
      fetchAttachment: vi.fn(),
    },
    { now: () => 10_000 },
  );
  const times: (number | undefined)[] = [];
  const connection = await connector.connect(
    { appId: "test", appSecret: "unused" },
    {
      onMessage: (msg) => {
        times.push(msg.qqSentAtMs);
      },
    },
  );
  const msg = { kind: "group", openid: "group", content: "hi", senderOpenid: "member" } as const;
  await gateway.onMessage({ ...msg, messageId: "future", sentAtMs: 12_000 });
  await gateway.onMessage({ ...msg, messageId: "delayed", sentAtMs: 0 });
  await gateway.onMessage({ ...msg, messageId: "legacy" });
  connection.close();
  expect(times).toEqual([10_000, 0, undefined]);
});

it("declines a resting group before remembering its anchor, including stop-like media", async () => {
  let gateway!: QQGatewayHandlers;
  const connector = new QQConnector({
    openGateway: async (_, handlers) => {
      gateway = handlers;
      return { close() {} };
    },
    createClient: vi.fn(),
    fetchAttachment: vi.fn(),
  });
  const onMessage = vi.fn();
  const acceptQQGroup = vi.fn(
    (chat: string, _time?: number, plain?: string) => chat === "group:b" || plain === "不用了",
  );
  const connection = await connector.connect(
    { appId: "test", appSecret: "unused" },
    { onMessage, acceptQQGroup },
  );
  const base = {
    kind: "group",
    openid: "a",
    messageId: "1",
    content: "不用了",
    senderOpenid: "member",
  } as const;
  await gateway.onMessage({ ...base, content: "closed" });
  await gateway.onMessage({ ...base, messageId: "q", quoted: "outer" });
  await gateway.onMessage({ ...base, messageId: "v", attachmentsUnavailable: true });
  await gateway.onMessage({ ...base, messageId: "s", senderOpenid: "" });
  expect(onMessage).not.toHaveBeenCalled();
  await gateway.onMessage({ ...base, messageId: "stop" });
  await gateway.onMessage({ ...base, openid: "b", content: "open" });
  await gateway.onMessage({ ...base, kind: "c2c", content: "private" });
  expect(acceptQQGroup).toHaveBeenCalledTimes(6);
  expect(onMessage.mock.calls.map(([m]) => m.chatId)).toEqual(["group:a", "group:b", "c2c:a"]);
  acceptQQGroup.mockReturnValue(true);
  await gateway.onMessage({ ...base, content: "new" });
  expect(onMessage).toHaveBeenCalledTimes(4);
  connection.close();
});
