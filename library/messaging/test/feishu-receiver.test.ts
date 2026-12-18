import { describe, expect, it, vi } from "vitest";
import {
  inspectFeishuInboundEvent,
  normalizeFeishuInboundEvent,
  withFeishuReceivers,
  type FeishuInboundDiagnostic,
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

  it("preserves threadId, rootId and parentId metadata on topic replies without crashing", async () => {
    const { sdk, observer, legacy, owner, events } = fixture();
    const diagnostics: FeishuInboundDiagnostic[] = [];
    observer.onDiagnostic = (d) => diagnostics.push(d);
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);
    const topicReply: FeishuInboundEvent = {
      appId: creds.appId,
      tenantKey: "tenant_live",
      senderType: "user",
      chatId: "chat",
      chatType: "group",
      messageId: "om_topic_1",
      threadId: "omt_42",
      rootId: "om_root_42",
      parentId: "om_parent_41",
      messageType: "text",
      content: JSON.stringify({ text: "@_user_1 hello topic" }),
      mentions: [{ key: "@_user_1", name: "Bot", openId: "ou_bot" }],
    };
    await events().onMessage(topicReply);
    expect(observer.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "omt_42",
        rootId: "om_root_42",
        parentId: "om_parent_41",
        chatId: "chat",
        messageId: "om_topic_1",
      }),
    );
    expect(legacy.onMessage).not.toHaveBeenCalled();
    expect(diagnostics).toEqual([]);
    conn.close();
  });

  it("emits structured diagnostics for owned non-text message types without crashing or leaking to legacy", async () => {
    const { sdk, observer, legacy, owner, events } = fixture();
    const diagnostics: FeishuInboundDiagnostic[] = [];
    observer.onDiagnostic = (d) => diagnostics.push(d);
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);

    const samples: FeishuInboundEvent[] = [
      {
        chatId: "chat",
        chatType: "group",
        messageId: "om_img",
        messageType: "image",
        content: JSON.stringify({ image_key: "img_v3_123" }),
      },
      {
        chatId: "chat",
        chatType: "group",
        messageId: "om_file",
        messageType: "file",
        content: JSON.stringify({ file_key: "file_v3_1", file_name: "report.pdf" }),
      },
      {
        chatId: "chat",
        chatType: "group",
        messageId: "om_audio",
        messageType: "audio",
        content: JSON.stringify({ file_key: "audio_v3_1" }),
      },
      {
        chatId: "chat",
        chatType: "group",
        messageId: "om_post",
        messageType: "post",
        content: JSON.stringify({
          title: "Daily",
          content: [
            [
              { tag: "text", text: "status" },
              { tag: "img", image_key: "img_post_1" },
            ],
          ],
          files: [{ file_key: "f1", file_name: "a.txt" }],
        }),
      },
      {
        chatId: "chat",
        chatType: "group",
        messageId: "om_card",
        messageType: "interactive",
        content: JSON.stringify({ header: { title: { content: "Card Title" } } }),
      },
    ];

    for (const sample of samples) {
      await events().onMessage(sample);
    }

    expect(legacy.onMessage).not.toHaveBeenCalled();
    expect(observer.onMessage).toHaveBeenCalledTimes(samples.length);
    expect(diagnostics).toMatchObject([
      {
        kind: "non_text",
        messageType: "image",
        supportedByWorldText: false,
        media: { imageKey: "img_v3_123" },
      },
      {
        kind: "non_text",
        messageType: "file",
        supportedByWorldText: false,
        media: { fileKey: "file_v3_1", fileName: "report.pdf" },
      },
      {
        kind: "non_text",
        messageType: "audio",
        supportedByWorldText: false,
        media: { audioKey: "audio_v3_1" },
      },
      {
        kind: "non_text",
        messageType: "post",
        supportedByWorldText: false,
        media: { imageCount: 1, fileCount: 1 },
      },
      {
        kind: "non_text",
        messageType: "interactive",
        supportedByWorldText: false,
        media: { hasCardTitle: true },
      },
    ]);

    // Unowned non-text events still pass through to legacy bridge untouched.
    await events().onMessage({ ...samples[0]!, chatId: "unmanaged_chat" });
    expect(legacy.onMessage).toHaveBeenCalledOnce();
    conn.close();
  });

  it("tolerates missing optional fields, malformed JSON, and observer exceptions gracefully", async () => {
    const { sdk, observer, legacy, owner, events } = fixture();
    const diagnostics: FeishuInboundDiagnostic[] = [];
    observer.onDiagnostic = (d) => diagnostics.push(d);
    const conn = await withFeishuReceivers(sdk, [owner]).connect(creds, legacy);

    // Partial live payload missing optional fields & carrying invalid JSON content.
    await events().onMessage({
      chatId: "chat",
      chatType: "group",
      messageId: "om_partial",
      messageType: "text",
      content: "{broken-json",
      threadId: "   ",
      mentions: [
        null as unknown as NonNullable<FeishuInboundEvent["mentions"]>[number],
        { key: "@_user_1", name: "User" },
      ],
    });
    expect(observer.onMessage).toHaveBeenCalledWith({
      chatId: "chat",
      chatType: "group",
      messageId: "om_partial",
      messageType: "text",
      content: "{broken-json",
      mentions: [{ key: "@_user_1", name: "User" }],
    });
    expect(diagnostics[0]).toMatchObject({
      kind: "malformed",
      messageType: "text",
      reason: "invalid_text_content",
      hasThreadId: false,
    });

    // Missing required fields (chatId/messageId) yields diagnostic and does not throw.
    await events().onMessage({
      chatId: "",
      chatType: "group",
      messageId: "",
      messageType: "text",
      content: "{}",
    });
    expect(diagnostics.at(-1)).toMatchObject({
      kind: "malformed",
      reason: "missing_required_fields",
    });

    // Observer throwing does not crash the SDK callback.
    vi.mocked(observer.onMessage).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await expect(
      Promise.resolve(
        events().onMessage({
          chatId: "chat",
          chatType: "group",
          messageId: "om_throw",
          messageType: "text",
          content: JSON.stringify({ text: "hi" }),
        }),
      ),
    ).resolves.toBeUndefined();
    expect(diagnostics.at(-1)).toMatchObject({
      kind: "malformed",
      reason: "observer_rejected",
    });

    // Pure helpers tolerate null/garbage safely.
    expect(normalizeFeishuInboundEvent(null)).toBeNull();
    expect(
      inspectFeishuInboundEvent({
        chatId: "chat",
        chatType: "group",
        messageId: "m1",
        messageType: "post",
        content: "not-json",
      }),
    ).toMatchObject({ kind: "non_text", messageType: "post", reason: "malformed_post_content" });
    conn.close();
  });
});
