/**
 * Host Tools Provider registry — allows hosting processes (such as the server's
 * WorldMessagingModule) to contribute dynamic, session-aware BuiltinTool instances
 * to every Environment without coupling core to domain packages.
 */
import type { BuiltinTool } from "./types.js";

export interface HostToolContext {
  projectId?: string;
  agentId?: string;
  sessionId?: string;
  workspaceDir: string;
}

export type HostToolsProvider = (ctx: HostToolContext) => ReadonlyArray<BuiltinTool>;

const registeredProviders = new Map<string, HostToolsProvider>();

/**
 * Registers a host tools provider under a unique `id`. Re-registering the same `id`
 * replaces the previous provider. Returns an idempotent unregister callback.
 */
export function registerHostToolsProvider(id: string, provider: HostToolsProvider): () => void {
  registeredProviders.set(id, provider);
  return () => {
    if (registeredProviders.get(id) === provider) {
      registeredProviders.delete(id);
    }
  };
}

/**
 * Resolves all currently registered host tools for a given session/workspace context.
 * Earlier providers win on name collisions; throwing providers are isolated so core
 * tool execution remains unaffected.
 */
export function resolveRegisteredHostTools(ctx: HostToolContext): Map<string, BuiltinTool> {
  const resolved = new Map<string, BuiltinTool>();
  for (const [id, provider] of registeredProviders.entries()) {
    let tools: ReadonlyArray<BuiltinTool>;
    try {
      tools = provider(ctx);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[penguin] host tools provider "${id}" failed: ${detail}\n`);
      continue;
    }
    for (const tool of tools) {
      if (!tool || typeof tool.name !== "string" || tool.name.length === 0) continue;
      if (!resolved.has(tool.name)) {
        resolved.set(tool.name, tool);
      }
    }
  }
  return resolved;
}
