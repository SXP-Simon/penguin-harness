import { expect, test, vi } from "vitest";
import type { QQGatewayHandlers, QQTransport } from "../src/qq-api.js";
import { withQQReceivers, type QQGatewayReceiver } from "../src/qq-connector.js";

const config = { appId: "test", appSecret: "fake-secret" };
const event = {
  kind: "group" as const,
  openid: "room",
  senderOpenid: "member",
  messageId: "one",
  content: "hello",
};

function setup() {
  const gateway = { close: vi.fn() };
  const base: QQTransport = {
    openGateway: vi.fn(async () => gateway),
    createClient: vi.fn(),
    fetchAttachment: vi.fn(),
  };
  const observer = { onMessage: vi.fn(), onReady: vi.fn(), onError: vi.fn() };
  const receiver: QQGatewayReceiver = {
    accepts: (id) => id === config.appId,
    open: vi.fn(async (_, dial) => dial(observer)),
  };
  return { base, observer, receiver, gateway };
}

test("no receiver, unrelated account and competing owners", async () => {
  const { base, receiver } = setup();
  expect(withQQReceivers(base, [])).toBe(base);
  const handlers = { onMessage: vi.fn() };
  const transport = withQQReceivers(base, [receiver, receiver]);
  await transport.openGateway({ ...config, appId: "other" }, handlers);
  expect(base.openGateway).toHaveBeenCalledWith({ ...config, appId: "other" }, handlers);
  await expect(transport.openGateway(config, handlers)).rejects.toThrow("ambiguous_qq_receiver");
  expect(base.openGateway).toHaveBeenCalledTimes(1);
  expect(receiver.open).not.toHaveBeenCalled();
});

test("one dial, isolated observer and unchanged legacy event, error and close", async () => {
  const { base, receiver, observer, gateway } = setup();
  const legacy = { onMessage: vi.fn(), onReady: vi.fn(), onError: vi.fn() };
  const conn = await withQQReceivers(base, [receiver]).openGateway(config, legacy);
  const [id, dial] = vi.mocked(receiver.open).mock.calls[0]!;
  expect(id).toBe(config.appId);
  await expect(dial(observer)).rejects.toThrow("qq_already_dialed");
  expect(base.openGateway).toHaveBeenCalledTimes(1);
  const handlers: QQGatewayHandlers = vi.mocked(base.openGateway).mock.calls[0]![1];
  handlers.onReady?.();
  handlers.onError?.("sensitive");
  expect(legacy.onReady).toHaveBeenCalledOnce();
  expect(observer.onReady).toHaveBeenCalledOnce();
  expect(observer.onError).toHaveBeenCalledWith(undefined);
  expect(legacy.onError).toHaveBeenCalledWith("sensitive");
  observer.onMessage.mockRejectedValueOnce(new Error("offline"));
  const raw = { ...event, quoted: "quote", attachments: [{ url: "signed" }] };
  await handlers.onMessage(raw);
  expect(observer.onMessage).toHaveBeenCalledWith(event);
  expect(legacy.onMessage).toHaveBeenCalledWith(raw);
  conn.close();
  expect(gateway.close).toHaveBeenCalledOnce();
});
