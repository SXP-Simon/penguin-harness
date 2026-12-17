// Synthetic gateway and reply sink. Explicitly opt into two real model calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { host } from "./qq-host.mjs";

const [world, cli, port, project, agent, provider, model] = process.argv.slice(2);
assert.ok(
  world &&
    cli &&
    port &&
    project &&
    agent &&
    Boolean(provider) === Boolean(model) &&
    process.env.WORLD_MODEL_SMOKE === "1",
  "Pass World directory, built CLI, local Penguin port, project, isolated agent, optional provider and model. Set WORLD_MODEL_SMOKE=1 for two model calls.",
);
const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
const appId = "12345",
  kind = "group",
  name = "demo",
  on = "qq/demo";
const reply = { subscription: name, consumer: "qa" };
const channels = [{ kind, name, peer: qqPeer(appId, kind, "room"), reply }];
const workspace = await mkdtemp(join(tmpdir(), "world-task-"));
async function trigger(...args) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve(cli), "trigger", ...args, "--db", join(workspace, "routes.db")],
    { windowsHide: true, timeout: 80000 },
  );
  return JSON.parse(stdout);
}

await host(world, { appId, channels }, async ({ receiver, call }) => {
  let observer;
  const connection = await receiver.open(appId, async (o) => {
    observer = o;
    return { close() {} };
  });
  try {
    observer.onReady();
    const { key } = await call("ls", { on });
    await call("subscriptions.create", { ...reply, on, match: "mention" });
    await trigger(
      "set",
      name,
      "--on",
      key,
      "--subscription",
      name,
      "--consumer",
      reply.consumer,
      "--event",
      "mention",
      "--to",
      "isolated",
      "--back",
      "origin",
    );
    assert.equal((await trigger("list")).length, 1);
    const sessions = new Set(),
      delivered = [];
    for (const messageId of ["alpha", "beta"]) {
      const content = "联调测试，请只回复「" + messageId + "」";
      const frame = { kind, openid: "room", messageId, senderOpenid: "member", content };
      assert.equal(observer.owns(frame), true);
      observer.onOwned(frame, async (text) => {
        delivered.push(text);
      });
      const result = await trigger(
        "once",
        name,
        "--port",
        port,
        "--workspace",
        workspace,
        "--project-id",
        project,
        "--agent-id",
        agent,
        ...(provider ? ["--provider", provider, "--model-id", model] : []),
        "--on",
        on,
        "--expect-input",
        content,
        "--expect-reply",
        messageId,
      );
      assert.equal(result.action, "replied");
      assert.ok(result.sessionId);
      sessions.add(result.sessionId);
      assert.equal(await call("inbox.pull", reply), null);
    }
    assert.equal(sessions.size, 1);
    assert.deepEqual(delivered, ["alpha", "beta"]);
    console.log(
      "Synthetic QQ, real Penguin: 2 completed tasks, 1 session, 2 replies, queues empty",
    );
  } finally {
    connection.close();
  }
});
