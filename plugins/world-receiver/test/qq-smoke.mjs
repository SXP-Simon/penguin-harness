// Full transport on a loopback WebSocket, with QQ HTTPS endpoints stubbed.
// A connection to anything except the local operator service is forbidden.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { host } from "./qq-host.mjs";

const { WebSocketServer } = createRequire(
  new URL("../../../packages/server/package.json", import.meta.url),
)("ws");
assert.ok(process.argv[2], "Pass a trusted World checkout");
const world = resolve(process.argv[2]);
const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
const appId = "1001";
const channels = ["group", "private"].map((kind) => ({
  ...(kind === "private" ? { media: { subscription: "dm", consumer: "agent" } } : {}),
  ...(kind === "group" ? { receive: "all" } : {}),
  name: kind,
  kind,
  peer: qqPeer(appId, kind, "same"),
}));
channels.push({
  name: "limited",
  kind: "group",
  peer: qqPeer(appId, "group", "limited"),
  exclusive: true,
});
const credentials = { appId, appSecret: "offline" };
const frame = (socket, t, s, extra = {}) =>
  socket.send(
    JSON.stringify({
      op: 0,
      t,
      s,
      d: {
        id: "msg+/=",
        group_openid: "same",
        author: { member_openid: "sender", user_openid: "same" },
        content: t === "C2C_MESSAGE_CREATE" ? "dm" : "group",
        ...extra,
        ...(t === "C2C_MESSAGE_CREATE"
          ? {
              attachments: [
                { content_type: "image/jpeg", url: "https://test.qpic.cn/x?secret" },
                {
                  content_type: "voice",
                  asr_refer_text: "语音文本",
                },
                { content_type: "file", url: "https://test.qq.com/text", filename: "private.txt" },
                { content_type: "audio/silk", asr_refer_text: "  " },
              ],
            }
          : {}),
      },
    }),
  );

await host(world, { appId, channels, alias: "qq1" }, async ({ transport, call }) => {
  const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(gateway, "listening");
  const original = globalThis.fetch;
  const sockets = [];
  const received = [];
  const requests = [];
  const downloads = [];
  let connection;
  let ready = 0;
  globalThis.fetch = async (url, init) => {
    if (url === "https://test.qpic.cn/x?secret" || url === "https://test.qq.com/text") {
      assert.equal(init.redirect, "error");
      assert.ok(!init.headers.authorization);
      downloads.push(url);
      return new Response(
        url.endsWith("text") ? "文件正文" : Buffer.from("89504e470d0a1a0a", "hex"),
      );
    }
    if (url === "https://api.bot.qq.com/app/getAppAccessToken")
      return Response.json({ access_token: "local", expires_in: 7200 });
    if (url === "https://api.bot.qq.com/gateway")
      return Response.json({ url: "ws://127.0.0.1:" + gateway.address().port });
    assert.equal(url, "http://127.0.0.1:" + process.env.WORLD_PORT + "/v1");
    return original(url, init);
  };
  gateway.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => {
      const f = JSON.parse(String(raw));
      requests.push(f);
      if (f.op === 1) socket.send(JSON.stringify({ op: 11 }));
      if (f.op === 2 || f.op === 6)
        socket.send(
          JSON.stringify({
            op: 0,
            t: f.op === 2 ? "READY" : "RESUMED",
            s: f.op === 2 ? 1 : 6,
            d: { session_id: "test" },
          }),
        );
    });
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 250 } }));
  });
  async function until(condition) {
    for (let i = 0; i < 200; i++) {
      if (await condition()) return;
      await delay(30);
    }
    throw Error("gateway test timed out");
  }
  try {
    const handlers = { onMessage: (e) => received.push(e), onReady: () => ready++ };
    connection = await transport.openGateway(credentials, handlers);
    await until(() => ready === 1);
    await assert.rejects(transport.openGateway(credentials, handlers), /receiver_busy/);
    assert.equal(sockets.length, 1);
    assert.deepEqual(
      (await call("ls")).map((x) => x.on),
      ["qq1"],
    );
    assert.equal((await call("ls", { on: "qq1" })).length, 3);
    await assert.rejects(call("ls", { on: "qq/group" }), /unknown_channel/);
    const group = { on: "qq1/group", match: "mention", subscription: "group", consumer: "agent" };
    const dm = { on: "qq1/private", match: "message", subscription: "dm", consumer: "agent" };
    const passive = { ...group, match: "message", subscription: "observe" };
    for (const spec of [group, dm, passive]) await call("subscriptions.create", spec);
    frame(sockets[0], "GROUP_MESSAGE_CREATE", 2);
    frame(sockets[0], "C2C_MESSAGE_CREATE", 3);
    frame(sockets[0], "GROUP_AT_MESSAGE_CREATE", 4);
    frame(sockets[0], "GROUP_AT_MESSAGE_CREATE", 5);
    await until(() => received.length === 3 && requests.some((f) => f.op === 1));
    const first = await call("inbox.pull", group);
    const plain = await call("inbox.pull", passive);
    assert.equal(plain.event.mentioned, false);
    assert.equal(first.event.mentioned, true);
    assert.equal(first.event.eventId, plain.event.eventId);
    assert.equal((await call("ls", { on: group.on })).fullEventObserved, true);
    await call("inbox.ack", { ...passive, deliveryId: plain.deliveryId });
    assert.equal(await call("inbox.pull", passive), null);
    const second = await call("inbox.pull", dm);
    assert.deepEqual(downloads, []);
    assert.deepEqual(second.event.media, ["image", "voice", "file", "voice"]);
    assert.doesNotMatch(JSON.stringify(second), /secret|private.txt|语音文本/);
    const media = await call("media.read", {
      subscription: "dm",
      consumer: "agent",
      eventId: second.event.eventId,
      deliveryId: second.deliveryId,
    });
    assert.deepEqual(media.parts, [
      "data:image/png;base64,iVBORw0KGgo=",
      "语音文本",
      "文件正文",
      "",
    ]);
    assert.equal(downloads.length, 2);
    const request = { ...dm, eventId: second.event.eventId, deliveryId: second.deliveryId };
    await assert.rejects(call("media.read", { ...request, consumer: "foreign" }));
    assert.equal(first.event.text, "group");
    assert.equal(second.event.text, "dm");
    assert.notEqual(first.event.key, second.event.key);
    await call("inbox.ack", { ...group, deliveryId: first.deliveryId });
    sockets[0].send(JSON.stringify({ op: 7 }));
    await until(() => ready === 2);
    assert.equal(requests.find((f) => f.op === 6)?.d.seq, 5);
    frame(sockets[1], "GROUP_AT_MESSAGE_CREATE", 7);
    await until(() => received.length === 4);
    assert.equal(await call("inbox.pull", group), null);
    assert.deepEqual(await call("inbox.pull", dm), second);
    await call("inbox.ack", request);
    await assert.rejects(call("media.read", request), /no_media_access/);
    assert.equal((await call("status")).gaps, 1);
    assert.equal((await call("status")).connection, "ready");
    const limited = { ...group, on: "qq1/limited", subscription: "limited" };
    await call("subscriptions.create", limited);
    const input = { group_openid: "limited", content: "@bot hello" };
    frame(sockets[1], "GROUP_MESSAGE_CREATE", 8, { ...input, id: "ordinary" });
    frame(sockets[1], "GROUP_MESSAGE_CREATE", 9, {
      ...input,
      id: "actual",
      mentions: [{ id: "bot", is_you: true }],
    });
    let tagged;
    await until(async () => Boolean((tagged = await call("inbox.pull", limited))));
    assert.equal(tagged.event.mentioned, true);
    assert.equal(tagged.event.text, input.content);
    await call("inbox.ack", { ...limited, deliveryId: tagged.deliveryId });
    assert.equal(await call("inbox.pull", limited), null);
    // A GROUP_AT event ordinarily also enters the legacy handler. A pure
    // observation scope can claim it without owning a send callback.
    frame(sockets[1], "GROUP_AT_MESSAGE_CREATE", 10, { ...input, id: "exclusive" });
    await until(async () => !!(await call("inbox.pull", limited)));
    const [only] = await call("inbox.pending", limited);
    assert.equal(only.replyAvailable, false);
    assert.equal(only.event.text, input.content);
    assert.equal((await call("ls", { on: limited.on })).exclusive, true);
    assert.equal(received.length, 4);
    connection.close();
    await assert.rejects(call("inbox.pull", dm), /no_access/);
    assert.equal((await call("status")).connection, "idle");
    console.log("PASS: one socket per binding, heartbeat, DM/@ isolation, RESUME, replay, unbind");
  } finally {
    connection?.close();
    globalThis.fetch = original;
    for (const socket of sockets) socket.terminate();
    gateway.close();
  }
});
