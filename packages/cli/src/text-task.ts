import { resolve } from "node:path";
import { createHash } from "node:crypto";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { ServerClient, resolveConnection, type Messages } from "@prismshadow/penguin-server/cli";
import { createServerSession, getSessionInfo } from "./server-session.js";
import { SessionStream, watchTask } from "./server-task.js";
import { enrolledCurrentTool, currentAction } from "./im-agent.js";
import { PublicTaskStream, visibleText } from "./im-output.js";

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

// The first message in an approved conversation has no prior Session.
// Do not inherit the invoking shell's Agent, history, tools or model.
export function createIMSession(t: Messages): NonNullable<CliCommandContext["createIMSession"]> {
  return async ({ port, projectId, agentId, workspace }) => {
    const { client, mode } = await isolatedClient(t, port, projectId, agentId);
    const s = await createServerSession(client, {
      projectId,
      agentId,
      workspace,
      approvalMode: mode,
    });
    if (
      !s.sessionId ||
      s.agentId !== agentId ||
      s.projectId !== projectId ||
      s.approvalMode !== mode ||
      resolve(s.workspace) !== resolve(workspace) ||
      s.archived ||
      s.source === "cli" ||
      s.messagingChannel ||
      s.orgId
    )
      throw Error("unsafe_session");
    return { sessionId: s.sessionId };
  };
}

// Check the source before allocation. Creating a Session never copies history
// and never submits a prompt, even if the previous Session is still running.
export function localIMSession(t: Messages): NonNullable<CliCommandContext["imSession"]> {
  return async ({ port, projectId, agentId, workspace, sessionId, rotate, outputOnly }) => {
    const { client, mode } = await isolatedClient(t, port, projectId, agentId);
    const prior = await getSessionInfo(client, sessionId);
    const valid = (s: typeof prior) =>
      s.projectId === projectId &&
      s.agentId === agentId &&
      s.approvalMode === mode &&
      (!outputOnly || canObserve(s)) &&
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
      // Keep a normal, visible conversation in the user's session picker.
      // A background CLI conversation remains a background conversation.
      ...(outputOnly || canObserve(prior) ? {} : { source: "cli" as const }),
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
    approveCurrentAction,
    onPublicText,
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
          // Use an opaque local label. Do not offer message text, sender
          // identity, a private alias or a group name to the title generator.
          initialTitle: "IM · " + createHash("sha256").update(id).digest("hex").slice(0, 8),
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
                if (!opened || !matched || closed) return "deny";
                const action = currentAction(tc, meta);
                if (!action) return "deny";
                const allowed =
                  action.op === "rotate"
                    ? await approveCurrentRotation?.(action.event)
                    : process.env.WORLD_AGENT_PROFILE === "conversation" &&
                      (await approveCurrentAction?.(action));
                return allowed && !closed ? "allow" : "deny";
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
            answer = visibleText(p.text ?? "");
            if (answer) onPublicText?.(answer);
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

function canObserve(s: Awaited<ReturnType<typeof getSessionInfo>>) {
  return (
    !s.messagingChannel &&
    !s.orgId &&
    !s.archived &&
    (s.source === "user" || (s.source === undefined && s.client === "web")) &&
    (s.client === undefined || s.client === "web" || s.client === "cli")
  );
}

export function localOutput(t: Messages): NonNullable<CliCommandContext["watchIMOutput"]> {
  return async (o) => {
    const { client } = await isolatedClient(t, o.port, o.projectId, o.agentId);
    const valid = () => localIMSession(t)({ ...o, rotate: false, outputOnly: true });
    await valid();
    if (o.signal.aborted) return;
    const stream = new SessionStream(client, o.sessionId, t);
    const close = () => stream.close();
    o.signal.addEventListener("abort", close, { once: true });
    try {
      const idle = (await stream.waitReady()) === "idle" && stream.queuedAtReady.size === 0;
      const view = new PublicTaskStream(idle);
      o.ready();
      while (!o.signal.aborted) {
        const frame = await stream.next();
        if (!frame) return;
        const part = view.accept(frame);
        if (!part) continue;
        await valid();
        if (!o.signal.aborted) await o.onText(part);
      }
    } finally {
      o.signal.removeEventListener("abort", close);
      close();
    }
  };
}
