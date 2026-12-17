import { expect, test } from "vitest";
import { getMessages } from "@prismshadow/penguin-server/cli";
import { createIMSession, localIMSession, localTextTask } from "../src/text-task.js";
import { FakeServer } from "./fake-server.js";

test("account input allocates a visible, isolated conversation without a seed session or task", async () => {
  const server = new FakeServer();
  const uninstall = server.install();
  try {
    const { projectId, agentId, workspace, sessionId } = server.addSession();
    const opts = { projectId, agentId, workspace, port: 7364 };
    const create = createIMSession(getMessages("en"));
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
    Object.assign(server.agents[0]!, { memoryCount: 1 });
    await expect(create(opts)).rejects.toThrow("isolated_agent_required");
    Object.assign(server.agents[0]!, { memoryCount: 0 });
    await expect(create({ ...opts, agentId: "unknown" })).rejects.toThrow(
      "isolated_agent_required",
    );
    const created = await create(opts);
    expect(created.sessionId).not.toBe(sessionId);
    expect(server.requests.filter((r) => r.method === "POST")).toMatchObject([
      {
        path: "/api/projects/" + projectId + "/agents/" + agentId + "/sessions",
        body: { approvalMode: "deny-all", workspace },
      },
    ]);
    expect(server.requests.find((r) => r.method === "POST")?.body).not.toHaveProperty("source");
  } finally {
    uninstall();
  }
});

test("IM only returns the final root answer for its own completed input", async () => {
  const server = new FakeServer();
  const uninstall = server.install();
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
    const { projectId, agentId, workspace, sessionId } = server.addSession({
      approvalMode: "deny-all",
    });
    const args = { port: 7364, projectId, agentId, workspace, sessionId, text: "question" };
    const run = localTextTask(getMessages("en"));
    const event = (type: string) => ({ type: "event_msg", payload: { type } });
    const line = (role: string, text: string) => ({
      type: "model_msg",
      payload: { type: "text", role, text },
    });
    const ask = line("user", args.text);
    const answer = line("assistant", "final");
    const begin = event("task_begin"),
      end = event("task_end");
    await expect(run({ ...args, workspace: "wrong" })).rejects.toThrow("unsafe_session");
    server.onTask = () => [
      begin,
      ask,
      line("assistant", "intermediate"),
      line("tool", "internal"),
      answer,
      { ...line("assistant", "child"), origin: ["sub"] },
      event("compaction_begin"),
      line("assistant", "summary"),
      { type: "event_msg", payload: { type: "compaction_end", status: "completed" } },
      end,
    ];
    expect(await run(args)).toEqual({ sessionId, text: "final" });
    const task = server.requests.find((r) => r.path.endsWith("/tasks") && r.method === "POST")!;
    expect(task.body?.initialTitle).toMatch(/^IM · [0-9a-f]{8}$/);
    expect(task.body?.input).toEqual([{ type: "text", text: "question" }]);
    for (const records of [
      [begin, line("user", "manual"), answer, end],
      [begin, ask, answer, line("user", "other"), end],
      [begin, ask, answer, event("request_begin"), end],
      [begin, ask, answer],
      [begin, ask, answer, end, begin, ask, answer, end],
    ]) {
      server.onTask = () => records;
      await expect(run(args)).rejects.toThrow();
    }
  } finally {
    uninstall();
  }
});

test("IM verifies the original session before creating a fresh one for the same agent without a Task", async () => {
  const server = new FakeServer();
  const uninstall = server.install();
  try {
    const old = server.addSession({ approvalMode: "deny-all" });
    const request = {
      port: 7364,
      projectId: old.projectId,
      agentId: old.agentId,
      workspace: old.workspace,
      sessionId: old.sessionId,
      rotate: false,
    };
    const manage = localIMSession(getMessages("en"));
    const counts = Object.fromEntries(
      ["tool", "plugin", "vaultKey", "hook", "memory", "skill", "schedule", "workbench"].map(
        (k) => [k + "Count", 0],
      ),
    );
    Object.assign(server.agents[0]!, counts);
    expect(await manage(request)).toEqual({ sessionId: old.sessionId });
    await expect(manage({ ...request, workspace: "elsewhere", rotate: true })).rejects.toThrow(
      "unsafe_session",
    );
    const next = await manage({ ...request, rotate: true });
    expect(next.sessionId).not.toEqual(old.sessionId);
    const writes = server.requests.filter((x) => x.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toEqual(
      "/api/projects/" + old.projectId + "/agents/" + old.agentId + "/sessions",
    );
    expect(writes[0]?.body).toMatchObject({
      provider: old.provider,
      modelId: old.modelId,
      approvalMode: "deny-all",
      workspace: old.workspace,
    });
    const fromUser = server.addSession({ approvalMode: "deny-all", source: "user" });
    await manage({ ...request, sessionId: fromUser.sessionId, rotate: true });
    expect(server.requests.filter((x) => x.method === "POST").at(-1)?.body).not.toHaveProperty(
      "source",
    );
    const task = server.addSession({ approvalMode: "deny-all", source: "cli", archived: true });
    await manage({ ...request, sessionId: task.sessionId, rotate: true });
    expect(server.requests.filter((x) => x.method === "POST").at(-1)?.body).toMatchObject({
      source: "cli",
    });
    Object.assign(server.agents[0]!, { toolCount: 1 });
    await expect(manage({ ...request, rotate: true })).rejects.toThrow("isolated_agent_required");
  } finally {
    uninstall();
  }
});
