import { check } from "./delivery.js";

// Pure mapping: a command selects a named operation, never argv or a target.
// Only the authenticated input handler can authorize and execute an operation.
export type CommandAction = "hook.rotate.current";
export function commands(raw?: string) {
  const entries: unknown = raw === undefined ? {} : JSON.parse(raw);
  check(
    entries &&
      typeof entries === "object" &&
      !Array.isArray(entries) &&
      Object.keys(entries).length <= 32,
    "invalid_im_commands",
  );
  const table = new Map<string, CommandAction>([["/new", "hook.rotate.current"]]);
  for (const [key, action] of Object.entries(entries)) {
    check(
      /^\/[a-z][a-z0-9_-]{0,31}$/.test(key) && action === "hook.rotate.current",
      "invalid_im_commands",
    );
    table.set(key, action);
  }
  return (text: string) => table.get(text.trim());
}
