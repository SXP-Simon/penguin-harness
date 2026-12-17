import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { feishuHost } from "./feishu-wire.mjs";

const qq = {
  appId: "123",
  alias: "qq1",
  channels: [{ name: "team", kind: "group", peer: "a".repeat(64) }],
};
await feishuHost(
  process.argv[2],
  async ({ call, legacy, inject, requests }) => {
    assert.deepEqual(
      (await call("ls")).map((r) => r.on),
      ["qq1", "fs1"],
    );
    const receipts = [];
    for (const n of [42, 43]) {
      const on = "fs1/team/thread/" + n;
      const row = await call("ls", { on });
      const sub = { ...row.reply, on, match: "mention" };
      await call("subscriptions.create", sub);
      receipts.push(sub);
    }
    await inject(42, "om_42", "**hello**");
    await inject(43, "om_43", "/new", { parent_id: "om_parent" });
    await inject(44, "om_44", "legacy");
    assert.deepEqual(legacy, ["om_44"]);
    for (const [i, sub] of receipts.entries()) {
      const [head] = await call("inbox.pending", sub);
      const { deliveryId, event } = head;
      assert.equal(event.canRotate === true, !i);
      assert.equal(event.text, i ? "/new" : "**hello**");
      assert.equal(head.replyAvailable, true);
      const p = {
        subscription: sub.subscription,
        consumer: sub.consumer,
        eventId: event.eventId,
        deliveryId,
      };
      const actions = async () => (await call("ls", { on: sub.on, eventId: p.eventId })).actions;
      if (!i) {
        assert.deepEqual(await actions(), ["reply", "reaction.add"]);
        const args = [
          resolve(process.argv[2], "src/cli.mjs"),
          "call",
          "reaction.add",
          sub.on,
          "--event",
          p.eventId,
          "--scope-id",
          event.key,
          "--delivery",
          deliveryId,
          "--consumer",
          sub.consumer,
          "--subscription",
          sub.subscription,
          "--value",
          "THUMBSUP",
          "--live",
          "--json",
        ];
        const run = () =>
          promisify(execFile)(process.execPath, args, {
            windowsHide: true,
            env: {
              SystemRoot: process.env.SystemRoot,
              WORLD_PORT: process.env.WORLD_PORT,
              WORLD_TOKEN: process.env.WORLD_TOKEN,
            },
          });
        assert.equal(JSON.parse((await run()).stdout).applied, "reaction.add");
        await assert.rejects(run(), /no_action_permit/);
        const first = requests.shift();
        assert.equal(first.path, "/open-apis/im/v1/messages/om_42/reactions");
        assert.deepEqual(first.data, { reaction_type: { emoji_type: "THUMBSUP" } });
      }
      assert.deepEqual(await actions(), ["reply"]);
      await call("reply", {
        ...p,
        text: "**reply**",
        ...(i ? {} : { markdown: true }),
        idempotencyKey: String(i).repeat(64),
      });
      await call("inbox.ack", p);
    }
    const row = await call("ls", { on: "fs1/report" });
    await call("send", {
      on: row.on,
      scopeId: row.key,
      text: "summary",
      idempotencyKey: "b".repeat(64),
    });
    assert.deepEqual(
      requests.map((r) => r.path),
      [
        "/open-apis/im/v1/messages/om_42/reply",
        "/open-apis/im/v1/messages/om_43/reply",
        "/open-apis/im/v1/messages",
      ],
    );
    for (const { data } of requests.slice(0, 2)) {
      assert.equal(data.reply_in_thread, true);
      assert.equal(data.receive_id, undefined);
    }
    assert.deepEqual(
      requests.map((r) => r.data.msg_type),
      ["interactive", "text", "text"],
    );
    assert.deepEqual(
      requests.map((r) => r.data.uuid),
      ["0".repeat(32), "1".repeat(32), "b".repeat(32)],
    );
    assert.equal(requests.at(-1).data.receive_id, "oc_report");
    assert.equal(requests.at(-1).params.receive_id_type, "chat_id");
    console.log(
      "PASS: two roots, two original topic replies, one reaction, one legacy event and one independent report (SDK HTTP stub)",
    );
  },
  qq,
);
