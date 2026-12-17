import type { Call } from "./dispatch.js";
import { check, digest, identifier, scopeIdentity } from "./delivery.js";
import { pathOf, type Hook, type Cursor } from "./hooks.js";
import { originAllowed, type OutputResource } from "./output-policy.js";

type Root = { on: string; bot: string; platform: string };
type Leaf = OutputResource & {
  on: string;
  key: string;
  autoSession?: boolean;
  dryRunOnly?: boolean;
  channel: { platform: string; bot: string; kind: "group" | "private" };
  events: string[];
};
export type AccountCatalog = {
  account: string;
  bot: string;
  scopes: { scope: string; key: string; reply: boolean }[];
};
// Resolve a display alias once, then verify membership from authenticated
// channel descriptors. A common path prefix is never proof of membership.
export async function accountCatalog(call: Call, account: string): Promise<AccountCatalog> {
  identifier(account);
  const roots = (await call("ls", {})) as Root[];
  check(Array.isArray(roots), "invalid_catalog");
  const matches = roots.filter((r) => r.on === account);
  check(matches.length === 1, "unknown_account");
  const bot = identifier(matches[0]!.bot),
    platform = identifier(matches[0]!.platform);
  const rows = (await call("ls", { on: bot })) as Leaf[];
  check(Array.isArray(rows) && rows.length <= 64, "invalid_catalog");
  const keys = new Set<string>(),
    paths = new Set<string>();
  const scopes = rows
    .filter((r) => r.autoSession === true)
    .map((r) => {
      const scope = pathOf(r.on);
      check(
        !r.dryRunOnly &&
          r.channel?.platform === platform &&
          r.channel.bot === bot &&
          scope.split("/")[0] === account &&
          r.channel.kind === "group" &&
          Array.isArray(r.events) &&
          r.events.includes("mention") &&
          r.key === scopeIdentity(r.channel).key &&
          !keys.has(r.key) &&
          !paths.has(scope),
        "invalid_account_scope",
      );
      keys.add(r.key);
      paths.add(scope);
      return { scope, key: r.key, reply: !!r.reply && originAllowed(r, "mention") };
    })
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  return { account, bot, scopes };
}

export type AccountRule = {
  name: string;
  account: string;
  bot: string;
  agent: string;
  version: number;
  back: "none" | "origin";
};
export type Entry = {
  after?: Cursor;
  // The rule version that authorized the current allocation. Older v3
  // entries inherit the rule version until a sibling changes independently.
  approvedAt?: number;
  key: string;
  scope: string;
  state: "pending" | "allocating" | "managed" | "paused";
};
export type AccountRecord = AccountRule & { entries: Entry[] };

// Include both the proposed set and the previous assignment. A change in
// ownership while a confirmation dialog is open invalidates the preview.
export function preview(
  catalog: AccountCatalog,
  agent: string,
  current: AccountRecord | undefined,
  hooks: Hook[],
) {
  const { account, bot } = catalog;
  const entries = current?.entries ?? [];
  const scopes = catalog.scopes.map((row) => {
    const at = hooks.filter((h) => h.key === row.key && !h.observe && h.on !== "none");
    const fixed = at.filter((h) => !h.managedBy).map((h) => h.name);
    const before = entries.find((e) => e.key === row.key);
    const state = fixed.length ? "fixed" : (before?.state ?? "new");
    return { ...row, state, fixed };
  });
  const removed = entries.filter((e) => !scopes.some((r) => r.key === e.key)).map((e) => e.scope);
  const active = hooks
    .filter(
      (h) =>
        !h.observe &&
        h.on !== "none" &&
        (entries.some((e) => e.key === h.key) || scopes.some((e) => e.key === h.key)),
    )
    .map((h) => [h.id, h.version]);
  const selection = digest([
    "account-v1",
    account,
    bot,
    identifier(agent),
    current,
    scopes,
    active,
  ]);
  const rule = current && { name: current.name, version: current.version, back: current.back };
  return { account, bot, agent, selection, scopes, removed, ...(current ? { rule } : {}) };
}
