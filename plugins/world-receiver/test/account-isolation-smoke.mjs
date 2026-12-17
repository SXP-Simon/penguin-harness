// No platform network or user configuration. Give four groups / topics
// and a private chat the very same upstream message id. Compare the actual
// user turns seen on the loopback model endpoint, not generated assurances.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentLab } from "./agent-lab.mjs";
import { loopbackModel } from "./loopback-model.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
const appId = "12345";
const qq = {
  appId,
  alias: "qq1",
  channels: ["four", "five", "dm"].map((name) => {
    const kind = name === "dm" ? "private" : "group";
    return {
      name,
      kind,
      peer: qqPeer(appId, kind, name === "dm" ? "four" : name),
      ...(kind === "group"
        ? { autoSession: true, receive: name === "five" ? "all" : "mention" }
        : {}),
      reply: { subscription: name, consumer: "penguin" },
    };
  }),
};

async function exercise({ hook, chat, study, history }) {
  await feishuHost(
    world,
    async ({ receiver, requests, inject }) => {
      let wire;
      const replies = [];
      const link = await receiver.open(appId, async (events) => {
        wire = events;
        return { close() {} };
      });
      try {
        wire.onReady();
        const list = () => hook({ op: "ls", status: true });
        const enroll = async (account) => {
          const p = await hook({ op: "account.ls", account });
          assert.equal(p.scopes.length, 2);
          assert.ok(
            p.scopes.every(
              (s) =>
                s.scope.startsWith(account + "/") &&
                !s.scope.endsWith("/dm") &&
                !s.scope.endsWith("/report"),
            ),
          );
          await hook({
            op: "account.set",
            name: account,
            account,
            agent: p.agent,
            back: "origin",
            selection: p.selection,
          });
        };
        await enroll("qq1");
        await enroll("fs1");
        assert.deepEqual(await list(), []);
        await hook({
          op: "set",
          name: "private",
          session: chat,
          scope: "qq1/dm",
          on: "message",
          back: "origin",
        });
        await hook({
          op: "set",
          name: "watch",
          session: study,
          scope: "qq1/five",
          on: "message",
          observe: true,
        });
        const send = (name, marker, id = "same", mentioned = true) => {
          const dm = name === "dm";
          wire.onOwned(
            {
              kind: dm ? "c2c" : "group",
              openid: dm ? "four" : name,
              senderOpenid: "four",
              ...(name === "five" ? { full: true, mentioned } : {}),
              messageId: id,
              content: "只回复 " + marker,
              original: true,
            },
            async (text) => replies.push(name + "=" + text.trim()),
          );
        };
        send("five", "X00", "unmentioned", false);
        await until(
          async () => (await list()).find((h) => h.name === "watch").activity.counts.observed === 1,
        );
        assert.equal((await list()).length, 2);
        send("dm", "D01");
        send("four", "Q04");
        send("five", "Q05");
        await inject(42, "same", "只回复 F42");
        await inject(43, "same", "只回复 F43");
        send("four", "Q04");
        await inject(43, "same", "只回复 F43");
        const ready = await until(async () => {
          const rows = (await list()).filter((h) => !h.observe);
          return rows.length === 5 && rows.every((h) => h.activity.counts.replied === 1) && rows;
        }, 40000);
        assert.equal(new Set(ready.map((h) => h.session)).size, 5);
        assert.equal(ready.filter((h) => h.managedBy).length, 4);
        assert.deepEqual(replies.sort(), ["dm=D01", "five=Q05", "four=Q04"]);
        assert.deepEqual(requests.map((r) => JSON.parse(r.data.content).text).sort(), [
          "F42",
          "F43",
        ]);
        for (const h of ready) {
          const log = await history(h.session);
          assert.equal(log.filter((r) => r.payload?.type === "task_begin").length, 1);
        }
        assert.equal(
          (await history(study)).filter((r) => r.payload?.type === "task_begin").length,
          0,
        );
        await hook({ op: "rm", name: "fs1", version: 1 });
        const qqRows = await list();
        assert.equal(qqRows.length, 4);
        assert.ok(qqRows.every((h) => h.scope.startsWith("qq1/")));
        send("five", "Q15", "different");
        await until(() => replies.length === 4);
        assert.equal(replies.at(-1), "five=Q15");
        await hook({ op: "rm", name: "qq1", version: 1 });
        assert.deepEqual(
          (await list()).map((r) => r.name),
          ["private", "watch"],
        );
      } finally {
        link.close();
      }
    },
    qq,
  );
}

await loopbackModel(async (options, seen) => {
  await agentLab(world, trigger, exercise, { ...options, pairedServer: true });
  assert.deepEqual(seen.titles, []);
  assert.deepEqual(seen.tasks.map((m) => m.join(",")).sort(), [
    "D01",
    "F42",
    "F43",
    "Q04",
    "Q05",
    "Q05,Q15",
  ]);
  console.log(
    "PASS: 2 accounts, 5 distinct Sessions with the same message id, 6 isolated input histories, 0 title calls, 0 observer tasks",
  );
});
