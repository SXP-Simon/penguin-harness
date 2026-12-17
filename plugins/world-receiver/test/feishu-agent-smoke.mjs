// Opt in with WORLD_TEST_PROJECT. Real model and local Penguin, fake Feishu I/O.
// A user session may observe two topics but must never implicitly forward
// those notes or inject them into the report task.
import assert from "node:assert/strict";
import { agentLab } from "./agent-lab.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
await agentLab(world, trigger, async ({ chat, study, api, hook, history, create }) => {
  const user = await create(true);
  const completed = async (id) =>
    (await history(id)).filter((r) => r.type === "event_msg" && r.payload.type === "task_end")
      .length;
  const task = async (id, text) =>
    api("sessions/" + id + "/tasks", { input: [{ type: "text", text }] });
  await feishuHost(world, async ({ requests, inject, legacy }) => {
    const scope = "fs1/team/thread/42";
    const list = async (name) => (await hook({ op: "ls" })).find((h) => h.name === name);
    const status = async (name) =>
      (await hook({ op: "ls", status: true })).find((h) => h.name === name)?.activity.counts;
    const send = {
      op: "set",
      name: "report",
      session: user,
      on: "none",
      back: "scope",
      emit: "final",
      scope: "fs1/report",
    };
    await hook({
      op: "set",
      name: "chat",
      session: chat,
      scope,
      back: "origin",
      emit: "each",
      markdown: true,
    });
    await hook({
      op: "set",
      name: "notes",
      session: study,
      scope: "fs1/team/thread/43",
      on: "message",
      observe: true,
    });
    for (const n of [42, 43]) {
      await hook({
        op: "set",
        name: "watch" + n,
        session: user,
        scope: "fs1/team/thread/" + n,
        on: "message",
        observe: true,
      });
    }
    await hook(send);
    await until(async () => (await list("report"))?.listener === "watching", 9000);
    console.log("ready: chat, observe, independent report");
    await inject(43, "om_43", "仅旁听，不应发出。");
    await inject(42, "om_42", "请只回复：话题回执 A42");
    await until(() => requests.length);
    assert.equal(requests[0].path, "/open-apis/im/v1/messages/om_42/reply");
    assert.equal(requests[0].data.reply_in_thread, true);
    assert.equal(requests[0].data.msg_type, "interactive");
    assert.match(requests[0].data.content, /A42/);
    await until(async () => (await completed(chat)) === 1);
    await until(async () => (await status("chat")).replied === 1);
    await until(async () => (await status("chat")).task_completed === 1);
    await until(async () => (await status("notes")).observed === 1);
    await until(
      async () =>
        (await status("watch42")).observed === 1 && (await status("watch43")).observed === 1,
    );
    const messages = await hook({ op: "ls", session: user, messages: true });
    const view = (n) => JSON.stringify(messages.find((h) => h.name === "watch" + n).messages);
    assert.match(view(42), /A42/);
    assert.doesNotMatch(view(42), /旁听/);
    assert.match(view(43), /旁听/);
    assert.doesNotMatch(view(43), /A42/);
    assert.equal(await completed(user), 0);
    const counts = await status("chat");
    assert.equal(counts.task_attempted, 1);
    assert.equal(counts.task_completed, 1);
    assert.equal((await status("notes")).task_attempted, undefined);
    console.log("pass: complete public answer to original thread only");
    await inject(42, "om_switch", "/new");
    const next = await until(async () => {
      const h = await list("chat");
      return h?.version === 2 && h.session;
    });
    await inject(42, "om_switch", "/new");
    assert.notEqual(next, chat);
    assert.equal(await completed(next), 0);
    await until(async () => (await status("chat")).rotated === 1);
    assert.equal((await status("chat")).replied, undefined);
    assert.equal((await list("notes")).session, study);
    assert.equal((await list("report")).session, user);
    console.log("pass: /new rotates chat once without invoking a model");
    await task(user, "请只回复：独立日报 B72");
    await until(async () => (await completed(user)) === 1);
    console.log("user task complete");
    await until(() => requests.length === 2, 12000);
    const report = requests[1];
    assert.equal(report.path, "/open-apis/im/v1/messages");
    assert.equal(report.data.receive_id, "oc_report");
    assert.equal(report.data.msg_type, "text");
    assert.match(report.data.content, /B72/);
    assert.doesNotMatch(report.data.content, /A42|旁听/);
    assert.doesNotMatch(JSON.stringify(await history(user)), /话题回执 A42|仅旁听/);
    await until(async () => (await status("report")).sent === 1);
    assert.equal((await status("report")).task_attempted, undefined);
    const summary = JSON.stringify(await hook({ op: "ls", status: true }));
    assert.doesNotMatch(summary, /A42|B72|旁听|om_42|om_43|oc_report/);
    assert.equal(await completed(study), 0);
    assert.equal((await list("chat")).version, 2);
    assert.equal(legacy.length, 0);
    await hook({ op: "rm", name: "report", version: 1 });
    assert.equal(await list("report"), undefined);
    assert.equal(await status("report"), undefined);
    assert.deepEqual(
      (await hook({ op: "ls", session: user })).map((h) => h.name),
      ["watch42", "watch43"],
    );
    await task(user, "请只回复：撤销后 C73");
    await until(async () => (await completed(user)) === 2);
    assert.equal(requests.length, 2);
    console.log(
      "PASS: isolated user task -> one report, detached -> no send; 3 model tasks, 2 SDK stub requests",
    );
  });
});
