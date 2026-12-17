import { expect, test, vi } from "vitest";
import type { QQGatewayHandlers, QQTransport } from "../src/qq-api.js";
import { withQQReceivers, type QQGatewayReceiver } from "../src/qq-connector.js";
import { receiverMedia } from "../src/qq-receiver-media.js";
import { normalizeDispatch } from "../src/qq-api.js";
test("NT image CDN is supported, not lookalikes or plain HTTP", async () => {
  const { base } = setup();
  vi.mocked(base.fetchAttachment).mockResolvedValue(Buffer.from("89504e470d0a1a0a", "hex"));
  const url = "https://multimedia.nt.qq.com.cn/download";
  const x = { contentType: "image/png", url };
  const reader = receiverMedia(base, [
    x,
    { ...x, url: "https://nt.qq.com.cn.bad.invalid/a" },
    { ...x, url: "http://nt.qq.com.cn/file" },
  ]);
  expect(await reader.read()).toEqual(["data:image/png;base64,iVBORw0KGgo=", "", ""]);
  expect(base.fetchAttachment).toHaveBeenCalledExactlyOnceWith(url, 2097152, "QQ media", true);
});

test("voice references survive absent audio URLs without fetching or treating files as speech", async () => {
  const { base } = setup();
  const evt = normalizeDispatch({
    op: 0,
    t: "C2C_MESSAGE_CREATE",
    d: {
      id: "v",
      author: { user_openid: "user" },
      attachments: [
        { content_type: "voice", asr_refer_text: "  青桐三十七  " },
        { content_type: " Audio/Silk ; rate=24000", asr_refer_text: "第二段" },
        { content_type: "voice", asr_refer_text: "  " },
        { content_type: "file", asr_refer_text: "伪转写" },
        null,
        { content_type: "voice", url: "https://test.qq.com/x", asr_refer_text: "a".repeat(8001) },
      ],
    },
  });
  const reader = receiverMedia(base, evt?.attachments ?? []);
  expect(reader.kinds).toEqual(["voice", "voice", "voice", "voice"]);
  expect(await reader.read()).toEqual(["青桐三十七", "第二段", "", "a".repeat(8000)]);
  expect(base.fetchAttachment).not.toHaveBeenCalled();
});

test("only the matching structured self tag is stripped; quotes, attachments and mixed mentions aren't control input", () => {
  const frame = {
    op: 0,
    t: "GROUP_MESSAGE_CREATE",
    d: {
      id: "m",
      group_openid: "room",
      author: { member_openid: "sender" },
      content: "<@ABC123> /new",
      mentions: [{ is_you: true, id: "ABC123" }],
    },
  };
  const read = (extra: object) =>
    normalizeDispatch({ ...frame, d: { ...frame.d, ...extra } }, () => true);
  expect(read({})).toMatchObject({ content: "/new", original: true, mentioned: true });
  expect(read({ content: "<@other> /new" })?.content).toBe("<@other> /new");
  for (const extra of [
    { message_type: 103 },
    { message_reference: { id: "other" } },
    { attachments: [{}] },
    { msg_elements: [{ content: "/new" }] },
    { mentions: [...frame.d.mentions, { id: "other" }] },
    { mentions: [] },
  ]) {
    expect(read(extra)?.original).toBeUndefined();
  }
});

test("full group frames require an enabled group and structured evidence", () => {
  const f = {
    op: 0,
    t: "GROUP_MESSAGE_CREATE",
    d: {
      id: "one",
      group_openid: "enabled",
      author: { member_openid: "a" },
      content: "@bot",
      mentions: [{ id: "abc", is_you: false }],
    },
  };
  expect(normalizeDispatch(f)).toBeNull();
  expect(normalizeDispatch(f, () => false)).toBeNull();
  expect(normalizeDispatch(f, (g) => g === "enabled")).toMatchObject({
    full: true,
    mentioned: false,
  });
  f.d.mentions[0]!.is_you = true;
  expect(normalizeDispatch(f, () => true)).toMatchObject({ mentioned: true });
  const onlyAt = (id: string, mentioned?: boolean) => id === "enabled" && mentioned === true;
  expect(normalizeDispatch(f, onlyAt)).toMatchObject({ full: true, mentioned: true });
  expect(normalizeDispatch(f)).toBeNull();
  f.d.mentions[0]!.id = " ";
  expect(normalizeDispatch(f, onlyAt)).toBeNull();
});
test("media blocks foreign hosts and oversized declarations, and rejects false image labels", async () => {
  const { base } = setup();
  vi.mocked(base.fetchAttachment).mockResolvedValue(Buffer.from("not an image"));
  const x = { contentType: "image/jpeg", url: "https://test.qq.com/file" };
  const reader = receiverMedia(base, [
    { ...x, url: "https://test.qq.com.bad.invalid/private" },
    { ...x, size: 3000000 },
    x,
    { ...x, contentType: "voice" },
  ]);
  expect(await reader.read()).toEqual(["", "", "", ""]);
  expect(base.fetchAttachment).toHaveBeenCalledOnce();
});

const config = { appId: "test", appSecret: "fake-secret" };
test("only a claimed chat suppresses legacy and can spend one original message", async () => {
  const { base, receiver, observer } = setup();
  const sendMessage = vi.fn(async () => {});
  vi.mocked(base.createClient).mockReturnValue({
    sendMessage,
    checkCredentials: vi.fn(),
    uploadFile: vi.fn(),
  });
  const onOwned = vi.fn();
  Object.assign(observer, { owns: (e: typeof event) => e.openid === "room", onOwned });
  const legacy = { onMessage: vi.fn() };
  await withQQReceivers(base, [receiver]).openGateway(config, legacy);
  const handlers = vi.mocked(base.openGateway).mock.calls[0]![1];
  await handlers.onMessage({ ...event });
  await handlers.onMessage({ ...event, openid: "other" });
  expect(legacy.onMessage).toHaveBeenCalledTimes(1);
  expect(legacy.onMessage).toHaveBeenCalledWith({ ...event, openid: "other" });
  const reply = onOwned.mock.calls[0]![1];
  await reply("ok");
  await expect(reply("twice")).rejects.toThrow("expired");
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
    kind: "group",
    openid: "room",
    msgId: "one",
    msgSeq: 1,
    content: "ok",
  });
});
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
