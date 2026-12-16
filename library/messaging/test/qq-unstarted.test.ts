import { expect, it, vi } from "vitest";
import type { QQGatewayHandlers } from "../src/qq-api.js";
import { QQConnector, QQ_PASSIVE_WINDOW_MS } from "../src/qq-connector.js";

const config = { appId: "fixture", appSecret: "unused" };
const ref = (id: string) => "group:a:" + id;

async function setup() {
  let now = QQ_PASSIVE_WINDOW_MS;
  const bot = {
    checkCredentials: vi.fn(),
    sendMessage: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => "file"),
  };
  const openGateway = vi.fn(async (_: unknown, _handlers: QQGatewayHandlers) => ({ close() {} }));
  const connector = new QQConnector(
    { openGateway, createClient: () => bot, fetchAttachment: vi.fn() },
    { now: () => now, tailFlushMs: 60_000 },
  );
  async function open() {
    const received: string[] = [];
    const connection = await connector.connect(config, {
      onMessage(msg) {
        received.push(msg.messageId);
      },
    });
    const gateway = openGateway.mock.calls.at(-1)![1];
    const fire = (messageId: string, sentAtMs = now) =>
      gateway.onMessage({ kind: "group", openid: "a", messageId, content: "hi", sentAtMs });
    return { connection, received, fire };
  }
  return { open, bot, client: await connector.createClient(config), tick: () => now++ };
}

it("reopens only listed, untouched refs and keeps ordinary reconnect deduplication", async () => {
  const { open, client } = await setup();
  const first = await open();
  for (const id of ["ordinary", "part", "done"]) await first.fire(id);
  first.connection.releaseUnstarted!([ref("part"), ref("done"), ref("done")]);
  await expect(client.replyText(ref("part"), "late")).rejects.toThrow(/only accepts replies/);
  await expect(client.sendText("group:a", "probe")).rejects.toThrow(/only accepts replies/);
  first.connection.close();
  const second = await open();
  for (const id of ["ordinary", "part", "done", "part"]) await second.fire(id);
  expect(second.received).toEqual([ref("part"), ref("done")]);
  second.connection.close();
  const third = await open();
  await third.fire("part");
  expect(third.received).toEqual([]);
  third.connection.close();
});

it("never reopens cancelled, expired or foreign anchors, even with overlapping connections", async () => {
  const { open, client, tick } = await setup();
  const first = await open();
  const second = await open();
  await first.fire("cancel");
  client.cancelReply!(ref("cancel"));
  await first.fire("expired", 1);
  await second.fire("foreign");
  tick();
  const refs = ["cancel", "expired", "foreign"].map(ref);
  first.connection.releaseUnstarted!(refs);
  first.connection.close();
  first.connection.releaseUnstarted!(refs);
  second.connection.close();
  const next = await open();
  for (const id of ["cancel", "expired", "foreign"]) await next.fire(id);
  expect(next.received).toEqual([]);
  next.connection.close();
});

it("keeps guards from the first enqueue through upload, pending failure tail and completed send", async () => {
  const { open, client, bot } = await setup();
  const first = await open();
  const ids = ["sent", "queued", "upload", "tail"];
  for (const id of ids) await first.fire(id);
  await client.replyText(ref("sent"), "ok");
  const file = { fileName: "example", data: Buffer.from("test") };
  bot.uploadFile.mockRejectedValueOnce(Error("failed"));
  await expect(client.sendFile("group:a", { ...file, replyRef: ref("tail") })).rejects.toThrow();
  let finish!: (value: string) => void;
  bot.uploadFile.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const upload = client.sendFile("group:a", { ...file, replyRef: ref("upload") });
  await Promise.resolve();
  expect(bot.uploadFile).toHaveBeenCalledTimes(2);
  const queued = client.replyText(ref("queued"), "outbound");
  first.connection.releaseUnstarted!(ids.map(ref));
  finish("file");
  await Promise.all([queued, upload]);
  first.connection.close();
  const next = await open();
  for (const id of ids) await next.fire(id);
  expect(next.received).toEqual([]);
  next.connection.close();
});
