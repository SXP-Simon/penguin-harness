import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AmspRecord, ToolCallPayload } from "@prismshadow/penguin-core";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";

type Task = Parameters<NonNullable<CliCommandContext["runTextTask"]>>[0];
type Action =
  | Parameters<NonNullable<Task["approveCurrentAction"]>>[0]
  | Parameters<NonNullable<Task["approveDelegatedAction"]>>[0];

// A single stdio tool adapter is an opt-in exception to zero tools. Compare
// the complete configuration, including all args/env, before opening a Task.
export function enrolledCurrentTool(config: unknown, env = process.env) {
  const entry = env.WORLD_AGENT_ENTRY;
  const token = env.WORLD_AGENT_TOKEN;
  const profile = env.WORLD_AGENT_PROFILE;
  if (
    profile !== undefined &&
    profile !== "conversation" &&
    !(profile === "delegated" && env.PENGUIN_IM_DELEGATED === "1")
  )
    return false;
  const port = env.PENGUIN_IM_PORT ?? "17474";
  if (
    !entry ||
    !isAbsolute(entry) ||
    !token ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
    [env.PENGUIN_IM_TOKEN, env.PENGUIN_API_TOKEN, env.WORLD_TOKEN, env.WORLD_HOOK_TOKEN].includes(
      token,
    ) ||
    !/^[1-9][0-9]{0,4}$/.test(port) ||
    +port > 65535
  )
    return false;
  const tools = config as { toolsBuiltin?: unknown; mcpServers?: unknown };
  const server = {
    name: "world",
    config: {
      command: process.execPath,
      args: [entry],
      env: {
        WORLD_AGENT_TOKEN: token,
        WORLD_HOOK_PORT: port,
        ...(profile ? { WORLD_AGENT_PROFILE: profile } : {}),
      },
    },
  };
  return (
    isDeepStrictEqual(tools?.toolsBuiltin, []) && isDeepStrictEqual(tools?.mcpServers, [server])
  );
}

export function currentAction(
  tc: AmspRecord<ToolCallPayload>,
  meta: { origin?: string[]; reason?: unknown },
  delegated = false,
): Action | { op: "rotate"; event: string } | undefined {
  const p = tc.payload;
  if (
    (meta.origin?.length ?? 0) !== 0 ||
    meta.reason !== undefined ||
    (tc.origin?.length ?? 0) !== 0 ||
    tc.type !== "model_msg" ||
    p.type !== "tool_call" ||
    p.role !== "assistant" ||
    typeof p.tool_call_id !== "string" ||
    !p.tool_call_id ||
    typeof p.arguments !== "string" ||
    p.arguments.length > (delegated ? 16384 : 10000)
  )
    return;
  try {
    const args = JSON.parse(p.arguments);
    if (typeof args?.event !== "string" || !/^[a-f0-9]{64}$/.test(args.event)) return;
    const event = args.event as string;
    const count = Object.keys(args).length;
    if (p.name === "mcp__world__rotate_current" && count === 1)
      return { op: "rotate" as const, event };
    if (p.name === "mcp__world__inspect_current" && count === 1)
      return { op: "inspect" as const, event };
    const text: unknown = args.text;
    if (
      p.name === "mcp__world__reply_current" ||
      (delegated && p.name === "mcp__world__create_report")
    ) {
      const reply = p.name === "mcp__world__reply_current";
      if (
        count === 2 &&
        typeof text === "string" &&
        text.length >= 1 &&
        text.length <= (reply ? 1500 : 4000) &&
        text.trim() === text &&
        !/\p{Surrogate}/u.test(text) &&
        (reply ? !text.includes("\0") : !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
      )
        return { op: reply ? "reply" : "report", event, text };
    }
    if (!delegated) return;
    if (p.name === "mcp__world__list_bindings" && count === 1) return { op: "bindings", event };
    const { names, mode, artifactId } = args;
    if (
      p.name === "mcp__world__propose_bindings" &&
      count === 3 &&
      (mode === "share" || mode === "split") &&
      Array.isArray(names) &&
      names.length >= 2 &&
      names.length <= 8 &&
      names.every((s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s)) &&
      new Set(names).size === names.length
    )
      return { op: "propose", event, names, mode };
    if (
      p.name === "mcp__world__send_artifact" &&
      count === 2 &&
      typeof artifactId === "string" &&
      /^[A-Za-z0-9_-]{24,128}$/.test(artifactId)
    )
      return { op: "send", event, artifactId };
  } catch {
    /* a malformed call is never eligible */
  }
}

// One instance per Task, using only the profile pinned during enrollment.
// Reserve before awaiting the Worker, which checks the exact origin and
// consumes the grant when the tool subsequently contacts /v1/current.
export function currentApproval(
  profile: string | undefined,
  callbacks: Pick<
    Task,
    "approveCurrentRotation" | "approveCurrentAction" | "approveDelegatedAction"
  >,
  active: () => boolean,
) {
  const reserved = new Set<string>();
  const ids = new Set<string>();
  return async (
    tc: AmspRecord<ToolCallPayload>,
    meta: { origin?: string[]; reason?: unknown },
  ): Promise<"allow" | "deny"> => {
    if (!active()) return "deny";
    const action = currentAction(tc, meta, profile === "delegated");
    if (
      !action ||
      (action.op !== "rotate" && profile !== "conversation" && profile !== "delegated") ||
      ids.has(tc.payload.tool_call_id) ||
      reserved.has(action.op)
    )
      return "deny";
    ids.add(tc.payload.tool_call_id);
    reserved.add(action.op);
    try {
      const allowed =
        action.op === "rotate"
          ? await callbacks.approveCurrentRotation?.(action.event)
          : action.op === "inspect" || action.op === "reply"
            ? await callbacks.approveCurrentAction?.(action)
            : await callbacks.approveDelegatedAction?.(action);
      return allowed === true && active() ? "allow" : "deny";
    } catch {
      return "deny";
    }
  };
}
