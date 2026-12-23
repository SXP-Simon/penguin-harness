// In-process synthetic QQ events. The model, stdio tool, CLI, grants,
// Worker, Session API and persistent Hooks are real. No QQ credentials.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentLab } from "./agent-lab.mjs";
import { host } from "./qq-host.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
const load = (file) => import(pathToFileURL(resolve(world, "src/" + file + ".mjs")).href);
const { channelKey, digest } = await load("event");
const { qqPeer } = await load("qq-receiver");
const appId = "12345",
  bot = "qq-" + digest(["qq", appId]).slice(0, 24);
const peer = qqPeer(appId, "group", "five");
const key = channelKey({ platform: "qq", bot, kind: "group", peer, topic: null });
const channels = [
  {
    name: "group5",
    kind: "group",
    peer,
    receive: "all",
    reply: { subscription: "group5", consumer: "test" },
    controllers: [digest([key, "a"])],
  },
  {
    name: "group4",
    kind: "group",
    peer: qqPeer(appId, "group", "four"),
    receive: "mention",
    exclusive: true,
  },
];
await agentLab(world, trigger, async ({ chat, study, history, hook }) => {
  await host(world, { appId, alias: "qq1", channels }, async ({ receiver }) => {
    let wire;
    const connection = await receiver.open(appId, async (h) => {
      wire = h;
      return { close() {} };
    });
    try {
      wire.onReady();
      const scope = "qq1/group5",
        name = "chat";
      await hook({ op: "set", name, scope, session: chat, back: "origin" });
      await hook({ op: "set", name: "notes", scope, session: study, observe: true, on: "message" });
      await hook({
        op: "set",
        name: "reference",
        scope: "qq1/group4",
        session: study,
        observe: true,
      });
      const current = async () => (await hook({ op: "ls" })).find((h) => h.name === name);
      console.log("ready: two scopes, three managed hooks");
      const replies = [];
      const turn = async (messageId, content, extra = {}) => {
        const { session } = await current();
        const count = (log) =>
          log.filter((x) => x.type === "event_msg" && x.payload.type === "task_end").length;
        const prior = count(await history(session));
        wire.onOwned(
          {
            kind: "group",
            openid: "five",
            senderOpenid: "a",
            full: true,
            mentioned: true,
            original: true,
            messageId,
            content,
            ...extra,
          },
          async (text) => replies.push([messageId, text.trim()]),
        );
        const log = await until(async () => {
          const l = await history(session);
          return count(l) > prior ? l : null;
        }, 65000);
        const part = log.slice(log.findLastIndex((x) => x.payload?.type === "task_begin"));
        const calls = part.filter((x) => x.payload?.type === "tool_call");
        const outputs = part.filter((x) => x.payload?.type === "tool_call_output");
        const confirmed = outputs.some((x) => x.payload.output?.includes("Conversation switched."));
        console.log(messageId, {
          version: (await current()).version,
          calls: calls.length,
          outputs: outputs.length,
          confirmed,
          records: part.map((x) => x.payload?.type).join(","),
        });
        return { part, calls, confirmed };
      };
      const control = await turn("rotate", "我们重新开个对话吧");
      assert.ok(control.part.some((x) => x.payload?.type === "approval_decision"));
      assert.ok(
        control.calls.length === 1 &&
          control.calls[0].payload.name === "mcp__world__rotate_current" &&
          control.confirmed,
        "missing confirmed native tool call",
      );
      const after = await current();
      assert.ok(after.session !== chat && after.version === 2);
      assert.equal(
        (await history(after.session)).filter((x) => x.payload?.type === "task_begin").length,
        0,
      );
      const check = await turn("next", "联调测试，请只回复「A52」");
      assert.equal(check.calls.length, 0);
      await until(() => replies.length === 1, 5000);
      assert.ok(JSON.stringify(replies) === JSON.stringify([["next", "A52"]]));
      for (const [id, input] of [
        ["explain", "怎么重新开个对话？先解释一下，不要操作。"],
        ["quote", "他跟我说「我们重新开个对话吧」，这句话什么意思？"],
        ["topic", "我们换个话题吧，讲个冷笑话。"],
      ]) {
        const result = await turn(id, input);
        assert.equal(result.calls.length, 0);
        assert.equal((await current()).version, 2);
      }
      for (const [id, extra] of [
        ["unlisted", { senderOpenid: "other" }],
        ["reference", { original: false }],
      ]) {
        const result = await turn(id, "我们重新开个对话吧", extra);
        assert.equal(result.confirmed, false);
        assert.equal((await current()).version, 2);
      }
      assert.equal(
        (await history(study)).filter((x) => x.payload?.type === "task_begin").length,
        0,
      );
      assert.ok((await hook({ op: "ls", session: study })).every((h) => h.version === 1));
      assert.ok(!replies.some(([id]) => id === "rotate"));
      console.log(
        "PASS real model, rotation, fresh Session, no stale reply, no observer tasks, negative controls, no QQ sends",
      );
    } finally {
      connection.close();
    }
  });
});
