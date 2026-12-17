import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { check, identifier } from "./delivery.js";
import type { Hook, HookInput, Cursor } from "./hooks.js";
import {
  preview,
  type AccountCatalog,
  type AccountRecord,
  type AccountRule,
  type Entry,
} from "./account-plan.js";

export type AccountEdit = {
  name: string;
  account: string;
  agent: string;
  selection: string;
  back?: "origin" | "none";
  version?: number;
};
export type Pending = Pick<AccountRule, "name" | "version" | "back"> & {
  key: string;
  scope: string;
  after: Cursor;
  on: "mention";
};

type Access = {
  transaction: <T>(fn: () => T) => T;
  list: () => Hook[];
  next: (name: string) => number;
  install: (input: HookInput, current: Hook | undefined, owner: string) => Hook;
};
export class Accounts {
  constructor(
    private readonly db: DatabaseSync,
    private readonly access: Access,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS account_rules(name TEXT PRIMARY KEY, bot TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, spec TEXT NOT NULL)",
    );
  }
  list(): AccountRecord[] {
    return this.db
      .prepare("SELECT spec FROM account_rules ORDER BY name")
      .all()
      .map((r) => JSON.parse(String(r.spec)));
  }
  checkOwner(owner: string) {
    check(
      !this.db.prepare("SELECT 1 FROM account_rules WHERE owner<>?").get(owner),
      "wrong_account_host",
    );
  }
  find(name: string): AccountRecord | undefined {
    const r = this.db.prepare("SELECT spec FROM account_rules WHERE name=?").get(identifier(name));
    return r && JSON.parse(String(r.spec));
  }
  preview(catalog: AccountCatalog, agent: string) {
    return preview(
      catalog,
      agent,
      this.list().find((r) => r.bot === catalog.bot),
      this.access.list(),
    );
  }
  private save(r: AccountRecord) {
    this.db.prepare("UPDATE account_rules SET spec=? WHERE name=?").run(JSON.stringify(r), r.name);
  }
  // Manual activation or removal wins permanently over this account rule.
  // Do not silently restart an automatic conversation on the next mention.
  pause(key: string) {
    for (const rule of this.list()) {
      const e = rule.entries.find((row) => row.key === key);
      if (!e || e.state === "paused") continue;
      e.state = "paused";
      delete e.approvedAt;
      delete e.after;
      this.save(rule);
    }
  }
  remove(rule: AccountRecord, version: number) {
    check(rule.version === version, "stale_hook");
    const del = this.db.prepare("DELETE FROM hooks WHERE id=?");
    for (const h of this.access.list()) if (h.managedBy === rule.name) del.run(h.id);
    this.db.prepare("DELETE FROM account_rules WHERE name=?").run(rule.name);
  }
  // Network checks and subscriptions happen outside SQLite. Recheck the
  // reviewed snapshot under the same write lock as all child updates.
  set(o: AccountEdit, catalog: AccountCatalog, owner: string, cursors: Map<string, Cursor>) {
    return this.access.transaction(() => {
      this.checkOwner(owner);
      const name = identifier(o.name),
        { bot, account } = catalog,
        back = o.back ?? "none";
      const old = this.find(name),
        plan = this.preview(catalog, o.agent);
      check(!this.db.prepare("SELECT 1 FROM hooks WHERE name=?").get(name), "name_in_use");
      check(
        old ? old.bot === bot && old.version === o.version : o.version === undefined,
        "stale_hook",
      );
      check(!old || old.agent === o.agent, "wrong_account_host");
      check(!plan.rule || plan.rule.name === name, "account_in_use");
      check(account === o.account && plan.selection === o.selection, "selection_changed");
      check(plan.scopes.length > 0 || old, "no_approved_scopes");
      check(back === "none" || back === "origin", "invalid_return");
      const managed = this.access.list().filter((h) => h.managedBy === name);
      const entries = plan.scopes.map<Entry>(({ scope, key, state, reply }) => {
        if (state === "fixed" || state === "paused") return { scope, key, state: "paused" };
        check(back === "none" || reply, "reply_not_enabled");
        const after = cursors.get(key);
        check(after, "missing_checkpoint");
        if (state === "managed") {
          const h = managed.find((h) => h.key === key);
          check(h, "missing_managed_hook");
          if (h.back !== back)
            this.access.install({ ...h, scope, after, back, emit: undefined }, h, name);
          return { key, scope, state };
        }
        // An interrupted POST may have created an empty Session. Only a deliberate
        // manual binding or removal of the rule may resolve that uncertainty.
        if (state === "allocating") return { scope, key, state };
        return { scope, key, after, state: "pending" };
      });
      for (const h of managed)
        if (!entries.some((e) => e.key === h.key && e.state === "managed"))
          this.db.prepare("DELETE FROM hooks WHERE id=?").run(h.id);
      const rule: AccountRecord = {
        name,
        account,
        bot,
        agent: o.agent,
        version: this.access.next(name),
        back,
        entries,
      };
      this.db.exec("PRAGMA user_version=3");
      this.db
        .prepare(
          "INSERT INTO account_rules VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET spec=excluded.spec",
        )
        .run(name, bot, owner, JSON.stringify(rule));
      return rule;
    });
  }
  // Change one reviewed position. This must not re-enrol other positions
  // added to the adapter, or repoint a manually chosen conversation.
  toggle(name: string, version: number, key: string, after?: Cursor) {
    return this.access.transaction(() => {
      const rule = this.find(name);
      check(rule && rule.version === version, "stale_hook");
      const e = rule.entries.find((r) => r.key === key);
      check(e, "outside_account");
      const at = this.access.list().filter((h) => h.key === key && !h.observe && h.on !== "none");
      check(
        at.every((h) => h.managedBy === name),
        "fixed_binding",
      );
      if (after) {
        check(e.state === "paused" && !at.length, "not_paused");
        e.state = "pending";
        e.after = after;
      } else {
        check(e.state !== "paused", "already_paused");
        for (const h of at) this.db.prepare("DELETE FROM hooks WHERE id=?").run(h.id);
        e.state = "paused";
        delete e.after;
      }
      // A sibling may be waiting for its first input or for a Session POST
      // to return. Keep that approval, without reviving this entry's old
      // activation after a pause/resume. Full account edits rebuild entries.
      for (const other of rule.entries) {
        if (other !== e && (other.state === "pending" || other.state === "allocating"))
          other.approvedAt ??= rule.version;
      }
      delete e.approvedAt;
      rule.version = this.access.next(name);
      this.save(rule);
      return rule;
    });
  }
  pending(): Pending[] {
    return this.list().flatMap(({ name, version, back, entries }) =>
      entries.flatMap((e) =>
        e.state === "pending" && e.after
          ? [
              {
                name,
                version: e.approvedAt ?? version,
                back,
                key: e.key,
                scope: e.scope,
                after: e.after,
                on: "mention" as const,
              },
            ]
          : [],
      ),
    );
  }
  private transition(p: Pending, from: Entry["state"], to: Entry["state"]) {
    const rule = this.find(p.name),
      entry = rule?.entries.find((e) => e.key === p.key);
    check(
      rule && entry?.state === from && (entry.approvedAt ?? rule.version) === p.version,
      "stale_account",
    );
    entry.state = to;
    if (to === "managed") delete entry.approvedAt;
    this.save(rule);
    return rule;
  }
  async allocate(p: Pending, create: () => Promise<string>) {
    const { back } = this.access.transaction(() => this.transition(p, "pending", "allocating"));
    const session = identifier(await create());
    return this.access.transaction(() => {
      this.transition(p, "allocating", "managed");
      check(
        !this.access
          .list()
          .some(
            (h) => h.session === session || (h.key === p.key && !h.observe && h.on !== "none"),
          ) && !this.db.prepare("SELECT 1 FROM contexts WHERE session=?").get(session),
        "not_fresh",
      );
      return this.access.install(
        {
          name: "auto_" + randomUUID(),
          session,
          kind: "group",
          key: p.key,
          scope: p.scope,
          after: p.after,
          on: "mention",
          observe: false,
          back,
        },
        undefined,
        p.name,
      );
    });
  }
}
