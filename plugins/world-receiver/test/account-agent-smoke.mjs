// Real Penguin and both CLIs. Pass --offline for a loopback model.
// Feishu SDK transport always stays local.
// 42 starts pinned. 43 is automatic. Removing the pin must not re-enrol 42.
import assert from "node:assert/strict";
import { loopbackModel } from "./loopback-model.mjs";
import { agentLab } from "./agent-lab.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";
import { labCLI } from "./lab-cli.mjs";

const [world, trigger] = process.argv.slice(2);
// Only the separate Receiver checkout still has the older Server for the control run.
const baseline = process.argv.includes("--baseline-titles");
assert.ok(
  !baseline || process.argv.includes("--offline"),
  "baseline is an offline-only comparison",
);
async function exercise({ history, hook, study, create, api }) {
  await feishuHost(world, async ({ requests, inject }) => {
    const { binding, agentId, session } = labCLI(world, trigger);
    const active = async () => (await hook({ op: "ls", status: true })).filter((h) => !h.observe);
    const here = (n) => "fs1/team/thread/" + n;
    const find = async (n) => (await active()).find((h) => h.scope === here(n));
    const turns = async (id) =>
      (await history(id)).filter((r) => r.type === "event_msg" && r.payload.type === "task_begin")
        .length;
    const visible = async () => new Set((await session("ls")).map((r) => r.sessionId));
    const first = await create(true);
    const view0 = await visible();
    const preview = () => binding("ls", "--account", "fs1");
    const stale = await preview();
    assert.equal(stale.scopes.length, 2);
    const configure = (p) =>
      binding(
        "set",
        "team",
        "--scope",
        "fs1",
        "--agent",
        agentId,
        "--selection",
        p.selection,
        "--back",
        "origin",
      );
    await binding("set", "chat", "--scope", here(42), "--session", first, "--back", "origin");
    await assert.rejects(configure(stale), /selection_changed/);
    for (const n of [42, 43])
      await hook({
        op: "set",
        name: "notes" + n,
        scope: here(n),
        session: study,
        on: "message",
        observe: true,
      });
    const fresh = await preview();
    const key = fresh.scopes.find((r) => r.scope === here(42)).key;
    assert.equal(fresh.scopes.find((r) => r.key === key).state, "fixed");
    await configure(fresh);
    const observations = async (n) => {
      const x = (await hook({ op: "ls", session: study, messages: true })).find(
        (h) => h.name === "notes" + n,
      );
      return x.messages.map((m) => m.text);
    };
    await inject(43, "om_regular", "", {
      content: JSON.stringify({ text: "ordinary" }),
      mentions: [],
    });
    await until(async () => (await observations(43)).includes("ordinary"));
    assert.deepEqual(await visible(), view0);
    assert.equal(await find(43), undefined);
    assert.equal(requests.length, 0);
    console.log(
      "ready: stale preview refused, fixed 42, pending 43, ordinary message only observed",
    );
    let sent = 0;
    const answer = async (n, id, marker, duplicate = false) => {
      const ask = "只回复 " + marker;
      const prior = await find(n);
      const count = prior?.activity.counts.replied ?? 0;
      await inject(n, id, ask);
      if (duplicate) await inject(n, id, ask);
      const row = await until(async () => {
        const h = await find(n);
        return h?.activity.counts.replied === count + 1 && h;
      }, 65000);
      assert.equal(requests.length, ++sent);
      assert.equal(requests.at(-1).path, "/open-apis/im/v1/messages/" + id + "/reply");
      assert.equal(requests.at(-1).data.reply_in_thread, true);
      assert.ok(requests.at(-1).data.content.includes(marker));
      return row;
    };
    const second = await answer(43, "om_b", "B43", true);
    assert.equal(second.managedBy, "team");
    assert.equal(second.activity.counts.session_created, 1);
    assert.equal(await turns(second.session), 1);
    assert.notEqual(second.session, first);
    assert.equal((await answer(43, "om_c", "C43")).session, second.session);
    assert.equal(await turns(second.session), 2);
    assert.equal((await answer(42, "om_a", "A42")).session, first);
    assert.equal(await turns(first), 1);
    console.log("pass: original event delivered once, reuse on 43, fixed target on 42");
    await inject(42, "om_reset", "/new");
    const next = await until(async () => {
      const row = await find(42);
      return row.version === 2 && row.session;
    });
    await inject(42, "om_reset", "/new");
    assert.equal(await turns(next), 0);
    assert.equal((await find(43)).session, second.session);
    await binding("rm", "chat", "--if-version", "2");
    await inject(42, "om_pause", "paused");
    await until(async () => (await observations(42)).includes("paused"));
    assert.equal(await find(42), undefined);
    assert.equal((await preview()).scopes.find((r) => r.key === key).state, "paused");
    await binding("set", "team", "--resume", key, "--if-version", "1");
    assert.equal(await find(42), undefined);
    const restored = await answer(42, "om_d", "D42");
    assert.equal(restored.managedBy, "team");
    const ids = [first, second.session, next, restored.session];
    assert.equal(new Set(ids).size, 4);
    assert.deepEqual(await Promise.all([...ids, study].map(turns)), [1, 2, 0, 1, 0]);
    const all = await visible();
    assert.ok(ids.every((id) => all.has(id)));
    assert.equal(all.size, view0.size + 3);
    if (!baseline) {
      for (const id of [first, second.session, restored.session]) {
        const { session: current } = await api("sessions/" + encodeURIComponent(id));
        assert.match(current.title, /^IM · [0-9a-f]{8}$/);
      }
    }
    const inputs = async (id) =>
      (await history(id))
        .filter((r) => r.payload?.role === "user")
        .map((r) => r.payload.text)
        .join("\n");
    assert.match(await inputs(restored.session), /D42/);
    assert.doesNotMatch(await inputs(restored.session), /A42|B43|C43|paused/);
    assert.match(await inputs(second.session), /B43/);
    assert.doesNotMatch(await inputs(second.session), /A42|D42|ordinary/);
    await binding("rm", "team", "--if-version", "2");
    assert.deepEqual(await active(), []);
    assert.deepEqual(await visible(), all);
    assert.equal(requests.length, 4);
    console.log(
      "PASS: 4 conversations, Task counts [1,2,0,1], 4 thread replies, 0 observer tasks, history retained after rm",
    );
  });
}

const run = (options) =>
  agentLab(world, trigger, exercise, { ...options, pairedServer: !baseline });
if (process.argv.includes("--offline")) {
  await loopbackModel(async (opts, seen) => {
    await run(opts);
    assert.deepEqual(seen.tasks, [["B43"], ["B43", "C43"], ["A42"], ["D42"]]);
    assert.deepEqual(seen.titles.sort(), baseline ? [["A42"], ["B43"], ["D42"]] : []);
    console.log(
      "PASS: isolated model inputs, 4 Task requests, additional title requests =",
      seen.titles.length,
    );
  });
} else await run();
