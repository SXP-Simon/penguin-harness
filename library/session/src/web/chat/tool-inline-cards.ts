/**
 * Zero-dependency registry for chat-inline tool result cards.
 *
 * Domain web halves (such as messaging's Day 0 `world_onboard` onboarding card) register
 * a renderer at web app boot without introducing a `library/session -> library/messaging`
 * package dependency. `SessionToolCall` and `SessionWorkGroup` read from this registry to
 * surface interactive cards right inside the chat stream (even after the step group folds).
 */
import { createContext, type ReactNode } from "react";

export interface ToolInlineCardContext {
  toolCallId: string;
  toolName: string;
  argumentsText: string;
  output: string;
  outputComplete: boolean;
}

export type ToolInlineCardRenderer = (ctx: ToolInlineCardContext) => ReactNode | null;

const registry = new Map<string, ToolInlineCardRenderer>();

/** Registers an inline card renderer for a specific tool name. Returns an unregister callback. */
export function registerToolInlineCard(
  toolName: string,
  renderer: ToolInlineCardRenderer,
): () => void {
  registry.set(toolName, renderer);
  return () => {
    if (registry.get(toolName) === renderer) {
      registry.delete(toolName);
    }
  };
}

/** Looks up a registered inline card renderer for a tool name, if any. */
export function getToolInlineCard(toolName: string): ToolInlineCardRenderer | undefined {
  return registry.get(toolName);
}

/**
 * True inside `SessionWorkGroup`, which hoists completed tool inline cards right below its
 * collapsible `SessionStepGroup` so the cards remain visible after the group folds without
 * duplicating inside `SessionToolCall`'s footer while expanded.
 */
export const WorkGroupInlineCardsContext = createContext(false);
