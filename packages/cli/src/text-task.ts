import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { ServerClient, resolveConnection, type Messages } from "@prismshadow/penguin-server/cli";
import { createServerSession, getSessionInfo } from "./server-session.js";
import { SessionStream, watchTask } from "./server-task.js";

type Run = NonNullable<CliCommandContext["runTextTask"]>;

// Keep credentials, approval policy and SSE handling in the host. No shell,
// command-line text, caller inheritance, queued follow-ups or partial answers.
export function localTextTask(t: Messages): Run {
  return async ({
    port,
    projectId,
    agentId,
    workspace,
    provider,
    modelId,
    sessionId,
    text,
    images = [],
  }) => {
    if (
      images.length > 4 ||
      images.some(
        (s) =>
          s.length > 2800000 ||
          !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(s),
      )
    )
      throw Error("invalid_inline_image");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("invalid_port");
    const client = new ServerClient(
      await resolveConnection({ server: "http://localhost:" + port, autoStart: false }, t),
      t,
    );
    const { agents } = await client.request<{ agents: Record<string, unknown>[] }>(
      "GET",
      "/api/projects/" + encodeURIComponent(projectId) + "/agents",
    );
    const agent = agents.find((a) => a.agentId === agentId);
    if (
      !agent ||
      ["tool", "plugin", "vaultKey", "hook", "memory", "skill", "schedule", "workbench"].some(
        (k) => agent[k + "Count"] !== 0,
      )
    )
      throw Error("isolated_agent_required");
    const session = sessionId
      ? await getSessionInfo(client, sessionId)
      : await createServerSession(client, {
          projectId,
          agentId,
          workspace,
          ...(provider && modelId ? { provider, modelId } : {}),
          approvalMode: "deny-all",
          source: "cli",
        });
    if (
      session.agentId !== agentId ||
      session.projectId !== projectId ||
      session.approvalMode !== "deny-all" ||
      (sessionId && session.sessionId !== sessionId) ||
      (provider && (session.provider !== provider || session.modelId !== modelId))
    )
      throw Error("unsafe_session");
    const id = session.sessionId;
    const stream = new SessionStream(client, id, t);
    try {
      if ((await stream.waitReady()) !== "idle" || stream.queuedAtReady.size)
        throw Error("session_busy");
      const task = await client.request<{ sessionId: string; queued?: boolean }>(
        "POST",
        "/api/sessions/" + encodeURIComponent(id) + "/tasks",
        {
          input: [
            { type: "text", text },
            ...images.map((imageUrl) => ({ type: "image_url", imageUrl })),
          ],
        },
      );
      if (task.sessionId !== id || task.queued) throw Error("unexpected_task");
      const parts: string[] = [];
      const result = await watchTask(stream, {
        client,
        sessionId: id,
        t,
        deadlineMs: Date.now() + 45000,
        onAssistantText: (part) => parts.push(part),
      });
      if (result.timedOut || result.end.status !== "completed") throw Error("incomplete_task");
      return { sessionId: id, text: parts.join("\n") };
    } finally {
      stream.close();
    }
  };
}
