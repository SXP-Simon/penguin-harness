import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { accessPolicy, type Access } from "../src/qq-access.js";
// @ts-expect-error The standalone test fixture has no declaration file.
import { qqFieldWire } from "./qq-field-wire.mjs";

const room = { kind: "group", openid: "one", senderOpenid: "sender" };
const other = { ...room, openid: "two" };
const dm = { kind: "c2c", openid: "one", senderOpenid: "one" };
const marker = { ...room, original: true, messageId: "same", content: "marker" };
const file = { kind: "file" as const, name: "report.txt", data: Buffer.from("approved") };
const sha256 = createHash("sha256").update(file.data).digest("hex");
const live = () => true;
function fixture() {
  let access!: Access;
  const replies: ((text: string) => Promise<void>)[] = [];
  const observer = {
    onReady: vi.fn(),
    onAccess: (a: Access) => (access = a),
    onError: vi.fn(),
    onPermission: vi.fn(),
    owns: vi.fn(live),
    receivesGroup: vi.fn(live),
    onOwned: vi.fn((_: unknown, reply: (text: string) => Promise<void>) => replies.push(reply)),
  };
  const commit = vi.fn(async (current: () => boolean) => expect(current()).toBe(true));
  const client = {
    sendMessage: vi.fn(async () => {}),
    permissions: vi.fn(async () => ({ allow: false })),
    prepareMedia: vi.fn(async (_kind, _id, _file, current) => {
      expect(current()).toBe(true);
      return commit;
    }),
  };
  const wire = qqFieldWire({
    client,
    observer,
    targets: [room, other, dm].map(({ kind, openid, senderOpenid }) => ({
      kind,
      openid,
      senders: [senderOpenid],
    })),
    media: [{ ...room, type: file.kind, name: file.name, sha256 }],
  });
  wire.handlers.onReady();
  const upload = (data = file.data) =>
    access.prepareMedia!("group", "one", { ...file, data }, live);
  return { ...wire, client, observer, replies, access, upload, commit };
}

it("admits only exact original authorized messages, once per marker and scoped delivery", async () => {
  const { allow, handlers, observer, replies } = fixture();
  for (const target of [room, other, dm]) allow({ ...target, text: marker.content });
  for (const change of [
    { original: undefined },
    { quoted: "quote" },
    { attachments: [] },
    { media: ["image"] },
    { content: "prefix marker" },
    { content: " marker" },
    { content: "marker\n" },
    { senderOpenid: "other" },
    { openid: "third" },
    { full: true, mentioned: false },
    { kind: "c2c" },
    { messageId: "" },
  ])
    handlers.onMessage({ ...marker, messageId: "malformed-" + Object.keys(change)[0], ...change });
  expect(observer.owns).not.toHaveBeenCalled();
  observer.owns.mockReturnValueOnce(false);
  allow({ ...room, text: "unowned" });
  handlers.onMessage({ ...marker, messageId: "unowned", content: "unowned" });
  expect(observer.onOwned).not.toHaveBeenCalled();
  const full = Object.freeze({ ...marker, full: true, mentioned: true });
  handlers.onMessage(full);
  handlers.onMessage({ ...marker, messageId: "again" });
  allow({ ...room, text: "second" });
  handlers.onMessage({ ...marker, content: "second" });
  handlers.onMessage({ ...marker, ...other });
  handlers.onMessage({ ...marker, ...dm });
  expect(observer.onOwned.mock.calls[0]![0]).toEqual(full);
  expect(replies).toHaveLength(3);
  await expect(replies[0]!("unapproved")).rejects.toThrow("field_denied");
  expect(() => allow({ ...room, text: marker.content })).toThrow("field_denied");
});

it("burns IDs before the step opens and defers only an immutable approved candidate", () => {
  const { handlers, capture, observer, allow } = fixture();
  const command = { ...marker, content: "/new" };
  handlers.onMessage(command);
  allow({ ...room, text: "/new" });
  expect(capture(command)).toBeUndefined();
  const next = { ...command, messageId: "fresh" };
  const deliver = capture(next);
  next.content = "other";
  expect(observer.onOwned).not.toHaveBeenCalled();
  deliver();
  deliver();
  expect(observer.onOwned).toHaveBeenCalledOnce();
  expect(observer.onOwned.mock.calls[0]![0]).toEqual({ ...command, messageId: "fresh" });
});

it("a deferred command cannot cross a handshake or renew its original deadline", () => {
  vi.useFakeTimers();
  try {
    const { handlers, capture, observer, allow } = fixture();
    allow({ ...room, text: marker.content });
    const first = capture(marker);
    handlers.onError();
    handlers.onReady();
    first();
    const second = capture({ ...marker, messageId: "next" });
    vi.advanceTimersByTime(60000);
    second();
    expect(observer.onOwned).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("binds one reply to the source, consuming even failed or interrupted attempts", async () => {
  const { allow, handlers, client, replies, close } = fixture();
  for (const text of ["a", "b", "c", "d"]) {
    allow({ ...room, text, reply: "ok" });
    handlers.onMessage({ ...marker, messageId: text, content: text });
  }
  await expect(replies[0]!("ok ")).rejects.toThrow("field_denied");
  await expect(replies[0]!("ok")).rejects.toThrow("field_denied");
  client.sendMessage.mockRejectedValueOnce(Error("private details"));
  const result = replies[1]!("ok");
  await expect(replies[1]!("ok")).rejects.toThrow("field_denied");
  await expect(result).rejects.toThrow("send_unconfirmed");
  await replies[2]!("ok");
  expect(client.sendMessage).toHaveBeenLastCalledWith({
    kind: "group",
    openid: "one",
    msgId: "c",
    msgSeq: 1,
    content: "ok",
  });
  handlers.onError();
  handlers.onReady();
  await expect(replies[3]!("ok")).rejects.toThrow("field_denied");
  expect(client.sendMessage).toHaveBeenCalledTimes(2);
  close();
  handlers.onReady();
  expect(() => allow({ ...room, text: "more" })).toThrow("field_denied");
});

it("reveals only a successful private proposal code and requires separate exact admission", async () => {
  const { allow, handlers, replies, client } = fixture();
  const code = "a".repeat(24);
  const onConfirm = vi.fn();
  const confirmPrefix = "approved summary\n请在 5 分钟内于本私聊直接发送 /confirm ";
  const reply = { confirmPrefix, onConfirm };
  expect(() => allow({ ...room, text: "bad", reply })).toThrow("field_denied");
  const summary = confirmPrefix + code;
  for (const [i, body] of [
    "other" + summary,
    summary + "b",
    confirmPrefix + "z".repeat(24),
    summary,
    summary,
  ].entries()) {
    const text = "proposal" + i;
    allow({ ...dm, text, reply });
    handlers.onMessage({ ...marker, ...dm, messageId: text, content: text });
    if (i === 3) client.sendMessage.mockRejectedValueOnce(Error("lost"));
    const sent = replies[i]!(body);
    if (i !== 4) {
      await expect(sent).rejects.toThrow();
      expect(onConfirm).not.toHaveBeenCalled();
    } else await sent;
  }
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith(code);
  const text = "/confirm " + code;
  const confirmation = { ...marker, ...dm, content: text };
  handlers.onMessage(confirmation);
  expect(replies).toHaveLength(5);
  allow({ ...dm, text });
  handlers.onMessage({
    ...confirmation,
    messageId: "wrong",
    content: "/confirm " + "b".repeat(24),
  });
  expect(replies).toHaveLength(5);
  handlers.onMessage(confirmation);
  expect(replies).toHaveLength(5);
  handlers.onMessage({ ...confirmation, messageId: "fresh" });
  expect(replies).toHaveLength(6);
});

it("restricts permission reads, forwards changes, and invalidates prior uploads", async () => {
  const { handlers, observer, access, upload, client, commit } = fixture();
  expect(await access.permissions("group", "one")).toEqual({ allow: false });
  await expect(access.permissions("group", "other")).rejects.toThrow("field_denied");
  expect(client.permissions).toHaveBeenCalledOnce();
  await expect(access.sendProactive("group", "one", "text", live)).rejects.toThrow("send_denied");
  const send = await upload();
  const change = { kind: "group", openid: "one", timestamp: 1, allow: false };
  handlers.onPermission({ ...change, openid: "other" });
  handlers.onPermission(change);
  expect(observer.onPermission).toHaveBeenCalledExactlyOnceWith(change);
  await expect(send(live)).rejects.toThrow("field_denied");
  expect(commit).not.toHaveBeenCalled();
});

it("checks recipient, kind, name and byte digest before any registration or delivery", async () => {
  const { access, upload, client, commit } = fixture();
  await expect(access.prepareMedia!("group", "two", file, live)).rejects.toThrow();
  await expect(
    access.prepareMedia!("group", "one", { ...file, kind: "voice" }, live),
  ).rejects.toThrow();
  await expect(
    access.prepareMedia!("group", "one", { ...file, name: "other" }, live),
  ).rejects.toThrow();
  await expect(upload(Buffer.from("other"))).rejects.toThrow();
  expect(client.prepareMedia).not.toHaveBeenCalled();
  const bytes = Buffer.from(file.data);
  const pending = upload(bytes);
  bytes.fill(0);
  await expect(upload()).rejects.toThrow();
  const send = await pending;
  expect(client.prepareMedia.mock.calls[0]![2].data).toEqual(file.data);
  await send(live);
  await expect(send(live)).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
});

it.each([false, true])("honors Receiver's second permission check (%s)", async (allow) => {
  const { access, client, commit } = fixture();
  const peer = createHash("sha256")
    .update(JSON.stringify(["qq", "42", "group", "one"]))
    .digest("hex");
  let guarded!: Access;
  const policy = accessPolicy(
    "42",
    [{ kind: "group", peer, permissions: true, send: true, sendMedia: true }],
    live,
    {
      access(value) {
        guarded = value;
      },
    },
  );
  policy.onAccess!(access);
  client.permissions.mockResolvedValueOnce({ allow: true }).mockResolvedValueOnce({ allow });
  const upload = () => guarded.prepareMedia!("group", "one", file, live);
  const query = () => guarded.permissions("group", "one");
  await expect(upload()).rejects.toThrow("send_denied");
  await query();
  const send = await upload();
  await query();
  if (allow) await send(live);
  else await expect(send(live)).rejects.toThrow("send_denied");
  await expect(send(live)).rejects.toThrow("send_denied");
  expect(client.permissions).toHaveBeenCalledTimes(2);
  expect(client.prepareMedia).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledTimes(allow ? 1 : 0);
});
