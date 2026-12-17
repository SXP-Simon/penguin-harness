import { expect, test } from "vitest";
import { getMessages } from "@prismshadow/penguin-server/cli";
import { localIMSession } from "../src/text-task.js";
import { FakeServer } from "./fake-server.js";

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
    Object.assign(server.agents[0]!, { toolCount: 1 });
    await expect(manage({ ...request, rotate: true })).rejects.toThrow("isolated_agent_required");
  } finally {
    uninstall();
  }
});
