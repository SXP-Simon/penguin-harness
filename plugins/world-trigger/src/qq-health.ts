import { check, identifier, scopeIdentity } from "./delivery.js";
import type { Mode } from "./hooks.js";
import type { Manager } from "./manager.js";
import { originAllowed, type OutputResource } from "./output-policy.js";
import type { RecoveryLive } from "./recovery.js";

type Leaf = OutputResource & {
  key: string;
  channel: { platform: string; bot: string; kind: "private" | "group" };
  events: Mode[];
  exclusive: boolean;
  autoSession?: boolean;
  dryRunOnly?: boolean;
};
type Subscribed = RecoveryLive["subscribed"];
type Status = { mode: string; connection: string; adapters?: Status[] };

function coverage(manager: Manager, rows: Leaf[], subscribed?: Subscribed) {
  const hooks = manager.hooks.list();
  const rules = manager.hooks.accounts.list();
  const counts = {
    nonExclusive: 0,
    subscribed: 0,
    multiple: 0,
    awaitingFirstInput: 0,
    observing: 0,
    paused: 0,
    allocationUnconfirmed: 0,
    unavailable: 0,
    exclusiveWithoutBinding: 0,
    unknown: 0,
  };
  // One count per QQ input, even if the same input feeds several hooks.
  // A subscription is not proof that QQ will accept a reply.
  function state(row: Leaf): keyof typeof counts {
    if (!row.exclusive) return "nonExclusive";
    const inputs = hooks.filter((h) => h.key === row.key && h.on !== "none");
    const active = inputs.filter((h) => manager.hooks.matches(h));
    const rule = rules.find((r) => r.entries.some((e) => e.key === row.key));
    const entry = rule?.entries.find((e) => e.key === row.key);
    const listening = (on: Mode, origin: boolean) =>
      row.events.includes(on) &&
      (!origin || (row.reply && originAllowed(row, on))) &&
      subscribed?.(row.key, on, origin);
    if (!subscribed && (active.length || entry?.state === "pending")) return "unknown";
    const live = active.filter(
      (h) =>
        h.on !== "none" &&
        (!h.managedBy || row.autoSession === true) &&
        listening(h.on, h.back === "origin"),
    );
    const handlers = live.filter((h) => !h.observe).length;
    const waiting =
      entry?.state === "pending" &&
      entry.after &&
      row.autoSession === true &&
      row.channel.kind === "group" &&
      listening("mention", rule?.back === "origin");
    if (handlers > 1 || (handlers && waiting)) return "multiple";
    if (handlers) return "subscribed";
    if (waiting) return "awaitingFirstInput";
    if (entry?.state === "allocating") return "allocationUnconfirmed";
    if (live.length) return "observing";
    if (active.length || entry?.state === "pending" || entry?.state === "managed")
      return "unavailable";
    if (inputs.length || entry?.state === "paused") return "paused";
    return "exclusiveWithoutBinding";
  }
  for (const row of rows) counts[state(row)]++;
  return counts;
}

// Direct catalog reads only. Manager.binding() may rename a stored alias,
// and accountCatalog() would omit manually bound groups and private chats.
export async function qqHealth(manager: Manager, subscribed?: Subscribed) {
  try {
    const roots = await manager.call("ls", {});
    check(
      Array.isArray(roots) && roots.every((r) => typeof r?.platform === "string"),
      "invalid_catalog",
    );
    const qq = roots.filter((r) => r.platform === "qq");
    if (!qq.length) return { connection: "absent" as const, coverage: null };
    // Hub statuses carry no account identifier. Never associate by order.
    check(qq.length === 1, "ambiguous_receiver");
    const bot = identifier(qq[0].bot);
    const [rows, status] = await Promise.all([
      manager.call("ls", { on: bot }) as Promise<Leaf[]>,
      manager.call("status", {}) as Promise<Status>,
    ]);
    const adapters = status.mode === "multi" ? status.adapters : [status];
    const matches = adapters?.filter((a) =>
      ["qq-read-only", "qq-origin-reply", "qq-proactive"].includes(a.mode),
    );
    check(matches?.length === 1, "ambiguous_receiver");
    const connection = matches[0]!.connection;
    if (connection === "idle" || connection === "connecting" || connection === "interrupted")
      return { connection, coverage: null };
    check(
      connection === "ready" && Array.isArray(rows) && rows.length > 0 && rows.length <= 64,
      "invalid_catalog",
    );
    const keys = new Set<string>();
    for (const row of rows) {
      check(
        !row.dryRunOnly &&
          row.channel.platform === "qq" &&
          row.channel.bot === bot &&
          row.key === scopeIdentity(row.channel).key &&
          !keys.has(row.key) &&
          typeof row.exclusive === "boolean" &&
          Array.isArray(row.events),
        "invalid_scope",
      );
      keys.add(row.key);
    }
    return { connection, coverage: coverage(manager, rows, subscribed) };
  } catch {
    // Unreachable, timed out, or incompatible. Do not infer legacy ownership.
    return { connection: "unknown" as const, coverage: null };
  }
}
