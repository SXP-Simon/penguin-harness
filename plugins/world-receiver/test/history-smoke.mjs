import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { feishuHost } from "./feishu-wire.mjs";

const world = process.argv[2];
await feishuHost(world, async ({ call, history, requests }) => {
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [resolve(world, "src/cli.mjs"), "ls", ...args, "--json"],
      {
        windowsHide: true,
        timeout: 10000,
        env: {
          SystemRoot: process.env.SystemRoot,
          WORLD_PORT: process.env.WORLD_PORT,
          WORLD_TOKEN: process.env.WORLD_TOKEN,
        },
      },
    );
    return JSON.parse(stdout);
  };
  const topic = await cli("fs1/team/thread/42");
  const sibling = await cli("fs1/team/thread/43");
  const page = (row = topic, key = row.key) =>
    cli(row.on, "--messages", "8", "--scope-id", key, "--source", "platform");
  assert.equal(topic.history.enabled, true);
  assert.equal(sibling.history.enabled, false);
  await assert.rejects(page(sibling), /history_not_enabled/);
  await assert.rejects(page(topic, sibling.key), /scope_mismatch/);
  assert.equal(history.queries.length, 0);
  const item = {
    chat_id: "oc_team",
    thread_id: "omt_42",
    message_id: "om_secret",
    msg_type: "text",
    deleted: false,
    create_time: "1723123456000",
    body: { content: JSON.stringify({ text: "sample" }) },
  };
  const data = { has_more: true, items: [item, { ...item, msg_type: "file" }] };
  history.response = { code: 0, data };
  const first = await page();
  assert.equal(first.source, "platform");
  assert.equal(first.scopeId, topic.key);
  assert.equal(first.messages[0].text, "sample");
  assert.equal(first.omitted, 1);
  assert.equal(first.hasMore, true);
  assert.doesNotMatch(JSON.stringify(first), /eventId|om_secret|omt_42|oc_team/);
  assert.deepEqual(history.queries, [
    {
      path: "/open-apis/im/v1/messages",
      params: {
        container_id_type: "thread",
        container_id: "omt_42",
        sort_type: "ByCreateTimeDesc",
        page_size: 8,
      },
    },
  ]);
  history.response = {
    code: 0,
    data: { ...data, items: [item, { ...item, thread_id: "omt_43" }] },
  };
  await assert.rejects(page(), /history_scope_unconfirmed/);
  history.response = { code: 230073, msg: "never expose" };
  await assert.rejects(
    page(),
    (e) => /history_denied/.test(e.stderr) && !e.stderr.includes("never expose"),
  );
  history.response = { code: 0, data: { items: [], has_more: false } };
  assert.deepEqual((await page()).messages, []);
  const recent = await cli(topic.on, "--messages", "8");
  assert.equal(recent.source, "local");
  assert.deepEqual(recent.messages, []);
  assert.equal((await call("status")).queued, 0);
  assert.deepEqual(requests, []);
  assert.equal(history.queries.length, 4);
  console.log(
    JSON.stringify({
      history: "ok",
      threadQueries: 4,
      wrongScopeBlocked: true,
      queued: 0,
      sends: 0,
    }),
  );
});
