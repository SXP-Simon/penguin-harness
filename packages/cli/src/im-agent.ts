import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AmspRecord, ToolCallPayload } from "@prismshadow/penguin-core";

// A single stdio tool adapter is an opt-in exception to zero tools. Compare
// the complete configuration, including all args/env, before opening a Task.
export function enrolledCurrentTool(config: unknown, env = process.env) {
  const entry = env.WORLD_AGENT_ENTRY;
  const token = env.WORLD_AGENT_TOKEN;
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
      env: { WORLD_AGENT_TOKEN: token, WORLD_HOOK_PORT: port },
    },
  };
  return (
    isDeepStrictEqual(tools?.toolsBuiltin, []) && isDeepStrictEqual(tools?.mcpServers, [server])
  );
}

export function rotationEvent(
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
    p.name !== "mcp__world__rotate_current" ||
    !p.tool_call_id ||
    typeof p.arguments !== "string" ||
    p.arguments.length > 256
  )
    return;
  try {
    const args = JSON.parse(p.arguments);
    if (
      typeof args?.event === "string" &&
      /^[a-f0-9]{64}$/.test(args.event) &&
      Object.keys(args).length === 1
    )
      return args.event as string;
  } catch {
    /* a malformed call is never eligible */
  }
}
