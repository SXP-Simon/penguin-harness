import type { DatabaseSync } from "node:sqlite";
import { Accounts } from "./accounts.js";
import { randomUUID } from "node:crypto";
import { check, identifier } from "./delivery.js";
import { plan, type Destination, type Presentation } from "./output-policy.js";

export type Mode = "message" | "mention";
export type Cursor = { epoch: string; seq: number };
export function cursor(input: unknown): Cursor {
  const c = input as Cursor;
  check(c && Number.isSafeInteger(c.seq) && c.seq >= 0, "invalid_checkpoint");
  return { epoch: identifier(c.epoch), seq: c.seq };
}
export type HookInput = Presentation & {
  after?: Cursor;
  name: string;
  scope: string;
  key: string;
  kind: "group" | "private";
  session: string;
  on: Mode | "none";
  back: Destination;
  observe: boolean;
};
export type Hook = HookInput & { id: string; version: number; managedBy?: string };
export type Filter = { scope?: string; session?: string };

export function pathOf(value: unknown) {
  check(typeof value === "string" && value.length <= 2048, "invalid_path");
  const parts = value.split("/");
  check(parts.length <= 64, "invalid_path");
  parts.forEach(identifier);
  return value;
}

function valid(spec: HookInput) {
  identifier(spec.name);
  identifier(spec.session);
  pathOf(spec.scope);
  check(/^[a-f0-9]{64}$/.test(spec.key), "invalid_scope");
  check(spec.kind === "group" || spec.kind === "private", "invalid_kind");
  plan(spec);
}

// One project per file. Never open a legacy Trigger store as a Hook database.
export class Hooks {
  readonly accounts: Accounts;
  private readonly db: DatabaseSync;
  constructor(file: string, project: string) {
    identifier(project);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    this.db = new DatabaseSync(file, { timeout: 2000 });
    try {
      this.change(() => {
        const tag = this.db.prepare("PRAGMA application_id").get()?.application_id;
        if (tag === 0) {
          check(!this.db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get(), "not_hook_database");
          this.db.exec(`
          PRAGMA application_id=0x494d4831;
          PRAGMA user_version=1;
          CREATE TABLE project(id TEXT PRIMARY KEY);
          CREATE TABLE hooks(
            id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,scope TEXT NOT NULL,
            source TEXT NOT NULL,session TEXT NOT NULL,back TEXT NOT NULL,spec TEXT NOT NULL);
          CREATE INDEX by_session ON hooks(session);
          CREATE INDEX by_source ON hooks(source);
          CREATE UNIQUE INDEX auto_reply ON hooks(source) WHERE back='origin';
          CREATE TABLE generations(name TEXT PRIMARY KEY,version INTEGER NOT NULL);
          CREATE TABLE contexts(session TEXT,source TEXT,PRIMARY KEY(session,source));
          `);
          this.db.prepare("INSERT INTO project VALUES (?)").run(project);
        }
        check(
          this.db.prepare("PRAGMA application_id").get()?.application_id === 0x494d4831 &&
            [1, 2, 3].includes(Number(this.db.prepare("PRAGMA user_version").get()?.user_version)),
          "not_hook_database",
        );
        check(this.db.prepare("SELECT id FROM project").get()?.id === project, "wrong_project");
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS runs (
            hook TEXT,event TEXT,version INTEGER NOT NULL,state TEXT NOT NULL,
            PRIMARY KEY(hook,event));
          CREATE TABLE IF NOT EXISTS replies (event TEXT PRIMARY KEY,hook TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS output_sessions (session TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS output_parts (
            hook TEXT,version INTEGER,task TEXT,part INTEGER,state TEXT NOT NULL,
            PRIMARY KEY(hook,version,task,part));
          CREATE TABLE IF NOT EXISTS rotations (
            event TEXT PRIMARY KEY,hook TEXT NOT NULL,state TEXT NOT NULL,result TEXT);
        `);
      });
      this.accounts = new Accounts(this.db, {
        transaction: (fn) => this.change(fn),
        list: () => this.list(),
        next: (name) => this.next(name),
        install: (input, before, owner) => this.write(input, before, false, owner),
      });
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  close() {
    this.db.close();
  }
  private change<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  list({ scope, session }: Filter = {}): Hook[] {
    const path = scope === undefined ? null : pathOf(scope);
    const target = session === undefined ? null : identifier(session);
    return this.db
      .prepare(
        "SELECT spec FROM hooks WHERE (? IS NULL OR scope=?) AND (? IS NULL OR session=?) ORDER BY name",
      )
      .all(path, path, target, target)
      .map((row) => JSON.parse(String(row.spec)));
  }
  // A display rename is not a change to input authority or the target Session.
  rename(key: string, scope: string) {
    pathOf(scope);
    this.change(() => {
      for (const row of this.db
        .prepare("SELECT spec FROM hooks WHERE source=? AND scope<>?")
        .all(key, scope)) {
        const hook: Hook = JSON.parse(String(row.spec));
        this.db
          .prepare("UPDATE hooks SET scope=?,spec=? WHERE id=?")
          .run(scope, JSON.stringify({ ...hook, scope }), hook.id);
      }
    });
  }
  get(name: string): Hook | undefined {
    const row = this.db.prepare("SELECT spec FROM hooks WHERE name=?").get(identifier(name));
    return row && JSON.parse(String(row.spec));
  }
  private current(name: string, version: number): Hook {
    const hook = this.get(name);
    check(hook && hook.version === version, "stale_hook");
    return hook;
  }
  set(input: HookInput, expected?: number, shareContext = false) {
    valid(input);
    return this.change(() => {
      const before = this.get(input.name);
      if (before) check(before.version === expected, "stale_hook");
      else check(expected === undefined, "missing_hook");
      check(!this.accounts.find(input.name), "name_in_use");
      if (before?.managedBy) this.accounts.pause(before.key);
      if (!input.observe && input.on !== "none") {
        check(
          !this.list().some((h) => h.key === input.key && h.managedBy && h.id !== before?.id),
          "pin_existing_binding",
        );
        this.accounts.pause(input.key);
      }
      return this.write(input, before, shareContext);
    });
  }
  private next(name: string) {
    return Number(
      this.db
        .prepare(
          "INSERT INTO generations VALUES (?,1) ON CONFLICT(name) DO UPDATE SET version=version+1 RETURNING version",
        )
        .get(name)?.version,
    );
  }
  private write(input: HookInput, before: Hook | undefined, share: boolean, managedBy?: string) {
    valid(input);
    const { name, scope, session, key, kind, on, observe, back } = input;
    const id = before?.id ?? randomUUID();
    const format = plan(input);
    // Do not let a v1 Worker silently reinterpret a v2 policy as final reply.
    if (
      on === "none" ||
      format.emit !== (back === "origin" ? "final" : "none") ||
      format.markdown ||
      format.split === "line"
    )
      if (this.db.prepare("PRAGMA user_version").get()?.user_version === 1)
        this.db.exec("PRAGMA user_version=2");
    if (back === "origin")
      check(
        !this.db
          .prepare("SELECT 1 FROM hooks WHERE source=? AND back='origin' AND id<>?")
          .get(key, id),
        "ambiguous_reply",
      );
    // An observation is scoped and never enters a model automatically.
    // Remember all past Task sources: unbinding doesn't erase model history.
    if (on === "none") {
      check(
        !this.db.prepare("SELECT 1 FROM contexts WHERE session=?").get(session),
        "im_history_not_exportable",
      );
      check(
        !this.db
          .prepare("SELECT 1 FROM hooks WHERE session=? AND source=? AND back='scope' AND id<>?")
          .get(session, key, id),
        "duplicate_output",
      );
      this.db.prepare("INSERT OR IGNORE INTO output_sessions VALUES (?)").run(session);
    } else if (!observe) {
      check(
        !this.db.prepare("SELECT 1 FROM output_sessions WHERE session=?").get(session),
        "separate_output_session",
      );
      const prior = this.db.prepare("SELECT source FROM contexts WHERE session=?").all(session);
      check(
        !prior.length || prior.some((row) => row.source === key) || share === true,
        "context_authorization_required",
      );
      this.db.prepare("INSERT OR IGNORE INTO contexts VALUES (?,?)").run(session, key);
    }
    const hook: Hook = {
      ...(managedBy ? { managedBy } : {}),
      ...(input.after ? { after: cursor(input.after) } : {}),
      name,
      id,
      version: this.next(name),
      scope,
      key,
      kind,
      session,
      on,
      observe,
      back,
      ...format,
    };
    this.db
      .prepare(
        `INSERT INTO hooks VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,source=excluded.source,
      session=excluded.session,back=excluded.back,spec=excluded.spec`,
      )
      .run(id, name, scope, key, session, back, JSON.stringify(hook));
    return hook;
  }
  remove(name: string, version: number) {
    return this.change(() => {
      const rule = this.accounts.find(name);
      if (rule) {
        this.accounts.remove(rule, version);
        return { removed: name, version };
      }
      const hook = this.current(name, version);
      if (hook.managedBy) this.accounts.pause(hook.key);
      this.db.prepare("DELETE FROM hooks WHERE id=?").run(hook.id);
      return { removed: name, version };
    });
  }
  matches(h: Hook) {
    const now = this.get(h.name);
    return now?.id === h.id && now.version === h.version;
  }
  claim(h: Hook, event: string) {
    return this.change(() => {
      if (!this.matches(h) || h.observe || h.on === "none") return false;
      return (
        this.db
          .prepare("INSERT OR IGNORE INTO runs VALUES (?,?,?,'started')")
          .run(h.id, identifier(event), h.version).changes === 1
      );
    });
  }
  // Mark before sending. A crash or ambiguous transport result must never
  // cause a second Task or an automatic retry of the same reply.
  finish(h: Hook, event: string, success: boolean, permit = success) {
    return this.change(() => {
      const changed = this.db
        .prepare(
          "UPDATE runs SET state=? WHERE hook=? AND event=? AND version=? AND state='started'",
        )
        .run(success ? "completed" : "failed", h.id, event, h.version).changes;
      if (
        !changed ||
        !success ||
        !permit ||
        !this.matches(h) ||
        h.back !== "origin" ||
        plan(h).emit !== "final"
      )
        return false;
      return (
        this.db.prepare("INSERT OR IGNORE INTO replies VALUES (?,?)").run(event, h.id).changes === 1
      );
    });
  }
  // Commit a marker before the irreversible call. An unconfirmed send blocks
  // the remainder of this Task, including a replay after process restart.
  reserveOutput(h: Hook, task: string, part: number, limit: number, explicit = false) {
    return this.change(() => {
      identifier(task);
      check(this.matches(h) && h.back !== "none" && !h.observe, "stale_hook");
      check(
        Number.isSafeInteger(part) && part >= 0 && Number.isSafeInteger(limit) && limit > 0,
        "invalid_output",
      );
      const keys = [h.id, h.version, task] as const;
      const prior = this.db
        .prepare(
          "SELECT part,state FROM output_parts WHERE hook=? AND version=? AND task=? ORDER BY part DESC LIMIT 33",
        )
        .all(...keys);
      check(
        prior.every((p) => p.state === "sent"),
        "output_unconfirmed",
      );
      if (prior.length && (Number(prior[0]?.part) >= part || prior.some((p) => p.part === 0)))
        return false;
      check(prior.length < limit && prior.length < 32, "output_limit");
      if (h.back === "origin") {
        check(
          this.db
            .prepare(
              "SELECT 1 FROM runs WHERE hook=? AND version=? AND event=? AND state='started'",
            )
            .get(...keys),
          "task_not_active",
        );
        if (
          !prior.length &&
          !this.db.prepare("INSERT OR IGNORE INTO replies VALUES (?,?)").run(task, h.id).changes
        )
          return false;
      }
      check(
        explicit ? h.back === "origin" && part === 0 : plan(h).emit !== "none" && part > 0,
        "output_disabled",
      );
      this.db.prepare("INSERT INTO output_parts VALUES (?,?,?,?,'reserved')").run(...keys, part);
      return true;
    });
  }
  confirmOutput(h: Hook, task: string, part: number) {
    check(
      this.db
        .prepare(
          "UPDATE output_parts SET state='sent' WHERE hook=? AND version=? AND task=? AND part=? AND state='reserved'",
        )
        .run(h.id, h.version, task, part).changes === 1,
      "unknown_output",
    );
  }
  // An ineligible command is consumed too. Re-evaluating its event after a
  // grant change or removal of a competing hook could reset another Session.
  refuseRotation(event: string) {
    this.db
      .prepare("INSERT INTO rotations VALUES (?,'','refused',NULL) ON CONFLICT(event) DO NOTHING")
      .run(identifier(event));
  }
  async rotate(
    name: string,
    version: number,
    create: (old: string) => Promise<string>,
    event?: string,
    eligible: () => boolean = () => true,
  ): Promise<Hook> {
    const start = this.change(() => {
      if (event !== undefined) {
        const previous = this.db
          .prepare("SELECT state,result FROM rotations WHERE event=?")
          .get(identifier(event));
        if (previous) {
          check(previous.state !== "refused", "control_refused");
          check(previous.state === "completed", "rotation_unconfirmed");
          const result: Hook = JSON.parse(String(previous.result));
          // A name may have been rebound to a different scope or recreated.
          // Its new owner must not receive a previous Session's identifier.
          const current = this.get(name);
          check(
            result.name === name && current?.id === result.id && current.key === result.key,
            "wrong_rotation",
          );
          return { previous: result };
        }
      }
      const h = this.current(name, version);
      if (event !== undefined)
        this.db.prepare("INSERT INTO rotations VALUES (?,?,'started',NULL)").run(event, h.id);
      return { h };
    });
    if (start.previous) return start.previous;
    const h = start.h;
    try {
      const next = identifier(await create(h.session));
      check(next !== h.session, "unchanged_session");
      return this.change(() => {
        check(this.matches(h) && eligible(), "stale_hook");
        const updated = this.write({ ...h, session: next }, h, false, h.managedBy);
        if (event !== undefined)
          this.db
            .prepare("UPDATE rotations SET state='completed',result=? WHERE event=?")
            .run(JSON.stringify(updated), event);
        return updated;
      });
    } catch (e) {
      if (event !== undefined)
        this.db.prepare("UPDATE rotations SET state='failed' WHERE event=?").run(event);
      throw e;
    }
  }
}
