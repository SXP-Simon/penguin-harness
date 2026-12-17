import { resolve } from "node:path";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { ServerClient, resolveConnection, type Messages } from "@prismshadow/penguin-server/cli";
import { createServerSession, getSessionInfo } from "./server-session.js";
import { SessionStream, watchTask } from "./server-task.js";
import { enrolledCurrentTool, rotationEvent } from "./im-agent.js";

type Run = NonNullable<CliCommandContext["runTextTask"]>;

async function isolatedClient(t: Messages, port: number, projectId: string, agentId: string) {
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
    ["plugin", "vaultKey", "hook", "memory", "skill", "schedule", "workbench"].some(
      (k) => agent[k + "Count"] !== 0,
    )
  )
    throw Error("isolated_agent_required");

  if (agent.toolCount === 0) return { client, mode: "deny-all" as const };
  if (agent.toolCount === 1 && process.env.WORLD_AGENT_ENTRY) {
    const data = await client.request<{ config: unknown }>(
      "GET",
      "/api/projects/" +
        encodeURIComponent(projectId) +
        "/agents/" +
        encodeURIComponent(agentId) +
        "/config",
    );
    if (enrolledCurrentTool(data.config)) return { client, mode: "always-ask" as const };
  }
  throw Error("isolated_agent_required");
}

// Check the source before allocation. Creating a Session never copies history
// and never submits a prompt, even if the previous Session is still running.
export function localIMSession(t: Messages): NonNullable<CliCommandContext["imSession"]> {
  return async ({ port, projectId, agentId, workspace, sessionId, rotate }) => {
    const { client, mode } = await isolatedClient(t, port, projectId, agentId);
    const prior = await getSessionInfo(client, sessionId);
    const valid = (s: typeof prior) =>
      s.projectId === projectId &&
      s.agentId === agentId &&
      s.approvalMode === mode &&
      resolve(s.workspace) === resolve(workspace);
    if (!valid(prior) || prior.sessionId !== sessionId) throw Error("unsafe_session");
    if (!rotate) return { sessionId };
    const next = await createServerSession(client, {
      projectId,
      agentId,
      workspace: prior.workspace,
      modelId: prior.modelId,
      provider: prior.provider,
      approvalMode: mode,
      source: "cli",
    });
    if (!valid(next) || !next.sessionId || next.sessionId === sessionId)
      throw Error("unsafe_session");
    return { sessionId: next.sessionId };
  };
}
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
    approveCurrentRotation,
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
    const { client, mode } = await isolatedClient(t, port, projectId, agentId);
    const session = sessionId
      ? await getSessionInfo(client, sessionId)
      : await createServerSession(client, {
          projectId,
          agentId,
          workspace,
          ...(provider && modelId ? { provider, modelId } : {}),
          approvalMode: mode,
          source: "cli",
        });
    if (
      session.agentId !== agentId ||
      session.projectId !== projectId ||
      resolve(session.workspace) !== resolve(workspace) ||
      session.approvalMode !== mode ||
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
      let opened = false,
        closed = false,
        matched = false,
        answer = "";
      const result = await watchTask(stream, {
        client,
        sessionId: id,
        t,
        deadlineMs: Date.now() + 45000,
        approvalPrompt:
          mode === "always-ask"
            ? async (tc, meta) => {
                if (!opened || !matched || closed || !approveCurrentRotation) return "deny";
                const event = rotationEvent(tc, meta);
                if (!event || !(await approveCurrentRotation(event)) || closed) return "deny";
                return "allow";
              }
            : undefined,
        onPrimaryRecord: (record) => {
          const p = record.payload as { type?: string; role?: string; text?: string };
          if (record.type === "event_msg") {
            if (p.type === "task_begin") {
              if (opened) throw Error("ambiguous_task");
              opened = true;
            }
            if (p.type === "task_end") {
              if (!opened || closed) throw Error("unexpected_task");
              closed = true;
            }
            if (p.type === "request_begin") answer = "";
          }
          if (record.type !== "model_msg" || p.type !== "text") return;
          if (p.role === "user") {
            if (!opened || closed || matched || p.text !== text) throw Error("unexpected_input");
            matched = true;
          }
          if (p.role === "assistant") {
            if (!matched || closed) throw Error("unexpected_answer");
            answer = p.text ?? "";
          }
        },
      });
      if (result.timedOut) throw Error("task_timeout");
      if (result.end.status !== "completed" || !closed || !matched || !answer.trim())
        throw Error("incomplete_task");
      return { sessionId: id, text: answer };
    } finally {
      stream.close();
    }
  };
}
