import { describe, expect, it, vi } from "vitest";
import {
  withFeishuReceivers,
  type FeishuObserver,
  type FeishuGatewayReceiver,
} from "../src/feishu-receiver.js";
import type {
  FeishuEventHandlers,
  FeishuApiClient,
  FeishuSdk,
  FeishuInboundEvent,
} from "../src/feishu-sdk.js";

const creds = { appId: "cli_bound", baseDomain: "local", appSecret: "not-for-plugins" };
const event: FeishuInboundEvent = {
  chatId: "chat",
  chatType: "group",
  messageId: "msg",
  messageType: "text",
  content: "{}",
};
const output = { text: "**report**", markdown: true, idempotencyKey: "a".repeat(64) };

function fixture() {
  const api = {
    botOpenId: vi.fn(async () => "bot"),
    replyText: vi.fn(),
    replyCard: vi.fn(),
    sendText: vi.fn(),
    sendCard: vi.fn(),
  };
  const close = vi.fn(),
    legacy = { onMessage: vi.fn(), onError: vi.fn() };
  let handlers!: FeishuEventHandlers;
  const sdk: FeishuSdk = {
    createClient: vi.fn(async () => api as unknown as FeishuApiClient),
    connect: vi.fn(async (_creds, cb) => {
      handlers = cb;
      return { close };
    }),
  };
  const observer: FeishuObserver = {
    owns: (e) => e.chatId === "chat",
    onMessage: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
  };
  const owner: FeishuGatewayReceiver = {
    accepts: (id) => id === creds.appId,
    open: vi.fn((_, dial) => dial(observer)),
  };
  return { sdk, observer, legacy, owner, api, close, events: () => handlers };
}

describe("Feishu receiver contribution", () => {
  it("forwards unclaimed accounts, rejects conflicting owners before dial", async () => {
    const { sdk, legacy, owner } = fixture();
    expect(withFeishuReceivers(sdk, [])).toBe(sdk);
    await withFeishuReceivers(sdk, [owner]).connect({ ...creds, appId: "other" }, legacy);
    expect(sdk.connect).toHaveBeenCalledWith({ ...creds, appId: "other" }, legacy);
    await expect(withFeishuReceivers(sdk, [owner, owner]).connect(creds, legacy)).rejects.toThrow(
      "ambiguous",
    );
    expect(sdk.connect).toHaveBeenCalledTimes(1);
  });
  it("shares one stream and keeps the SDK and credentials on the binding side", async () => {
    const { sdk, observer, legacy, owner, api, close, events } = fixture();
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);
    events().onReady!();
    await vi.waitFor(() => expect(observer.onReady).toHaveBeenCalledOnce());
    expect(owner.open).toHaveBeenCalledWith(creds.appId, expect.any(Function));
    const client = vi.mocked(observer.onReady).mock.calls[0]![0];
    expect(Object.keys(client).sort()).toEqual(["selfOpenId", "send"]);
    events().onMessage(event);
    events().onMessage({ ...event, chatId: "second" });
    expect(observer.onMessage).toHaveBeenCalledOnce();
    expect(legacy.onMessage).toHaveBeenCalledOnce();
    await client.send({ ...output, thread: true, messageId: event.messageId });
    expect(api.replyCard).toHaveBeenCalledWith("msg", expect.objectContaining({ schema: "2.0" }), {
      uuid: "a".repeat(32),
      reply_in_thread: true,
    });
    await client.send({ ...output, chatId: "daily", markdown: false });
    expect(api.sendText).toHaveBeenCalledWith("daily", output.text, "a".repeat(32));
    events().onError!(Error("private"));
    expect(observer.onError).toHaveBeenCalledWith();
    await expect(client.send({ ...output, chatId: "daily" })).rejects.toThrow("disconnected");
    expect(api.sendCard).not.toHaveBeenCalled();
    conn.close();
    conn.close();
    events().onMessage(event);
    expect(observer.onMessage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
  it("discards in-flight thread results on disconnect and revokes the old reader", async () => {
    const { sdk, observer, legacy, owner, api, events } = fixture();
    let done!: (value: unknown) => void;
    const threadHistory = vi.fn(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    Object.assign(api, { threadHistory });
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);
    events().onReady!();
    await vi.waitFor(() => expect(observer.onReady).toHaveBeenCalledOnce());
    const read = vi.mocked(observer.onReady).mock.calls[0]![0].history!;
    const page = read("omt_42", 10);
    events().onError!(Error("lost"));
    done({ items: [] });
    await expect(page).rejects.toThrow("disconnected");
    await expect(read("omt_42", 10)).rejects.toThrow("disconnected");
    expect(threadHistory).toHaveBeenCalledTimes(1);
    conn.close();
  });
  it("rejects missing identities and late resolution after close", async () => {
    const { sdk, observer, legacy, owner, api, events } = fixture();
    api.botOpenId.mockResolvedValueOnce("");
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);
    events().onReady!();
    await vi.waitFor(() => expect(observer.onError).toHaveBeenCalledOnce());
    events().onReady!();
    conn.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(observer.onReady).not.toHaveBeenCalled();
  });
});
