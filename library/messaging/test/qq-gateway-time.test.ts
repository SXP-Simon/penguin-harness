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
