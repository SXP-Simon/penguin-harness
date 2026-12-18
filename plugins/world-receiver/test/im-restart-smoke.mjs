// Opt-in. The caller owns the isolated server and its restart. This probe
// never stops a process. No QQ login, no model Tasks. Creates three Sessions.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { host } from "./qq-host.mjs";
import { hookHost, trace, until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
const home = process.env.PENGUIN_HOME;
assert.ok(
  world && trigger && home && process.env.IM_SMOKE,
  "Isolated home, test configuration and both trusted checkouts required",
);
const config = JSON.parse(process.env.IM_SMOKE);
delete process.env.IM_SMOKE;
const { port, chat, study } = config;
const token = async () => (await readFile(join(home, "api-token"), "utf8")).trim();
const old = await token();
assert.ok(old.length > 0);
process.env.PENGUIN_API_TOKEN = old;
const history = (id) => trace(port, id);
const before = await history(chat);
const notes = await history(study);
const appId = "12345";
const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
const channels = ["4", "5"].map((n) => ({
  name: "group" + n,
  kind: "group",
  peer: qqPeer(appId, "group", n),
  receive: n === "5" ? "all" : "mention",
  ...(n === "5" ? { reply: { subscription: "chat", consumer: "agent" } } : {}),
}));
await host(world, { appId, alias: "qq1", channels }, async ({ receiver }) => {
  let wire;
  const conn = await receiver.open(appId, async (h) => {
    wire = h;
    return { close() {} };
  });
  try {
    wire.onReady();
    await hookHost(
      { ...config, trigger },
      async ({ invoke, restart, observations, current, log }) => {
        const rotate = (version) => invoke(["rotate", "chat", "--if-version", String(version)]);
        const a = await rotate(1);
        assert.equal(a.version, 2);
        console.log(
          "Restart the isolated Penguin server on the same port and data root within five minutes.",
        );
        await until(async () => {
          try {
            const updated = await token();
            if (!updated || updated === old) return false;
            process.env.PENGUIN_API_TOKEN = updated;
            await history(chat);
            return true;
          } catch {
            return false;
          }
        }, 300000);
        // The original worker has no copy of the new token in its environment.
        const b = await rotate(2);
        assert.equal(b.version, 3);
        await restart();
        assert.equal((await current()).version, 3);
        const c = await rotate(3);
        assert.equal(c.version, 4);
        assert.equal(new Set([chat, study, a.session, b.session, c.session]).size, 5);
        assert.ok(
          JSON.stringify(await history(chat)) === JSON.stringify(before),
          "old history changed",
        );
        assert.ok(
          JSON.stringify(await history(study)) === JSON.stringify(notes),
          "observer history changed",
        );
        for (const id of [a.session, b.session, c.session])
          assert.equal((await history(id)).tasks, 0);
        wire.onMessage({
          kind: "group",
          openid: "4",
          senderOpenid: "member",
          messageId: "probe",
          content: "observe after restart",
        });
        await until(() => log.some((x) => x.status === "observed"), 6000);
        const ls = await observations();
        assert.equal(ls.find((x) => x.name === "reference").messages.length, 1);
        assert.equal(ls.find((x) => x.name === "study").messages.length, 0);
        console.log(
          "PASS credential rotated, live worker reconnected, 3 hooks restored, chat v4, history retained, 1 observation, zero new Tasks",
        );
      },
    );
  } finally {
    conn.close();
  }
});
