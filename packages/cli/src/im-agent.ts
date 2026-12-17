import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AmspRecord, ToolCallPayload } from "@prismshadow/penguin-core";

// A single stdio tool adapter is an opt-in exception to zero tools. Compare
// the complete configuration, including all args/env, before opening a Task.
export function enrolledCurrentTool(config: unknown, env = process.env) {
  const entry = env.WORLD_AGENT_ENTRY;
  const token = env.WORLD_AGENT_TOKEN;
  const profile = env.WORLD_AGENT_PROFILE;
  if (profile !== undefined && profile !== "conversation") return false;
  const port = env.PENGUIN_IM_PORT ?? "17474";
  if (
    !entry ||
    !isAbsolute(entry) ||
    !token ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
    [env.PENGUIN_IM_TOKEN, env.PENGUIN_API_TOKEN, env.WORLD_TOKEN].includes(token) ||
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
) {
  const p = tc.payload;
  if (
    (meta.origin?.length ?? 0) !== 0 ||
    meta.reason !== undefined ||
    (tc.origin?.length ?? 0) !== 0 ||
    tc.type !== "model_msg" ||
    p.type !== "tool_call" ||
    p.role !== "assistant" ||
    !p.tool_call_id ||
    typeof p.arguments !== "string" ||
    p.arguments.length > 10000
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
      p.name === "mcp__world__reply_current" &&
      count === 2 &&
      typeof text === "string" &&
      text.length >= 1 &&
      text.length <= 1500 &&
      text.trim() === text &&
      !text.includes("\0")
    )
      return { op: "reply" as const, event, text };
  } catch {
    /* a malformed call is never eligible */
  }
}
