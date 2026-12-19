import { test, expect } from "vitest";
import { PublicTaskStream } from "../src/im-output.js";
import { getMessages } from "@prismshadow/penguin-server/cli";
import { localOutput } from "../src/text-task.js";
import { FakeServer } from "./fake-server.js";

test("the passive SSE subscriber reads only a dedicated user session and stops on detach", async () => {
  const server = new FakeServer(),
    uninstall = server.install();
  const stop = new AbortController();
  try {
    for (const key of [
      "tool",
      "plugin",
      "vaultKey",
      "hook",
      "memory",
      "skill",
      "schedule",
      "workbench",
    ])
      Object.assign(server.agents[0]!, { [key + "Count"]: 0 });
    const args = { port: 7364, signal: stop.signal };
    const watch = localOutput(getMessages("en"));
    const lines: string[] = [];
    for (const source of ["schedule", "cli", "api", "subagent"]) {
      const bad = server.addSession({ approvalMode: "deny-all", source });
      await expect(watch({ ...bad, ...args, ready() {}, async onText() {} })).rejects.toThrow(
        "unsafe_session",
      );
    }
    const ok = server.addSession({ approvalMode: "deny-all", source: "user" });
    await watch({
      ...ok,
      ...args,
      ready() {
        for (const [type, payload] of [
          ["event_msg", { type: "task_begin" }],
          ["model_msg", { type: "text", role: "user", text: "status" }],
          ["model_msg", { type: "text", role: "assistant", text: "ready" }],
          ["event_msg", { type: "task_end" }],
        ])
          server.emit(ok.sessionId, { type, payload });
      },
      async onText(part) {
        lines.push(part.text + ":" + part.final);
        if (part.final) stop.abort();
      },
    });
    expect(lines).toEqual(["ready:false", "ready:true"]);
    expect(ok.tasks).toHaveLength(0);
  } finally {
    stop.abort();
    uninstall();
  }
});

function frames(armed = true) {
  const stream = new PublicTaskStream(armed);
  let id = 0;
  const send = (data: unknown, event?: string, seq = ++id, epoch = "e") =>
    stream.accept({ data: JSON.stringify(data), id: epoch + "-" + seq, event });
  const state = (state = "idle") => send({ type: "task_state", state }, "server_event");
  const boundary = (type: string, extra = {}) =>
    send({ type: "event_msg", payload: { type, ...extra } });
  const line = (role: string, text: string, sender?: string) =>
    send({ type: "model_msg", payload: { type: "text", role, text, sender } });
  const open = () => {
    boundary("task_begin");
    line("user", "send the summary");
  };
  return { send, state, boundary, line, open, stream };
}
test("three complete public messages, one final, one stable task, no child, thinking, delta, tool or compaction", () => {
  const { boundary, send, open, line } = frames();
  open();
  const a = line("assistant", " A ");
  expect(a).toMatchObject({ index: 1, text: "A", final: false });
  for (const data of [
    { type: "partial_model_msg", payload: { type: "text", role: "assistant", text: "draft" } },
    { type: "model_msg", payload: { type: "thinking", role: "assistant", text: "hidden" } },
    { type: "model_msg", payload: { type: "tool_call_output", role: "user", output: "secret" } },
    {
      type: "model_msg",
      payload: { type: "text", role: "assistant", text: "child" },
      origin: ["other"],
    },
  ])
    expect(send(data)).toBeUndefined();
  boundary("compaction_begin");
  expect(line("assistant", "summary")).toBeUndefined();
  boundary("compaction_end", { status: "completed" });
  expect(line("assistant", "B")).toMatchObject({ index: 2, text: "B", taskId: a?.taskId });
  const c = line("assistant", "C");
  expect(c).toMatchObject({ index: 3, text: "C", taskId: a?.taskId });
  expect(boundary("task_end")).toEqual({ ...c, final: true });
  expect(boundary("task_end")).toBeUndefined();
});
test("gaps, aborts, failed and partially observed runs never produce a final", () => {
  for (const how of ["gap", "abort", "request", "nested", "failure", "inject", "epoch", "joined"]) {
    const { open, send, line, boundary, state } = frames(how !== "joined");
    open();
    const first = line("assistant", "incomplete");
    if (how === "joined") expect(first).toBeUndefined();
    if (how === "gap") send({ type: "resync_required" }, "server_event");
    if (how === "abort") boundary("abort");
    if (how === "request") boundary("request_begin");
    if (how === "nested") boundary("task_begin");
    if (how === "failure") boundary("request_end", { status: "fatal" });
    if (how === "inject") line("user", "another");
    if (how === "epoch") send({ type: "other" }, undefined, 1, "e2");
    expect(boundary("task_end"), how).toBeUndefined();
    state();
    open();
    expect(line("assistant", "new")?.index).toBe(1);
  }
});
test("manual-only: ignore forwarded inputs, metadata envelopes and duplicate stream frames", () => {
  for (const sender of ["harness", "parent_agent", "server", undefined]) {
    const { line, boundary } = frames();
    boundary("task_begin");
    line(
      "user",
      sender ? "background" : JSON.stringify({ origin: { eventId: "foreign" } }),
      sender,
    );
    expect(line("assistant", "private")).toBeUndefined();
  }
  const { send, open } = frames();
  open();
  const row = { type: "model_msg", payload: { type: "text", role: "assistant", text: "once" } };
  expect(send(row, undefined, 10)?.text).toBe("once");
  expect(send(row, undefined, 10)).toBeUndefined();
});
