// Offline. Real Receiver + World + Trigger. Only the gateway, Task and reply sink are fake.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { host } from "./qq-host.mjs";
import { normalizeDispatch } from "../../../library/messaging/dist/qq-api.js";
import { withQQReceivers } from "../../../library/messaging/dist/qq-connector.js";

const [world, trigger] = process.argv.slice(2);
assert.ok(world && trigger, "Pass trusted World and Trigger checkouts");
const load = (...parts) => import(pathToFileURL(resolve(...parts)).href);
const { qqPeer } = await load(world, "src/qq-receiver.mjs");
const { Routes } = await load(trigger, "plugins/world-trigger/src/routes.ts");
const { dispatch } = await load(trigger, "plugins/world-trigger/src/dispatch.ts");
const appId = "12345";
const channels = ["private", "group"].map((kind) => {
  const reply = { subscription: kind, consumer: "agent" };
  return { name: kind, kind, peer: qqPeer(appId, kind, "peer"), reply, media: reply };
});
await host(world, { appId, channels }, async ({ receiver, call }) => {
  const routes = new Routes(":memory:");
  const replies = [];
  let wire,
    downloads = 0;
  const transport = withQQReceivers(
    {
      async openGateway(_, handlers) {
        wire = handlers;
        return { close() {} };
      },
      async fetchAttachment() {
        downloads++;
        assert.fail("unexpected download");
      },
      createClient() {
        return {
          async sendMessage(msg) {
            replies.push([msg.kind, msg.msgId, msg.content]);
          },
        };
      },
    },
    [receiver],
  );
  const conn = await transport.openGateway(
    { appId, appSecret: "offline" },
    {
      onMessage() {
        assert.fail("legacy");
      },
    },
  );
  try {
    wire.onReady();
    for (const { name, reply } of channels) {
      const on = "qq/" + name;
      const match = name === "group" ? "mention" : "message";
      const { key } = await call("ls", { on });
      const rule = { name, ...reply, key, match, session: name, back: "origin" };
      if (name === "group")
        assert.throws(
          () => routes.set({ ...rule, session: "private" }),
          /session_belongs_to_another_channel/,
        );
      routes.set(rule);
      await call("subscriptions.create", { ...reply, on, match });
    }
    const deliver = async (group, id, asr, at = true) => {
      const event = normalizeDispatch(
        {
          op: 0,
          t: group ? "GROUP_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
          d: {
            id,
            group_openid: "peer",
            author: { user_openid: "peer", member_openid: "peer" },
            content: "",
            mentions: group && at ? [{ id: "bot", is_you: true }] : [],
            attachments: [{ content_type: "voice", asr_refer_text: asr }],
          },
        },
        wire.receivesGroup,
      );
      if (event) await wire.onMessage(event);
      return event;
    };
    assert.equal(await deliver(true, "silent", "普通群消息", false), null);
    for (const [id, voice] of [
      ["one", "私聊代号 37"],
      ["two", "  "],
    ]) {
      for (const group of [false, true]) {
        const asr = group && id === "one" ? "群聊代号 62" : voice;
        assert.ok(await deliver(group, id, asr));
        await deliver(group, id, asr);
      }
      for (const { name, reply } of channels) {
        const group = name === "group";
        const expected = group ? "群聊代号 62" : "私聊代号 37";
        const result = await dispatch(
          routes,
          name,
          {
            on: "qq/" + name,
            port: "7364",
            workspace: ".",
            agentId: "demo",
            projectId: "test",
            wait: "0",
          },
          async (task) => {
            assert.equal(task.sessionId, id === "one" ? undefined : name);
            const { attachments } = JSON.parse(task.text);
            assert.equal(attachments.length, 1);
            assert.equal(attachments[0].transcript, id === "one" ? "platform_asr" : "unavailable");
            assert.equal(attachments[0].content, id === "one" ? expected : "内容不可用，请勿猜测");
            return { sessionId: name, text: "ok-" + name };
          },
        );
        assert.equal(result.action, "replied");
        assert.equal(await call("inbox.pull", reply), null);
      }
    }
    assert.equal(downloads, 0);
    assert.deepEqual(
      replies,
      ["one", "two"].flatMap((id) => [
        ["c2c", id, "ok-private"],
        ["group", id, "ok-group"],
      ]),
    );
    console.log(
      "PASS: DM/group ASR, missing ASR, separate sessions, no duplicate or cross-origin replies",
    );
  } finally {
    conn.close();
    routes.close();
  }
});
