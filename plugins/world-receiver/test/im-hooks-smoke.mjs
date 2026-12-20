// Explicitly opt in to two model Tasks and one Session creation. No QQ network.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { host } from "./qq-host.mjs";
import { hookHost, until, trace } from "./hook-host.mjs";
import { normalizeDispatch } from "../../../library/messaging/dist/qq-api.js";
import { withQQReceivers } from "../../../library/messaging/dist/qq-connector.js";

const [world, trigger] = process.argv.slice(2);
assert.ok(
  world && trigger && process.env.IM_SMOKE,
  "Pass trusted World and Trigger checkouts and an isolated IM_SMOKE configuration",
);
const config = JSON.parse(process.env.IM_SMOKE);
delete process.env.IM_SMOKE;
const history = (id) => trace(config.port, id);
for (const id of [config.chat, config.study])
  assert.equal((await history(id)).tasks, 0, "require fresh sessions");
const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
const { digest, channelKey } = await import(pathToFileURL(resolve(world, "src/event.mjs")).href);
const appId = "12345";
const bot = "qq-" + digest(["qq", appId]).slice(0, 24);
const key = (group) =>
  channelKey({
    platform: "qq",
    bot,
    kind: "group",
    peer: qqPeer(appId, "group", group),
    topic: null,
  });
const channels = [
  {
    name: "group4",
    kind: "group",
    peer: qqPeer(appId, "group", "four"),
    receive: "mention",
    exclusive: true,
  },
  {
    name: "group5",
    kind: "group",
    peer: qqPeer(appId, "group", "five"),
    receive: "all",
    reply: { subscription: "chat", consumer: "agent" },
    controllers: [digest([key("five"), "member"])],
  },
];
await host(world, { appId, alias: "qq1", channels }, async ({ receiver }) => {
  const replies = [];
  let wire;
  const transport = withQQReceivers(
    {
      async openGateway(_, handlers) {
        wire = handlers;
        return { close() {} };
      },
      createClient() {
        return {
          async sendMessage({ kind, openid, msgId, content }) {
            replies.push([kind, openid, msgId, content.trim()]);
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
        assert.fail("legacy path received an exclusive event");
      },
    },
  );
  try {
    wire.onReady();
    const deliver = async (group, id, text, at = true, sender = "member", extra = {}) => {
      const event = normalizeDispatch(
        {
          op: 0,
          t: group === "four" && at ? "GROUP_AT_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE",
          d: {
            id,
            group_openid: group,
            author: { member_openid: sender },
            content: at && group === "five" ? "<@ABC> " + text : text,
            mentions: at && group === "five" ? [{ id: "ABC", is_you: true }] : [],
            ...extra,
          },
        },
        wire.receivesGroup,
      );
      if (event) await wire.onMessage(event);
      return event;
    };
    // The gateway can see a message before the operator creates any hooks.
    // Replaying that exact frame later must not reset a newly bound Session.
    await deliver("five", "pre-hook", "/new");
    await hookHost({ ...config, trigger }, async ({ log, current, observations, restart }) => {
      const count = (status) => log.filter((x) => x.status === status).length;
      const wait = async (status, n) =>
        until(() => {
          const failure = log.find((x) =>
            /failed|unavailable|unconfirmed|timeout|incomplete|expired|unsafe_session|session_busy|reply_not_available/.test(
              x.status,
            ),
          );
          if (failure) throw Error("unexpected " + failure.status);
          return count(status) >= n;
        }, 55000);
      console.log("3 hooks ready, reverse lookups and observer grant checked");
      await deliver("five", "pre-hook", "/new");
      await wait("control_refused", 2);
      assert.equal((await current()).version, 1);
      assert.equal(count("rotated"), 0);
      assert.equal(replies.length, 0);
      console.log("pre-hook control replay refused on both feeds");
      assert.equal(await deliver("four", "silent", "outside", false), null);
      await deliver("four", "at4", "four");
      await deliver("five", "plain", "five", false);
      await wait("observed", 2);
      assert.equal(replies.length, 0);
      await deliver("five", "before", "联调测试，请只回复「D52」");
      await wait("replied", 1);
      console.log("first Task returned to origin");
      await deliver("five", "forbidden", "/new", true, "other");
      await deliver("five", "quote", "/new", true, "member", {
        message_reference: { message_id: "before" },
      });
      await wait("control_refused", 6);
      assert.equal((await current()).version, 1);
      for (let i = 0; i < 2; i++) await deliver("five", "control", "/new");
      await wait("rotated", 1);
      const rotated = await current();
      assert.ok(rotated.version === 2 && ![config.chat, config.study].includes(rotated.session));
      await deliver("five", "after", "联调测试，请只回复「E52」");
      await wait("replied", 2);
      await wait("observed", 4);
      const rows = await observations();
      const texts = (name) => rows.find((h) => h.name === name).messages.map((e) => e.text);
      assert.deepEqual(texts("reference"), ["four"]);
      assert.deepEqual(texts("study"), [
        "five",
        "联调测试，请只回复「D52」",
        "联调测试，请只回复「E52」",
      ]);
      assert.equal(count("rotated"), 1);
      assert.equal(count("completed_without_reply"), 0);
      assert.ok(
        JSON.stringify(replies) ===
          JSON.stringify([
            ["group", "five", "before", "D52"],
            ["group", "five", "after", "E52"],
          ]),
        "unexpected reply content or destination",
      );
      await restart();
      for (const [session, marker] of [
        [config.chat, "D52"],
        [rotated.session, "E52"],
        [config.study, null],
      ]) {
        const { tasks, inputs } = await history(session);
        assert.equal(tasks, marker ? 1 : 0);
        assert.equal(inputs.length, tasks);
        if (marker) assert.ok(inputs[0]?.includes(marker), "wrong Session history");
      }
      console.log("PASS 2 scopes, 3 hooks, 4 observations, 2 model replies, 1 rotation, 1 restart");
    });
  } finally {
    conn.close();
  }
});
