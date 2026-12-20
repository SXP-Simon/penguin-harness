// Opt-in real model, one disposable Agent and synthetic Feishu network.
import assert from "node:assert/strict";
import { agentLab } from "./agent-lab.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
await agentLab(
  world,
  trigger,
  async ({ chat, history, hook }) => {
    await feishuHost(world, async ({ inject, requests }) => {
      const scope = "fs1/team/thread/42";
      await hook({ op: "set", name: "chat", session: chat, scope, back: "origin" });
      const turn = async (id, text) => {
        const offset = (await history(chat)).length;
        await inject(42, id, text);
        const records = await until(async () => {
          const delta = (await history(chat)).slice(offset);
          return delta.some((r) => r.payload?.type === "task_end") && delta;
        });
        const tools = records
          .filter((r) => r.payload?.type === "tool_call")
          .map((r) => r.payload.name);
        const outputs = records
          .filter((r) => r.payload?.type === "tool_call_output")
          .map((r) => r.payload.output);
        console.log(id, {
          tools,
          approvals: records.filter((r) => r.payload?.type === "approval_decision").length,
          requests: requests.length,
        });
        return { tools, outputs };
      };
      const direct = await turn(
        "om_explicit",
        "请先查询这条消息的回复权限。允许回复时，请用工具回复这条原消息，正文只写「回执 R82」。",
      );
      assert.deepEqual(direct.tools, ["mcp__world__inspect_current", "mcp__world__reply_current"]);
      assert.ok(direct.outputs.some((s) => s.includes("Original message answered once.")));
      assert.equal(requests.length, 1);
      assert.equal(JSON.parse(requests[0].data.content).text, "回执 R82");
      assert.equal(requests[0].path, "/open-apis/im/v1/messages/om_explicit/reply");
      const regular = await turn("om_normal", "不用工具，直接回复「普通 R83」。");
      assert.deepEqual(regular.tools, []);
      await until(() => requests.length >= 2, 6000);
      assert.equal(requests.length, 2);
      assert.equal(JSON.parse(requests[1].data.content).text, "普通 R83");
      assert.equal(requests[1].path, "/open-apis/im/v1/messages/om_normal/reply");
      const rotated = await turn("om_rotate", "我们重新开个对话吧");
      assert.deepEqual(rotated.tools, ["mcp__world__rotate_current"]);
      assert.ok(rotated.outputs.some((s) => s.includes("Conversation switched.")));
      const [after] = await hook({ op: "ls" });
      assert.equal(after.version, 2);
      assert.notEqual(after.session, chat);
      assert.equal(requests.length, 2);
      console.log(
        "PASS: scoped inspection, one explicit reply, one normal automatic reply, fresh conversation and no other sends",
      );
    });
  },
  { conversation: true },
);
