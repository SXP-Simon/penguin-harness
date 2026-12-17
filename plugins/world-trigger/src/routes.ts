import type { DatabaseSync } from "node:sqlite";
import { check, delivery, identifier } from "./delivery.js";

type Rule = {
  name: string;
  consumer: string;
  subscription: string;
  key: string;
  match: "message" | "mention";
  session: string;
  back: "origin" | "none";
};
type Binding = Rule & { revision: number };

// One local operator and database per project. No platform secrets, source JSON,
// model input or outputs are persisted here. A session never changes origin.
export class Routes {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    // Resolve lazily. The CLI bundler strips the node: prefix from static
    // imports, but SQLite is available only as a prefix-only builtin.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    this.db = new DatabaseSync(file, { timeout: 2000 });
    try {
      this.change(() => {
        const tag = this.db.prepare("PRAGMA application_id").get()?.application_id;
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        if (tag === 0x57545247) {
          check(version === 1, "unsupported_trigger_schema");
        } else {
          const occupied = this.db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
          check(tag === 0 && version === 0 && !occupied, "not_a_trigger_database");
          this.db.exec(`
      PRAGMA application_id=0x57545247;
      PRAGMA user_version=1;
      CREATE TABLE IF NOT EXISTS bindings (
        name TEXT PRIMARY KEY, source TEXT UNIQUE, session TEXT UNIQUE, spec TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owners (session TEXT PRIMARY KEY, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (name TEXT PRIMARY KEY, rev INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS plans (
        delivery TEXT PRIMARY KEY, rule TEXT NOT NULL, rev INTEGER NOT NULL, event TEXT NOT NULL);
    `);
        }
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          alias TEXT PRIMARY KEY, scope TEXT NOT NULL, id TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS executions (
          event TEXT PRIMARY KEY, alias TEXT NOT NULL, phase TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS one_active ON executions(alias)
          WHERE phase='running';
        `);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private change<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private get(name: string): Binding | undefined {
    const row = this.db.prepare("SELECT spec FROM bindings WHERE name=?").get(identifier(name));
    return row && JSON.parse(String(row.spec));
  }

  list(): Binding[] {
    return this.db
      .prepare("SELECT spec FROM bindings ORDER BY name")
      .all()
      .map((row) => JSON.parse(String(row.spec)));
  }

  private save(rule: Rule) {
    const { name, consumer, subscription, key, match, session, back } = rule;
    [name, consumer, subscription, session].forEach(identifier);
    check(/^[0-9a-f]{64}$/.test(key), "invalid_channel_key");
    check(match === "mention" || match === "message", "invalid_match");
    check(back === "none" || back === "origin", "invalid_return");
    const owner = this.db.prepare("SELECT source FROM owners WHERE session=?").get(session);
    check(!owner || owner.source === key, "session_belongs_to_another_channel");
    this.db.prepare("INSERT OR IGNORE INTO owners VALUES (?,?)").run(session, key);
    const version = this.db
      .prepare(
        "INSERT INTO versions VALUES (?,1) ON CONFLICT(name) DO UPDATE SET rev=rev+1 RETURNING rev",
      )
      .get(name);
    const next = {
      name,
      consumer,
      subscription,
      key,
      match,
      session,
      back,
      revision: Number(version?.rev),
    };
    this.db
      .prepare("INSERT INTO bindings VALUES (?,?,?,?)")
      .run(name, key, session, JSON.stringify(next));
    return next;
  }

  set(rule: Rule) {
    return this.change(() => {
      check(!this.get(rule.name), "already_bound");
      return this.save(rule);
    });
  }

  replace(name: string, from: string, revision: number, to?: string) {
    return this.change(() => {
      const rule = this.get(name);
      check(rule && rule.session === from && rule.revision === revision, "stale_binding");
      this.db.prepare("DELETE FROM bindings WHERE name=?").run(name);
      if (to === undefined) return { removed: name };
      check(to !== from, "unchanged_session");
      return this.save({ ...rule, session: to });
    });
  }

  explain(name: string, input: unknown) {
    return this.decide(name, input, true);
  }

  private decide(name: string, input: unknown, simulation: boolean) {
    const rule = this.get(name);
    const e = delivery(input);
    if (!rule) return { action: "skip", reason: "unbound" } as const;
    if (rule.key !== e.key || rule.consumer !== e.consumer || rule.subscription !== e.subscription)
      return { action: "skip", reason: "wrong_source" } as const;
    if (e.self) return { action: "skip", reason: "self" } as const;
    if (rule.match === "mention" && !e.mentioned)
      return { action: "skip", reason: "not_mentioned" } as const;
    if (simulation && this.db.prepare("SELECT 1 FROM plans WHERE delivery=?").get(e.deliveryId))
      return { action: "skip", reason: "duplicate" } as const;
    return {
      action: "would_run",
      session: rule.session,
      revision: rule.revision,
      deliveryId: e.deliveryId,
      eventId: e.eventId,
      back: rule.back,
    } as const;
  }

  // Simulation only. No Session or Task is created by this transaction.
  plan(name: string, input: unknown) {
    return this.change(() => {
      const p = this.explain(name, input);
      if (p.action === "would_run")
        this.db
          .prepare("INSERT INTO plans VALUES (?,?,?,?)")
          .run(p.deliveryId, name, p.revision, p.eventId);
      return p;
    });
  }

  // Commit the claim before any external I/O. An ambiguous Task keeps the
  // alias blocked until an operator inspects it and moves to a fresh alias.
  claim(name: string, input: unknown, scope: string, expectedRevision: number) {
    return this.change(() => {
      check(this.get(name)?.revision === expectedRevision, "stale_binding");
      const p = this.decide(name, input, false);
      if (p.action === "skip") return p;
      const old = this.db.prepare("SELECT phase FROM executions WHERE event=?").get(p.eventId);
      if (old)
        return {
          action: "skip",
          reason: old.phase === "running" ? "pending" : "consumed",
        } as const;
      const s = this.db.prepare("SELECT id,scope FROM sessions WHERE alias=?").get(p.session);
      check(!s || s.scope === scope, "session_scope_changed");
      check(
        !this.db
          .prepare("SELECT 1 FROM executions WHERE alias=? AND phase='running'")
          .get(p.session),
        "session_busy",
      );
      this.db.prepare("INSERT INTO executions VALUES (?,?,'running')").run(p.eventId, p.session);
      return { ...p, action: "run", sessionId: s ? String(s.id) : undefined } as const;
    });
  }

  complete(name: string, eventId: string, revision: number, scope: string, sessionId: string) {
    return this.change(() => {
      const row = this.db
        .prepare(
          "UPDATE executions SET phase='consumed' WHERE event=? AND phase='running' RETURNING alias",
        )
        .get(eventId);
      check(row, "missing_claim");
      const alias = String(row.alias);
      this.db
        .prepare("INSERT INTO sessions VALUES (?,?,?) ON CONFLICT(alias) DO NOTHING")
        .run(alias, scope, identifier(sessionId));
      const s = this.db.prepare("SELECT id,scope FROM sessions WHERE alias=?").get(alias);
      check(s?.id === sessionId && s.scope === scope, "session_mismatch");
      const current = this.get(name);
      return (
        current?.revision === revision && current.session === alias && current.back === "origin"
      );
    });
  }

  preview(deliveryId: string) {
    const p = this.db
      .prepare("SELECT rule,rev,event FROM plans WHERE delivery=?")
      .get(identifier(deliveryId));
    check(p, "unknown_plan");
    const rule = this.get(String(p.rule));
    if (!rule || rule.revision !== p.rev) return { action: "skip", reason: "stale_binding" };
    if (rule.back !== "origin") return { action: "skip", reason: "no_auto_reply" };
    return { action: "check_world_reply", eventId: String(p.event) };
  }
}
