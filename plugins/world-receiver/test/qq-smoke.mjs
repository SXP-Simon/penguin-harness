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
  send: true,
  sendMedia: true,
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
  const proactive = [];
  const mediaTrace = [];
  let registering;
  let allow = true;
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
    if (
      url === "https://api.bot.qq.com/v2/groups/same/bot_state" ||
      url === "https://api.bot.qq.com/v2/users/same/info"
    ) {
      assert.equal(init.method, "GET");
      mediaTrace.push([url.split("/")[4], "check"]);
      return Response.json({
        allow_proactive_msg: allow,
        recv_msg_setting: "all",
        username: "hidden-profile",
      });
    }
    if (
      url === "https://api.bot.qq.com/v2/groups/same/files" ||
      url === "https://api.bot.qq.com/v2/users/same/files"
    ) {
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      const channel = url.split("/")[4];
      const body = JSON.parse(init.body);
      mediaTrace.push([channel, "register", body]);
      await registering?.();
      return Response.json({ file_info: channel + "-" + body.file_type });
    }
    if (
      url === "https://api.bot.qq.com/v2/groups/same/messages" ||
      url === "https://api.bot.qq.com/v2/users/same/messages"
    ) {
      assert.equal(init.method, "POST");
      const channel = url.split("/")[4];
      const body = JSON.parse(init.body);
      if (body.msg_type === 7) mediaTrace.push([channel, "message", body]);
      else proactive.push([channel, body]);
      return Response.json({ id: "test-ack" });
    }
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
    const inspect = () => call("ls", { on: group.on });
    const target = { on: group.on, scopeId: (await inspect()).key };
    const privateScope = { on: dm.on, scopeId: (await call("ls", { on: dm.on })).key };
    const read = await call("permissions", target);
    assert.equal(read.permissions.proactive, "allowed");
    assert.doesNotMatch(JSON.stringify(read), /hidden-profile|same/);
    const send = (o, key) => call("send", { ...o, text: "test", idempotencyKey: key.repeat(64) });
    await send(target, "1");
    await assert.rejects(send(target, "1"), /duplicate_output/);
    // Exercise the actual binary operator route and both QQ scenes, even
    // when they have the same raw identifier. No file handle may escape.
    const upload = async (scope, key, kind, name, body) => {
      const meta = { ...scope, kind, name, idempotencyKey: key.repeat(64) };
      const r = await original("http://127.0.0.1:" + process.env.WORLD_PORT + "/v1/media", {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.WORLD_TOKEN,
          "content-type": "application/octet-stream",
          "x-world-media": Buffer.from(JSON.stringify(meta)).toString("base64url"),
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      const packet = await r.json();
      if (!r.ok) throw Error(packet.error);
      assert.deepEqual(packet, {
        simulated: false,
        data: { scopeId: scope.scopeId, sent: meta.idempotencyKey },
      });
    };
    const parts = [
      ["image", "p.jpeg", 1, Buffer.from("ffd8ffd9", "hex")],
      ["voice", "v.silk", 3, Buffer.from("#!SILK_V3\x01\0x")],
      ["file", "资料.txt", 4, Buffer.from("test")],
    ];
    let index = 5;
    for (const [scope, channel] of [
      [target, "groups"],
      [privateScope, "users"],
    ]) {
      for (const [kind, name, type, bytes] of parts) {
        mediaTrace.length = 0;
        const key = (index++).toString(16);
        await upload(scope, key, kind, name, bytes);
        await assert.rejects(upload(scope, key, kind, name, bytes), /duplicate_output/);
        assert.deepEqual(mediaTrace, [
          [channel, "check"],
          [
            channel,
            "register",
            {
              file_type: type,
              file_name: name,
              file_data: bytes.toString("base64"),
              srv_send_msg: false,
            },
          ],
          [channel, "check"],
          [channel, "message", { msg_type: 7, media: { file_info: channel + "-" + type } }],
        ]);
      }
    }
    mediaTrace.length = 0;
    registering = async () => {
      frame(sockets[1], "GROUP_BOT_PROACTIVE_MSG_CHANGE", 11, {
        timestamp: 1,
        allow_proactive_msg: false,
      });
      await until(async () => (await inspect()).permissions.proactive === "denied");
    };
    await assert.rejects(
      upload(target, "b", "file", "late.txt", Buffer.from("late")),
      /send_denied/,
    );
    registering = undefined;
    assert.equal((await inspect()).output.scope, undefined);
    assert.deepEqual(
      mediaTrace.map((t) => t[1]),
      ["check", "register"],
    );
    frame(sockets[1], "GROUP_BOT_RECV_SCOPE_CHANGE", 12, {
      timestamp: 2,
      recv_msg_setting: "only_mention",
    });
    await until(async () => (await inspect()).permissions.receive === "only_mention");
    assert.equal((await inspect()).permissions.proactive, "denied");
    await assert.rejects(send(target, "2"), /send_not_enabled/);
    await send(privateScope, "3");
    frame(sockets[1], "C2C_MSG_REJECT", 13, { openid: "same", timestamp: 3 });
    await until(async () => (await call("ls", { on: dm.on })).permissions.proactive === "denied");
    frame(sockets[1], "GROUP_BOT_PROACTIVE_MSG_CHANGE", 14, {
      timestamp: 4,
      allow_proactive_msg: true,
    });
    await until(async () => (await inspect()).permissions.proactive === "allowed");
    assert.deepEqual((await inspect()).output.scope.media.kinds, ["image", "voice", "file"]);
    assert.deepEqual(
      mediaTrace.filter((t) => t[1] === "message"),
      [],
    );
    console.log("PASS: six media routes, deduplication and in-flight revocation without replay");
    allow = false;
    await assert.rejects(send(target, "4"), /send_denied/);
    assert.deepEqual(proactive, [
      ["groups", { msg_type: 0, content: "test" }],
      ["users", { msg_type: 0, content: "test" }],
    ]);
    assert.equal(received.length, 4);
    console.log(
      "PASS: QQ permission updates, fresh checks, independent active group and private output",
    );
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
