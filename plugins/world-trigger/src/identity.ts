import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { check, digest, identifier } from "./delivery.js";
import { cursor, type Cursor, type Hook } from "./hooks.js";
import { admitted, type Input } from "./manager.js";

export type Role = "operator" | "steward" | "reporter";
type Action = "inspect" | "rotate" | "share" | "report";
type Selection = Pick<Hook, "name" | "version">;
type Binding = Pick<Hook, "id" | "key">;
export type PairRequest = Selection & {
  role: Role;
  sender?: string;
  targets?: Selection[];
};
export type Grant = {
  id: string;
  name: string;
  role: Role;
  targets: string[];
  sender: string;
};
type Challenge = {
  id: string;
  lease: string;
  proof: string;
  expiresAt: number;
  role: Role;
  expected?: string;
  sender?: string;
  after?: Cursor;
  source: Binding & Selection;
  targets: (Binding & Selection)[];
};
type Access = {
  transaction: <T>(fn: () => T) => T;
  list: () => Hook[];
  retire?: (generation: string) => void;
  get: (name: string) => Hook | undefined;
};

const ttl = 5 * 60_000;
function fingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function same(a: Binding, b: Binding) {
  return a.id === b.id && a.key === b.key;
}
function direct(e: Input) {
  return (
    e.platform === "qq" &&
    e.original === true &&
    e.self === false &&
    !e.media.length &&
    (e.kind === "private" || (e.kind === "group" && e.mentioned === true)) &&
    fingerprint(e.sender) &&
    fingerprint(e.eventId)
  );
}
function summary(p: Challenge) {
  const { id, role, expected, expiresAt } = p;
  return {
    id,
    role,
    expected,
    expiresAt,
    name: p.source.name,
    targets: p.targets.map((t) => t.name),
  };
}

// No remote grant can issue or confirm another grant. Only accept() consumes
// the challenge from QQ. begin/confirm/list/pending/revoke are host-only.
export class IdentityStore {
  private readonly challenges = new Map<string, Challenge>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly access: Access,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS identity_grants(
        id TEXT PRIMARY KEY,lease TEXT NOT NULL,hook TEXT NOT NULL,source TEXT NOT NULL,
        sender TEXT NOT NULL,role TEXT NOT NULL,targets TEXT NOT NULL,
        UNIQUE(lease,hook,sender,role));
      CREATE TABLE IF NOT EXISTS identity_events(event TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS identity_checkpoints(
        grant_id TEXT PRIMARY KEY REFERENCES identity_grants(id) ON DELETE CASCADE,
        epoch TEXT NOT NULL,seq INTEGER NOT NULL);
    `);
  }

  private prune() {
    const now = Date.now();
    for (const [id, p] of this.challenges)
      if (now >= p.expiresAt || now < p.expiresAt - ttl) this.challenges.delete(id);
  }

  private exclusive(h: Hook, all: Hook[]) {
    if (all.filter((x) => x.key === h.key && !x.observe && x.on !== "none").length !== 1)
      return false;
    if (h.observe || h.on === "none") return false;
    // A removed peer can still be present in model history.
    return (
      h.kind === "group" ||
      (!all.some((x) => x.session === h.session && x.id !== h.id) &&
        !this.db
          .prepare("SELECT 1 FROM contexts WHERE session=? AND source<>?")
          .get(h.session, h.key))
    );
  }

  private select({ name, version }: Selection, kind: Hook["kind"], all: Hook[]) {
    const h = this.access.get(identifier(name));
    check(h && h.version === version && h.kind === kind, "stale_hook");
    check(this.exclusive(h, all), "ambiguous_current");
    return { name, version, id: h.id, key: h.key };
  }

  begin(lease: string, o: PairRequest) {
    check(fingerprint(lease), "invalid_lease");
    const { role, sender: expected, targets = [] } = o;
    const multi = role === "steward";
    check(multi || role === "operator" || role === "reporter", "invalid_role");
    check(fingerprint(expected) || (multi && expected === undefined), "sender_required");
    check(
      Array.isArray(targets) &&
        (multi ? targets.length >= 1 && targets.length <= 8 : targets.length === 0),
      "invalid_targets",
    );
    const { source, groups } = this.access.transaction(() => {
      const all = this.access.list();
      const source = this.select(o, multi ? "private" : "group", all);
      const groups = multi ? Array.from(targets, (t) => this.select(t, "group", all)) : [source];
      check(new Set(groups.map((t) => t.key)).size === groups.length, "invalid_targets");
      return { source, groups };
    });
    this.prune();
    for (const [id, p] of this.challenges)
      if (
        p.lease === lease &&
        p.source.id === source.id &&
        p.role === role &&
        p.expected === expected
      )
        this.challenges.delete(id);
    const code = randomBytes(12).toString("hex");
    const challenge = {
      id: randomUUID(),
      lease,
      role,
      source,
      targets: groups,
      expected,
      expiresAt: Date.now() + ttl,
      proof: digest(["world.control.v1", "pair", code]),
    };
    this.challenges.set(challenge.id, challenge);
    return { ...summary(challenge), code };
  }

  // Pending challenges bind versions too. Installed roles follow a session
  // rotation, but never move to a replacement input at the same display name.
  private current(p: Challenge) {
    const all = this.access.list();
    const current = (s: Binding & Selection) => {
      const h = all.find((x) => same(s, x));
      return h && h.version === s.version && this.exclusive(h, all) ? h : undefined;
    };
    return p.targets.every(current) ? current(p.source) : undefined;
  }

  accept(lease: string, e: Input): boolean {
    if (e.control?.op !== "pair" || !fingerprint(e.eventId)) return false;
    const proof = e.control.proof;
    const accepted = this.access.transaction(() => {
      // Consume refusals as well: a replay after a policy change is not a
      // fresh response, even if it arrives on a different subscription.
      if (
        !this.db.prepare("INSERT OR IGNORE INTO identity_events VALUES (?)").run(e.eventId).changes
      )
        return;
      this.prune();
      if (!direct(e) || e.text !== "") return;
      for (const p of this.challenges.values()) {
        if (p.lease !== lease || p.proof !== proof || p.sender || p.source.key !== e.key) continue;
        if (p.expected && p.expected !== e.sender) return;
        const h = this.current(p);
        if (h && h.kind === e.kind && admitted(h, e)) return p;
      }
    });
    if (!accepted) return false;
    accepted.after = cursor(e.cursor);
    accepted.sender = e.sender;
    return true;
  }

  pending(lease: string) {
    this.prune();
    return [...this.challenges.values()]
      .filter((p) => p.lease === lease && this.current(p))
      .map((p) => ({ ...summary(p), sender: p.sender }));
  }

  confirm(lease: string, id: string, sender: string, checkpoint?: Cursor): Grant {
    const grant = this.access.transaction(() => {
      this.prune();
      const p = this.challenges.get(identifier(id));
      check(
        p && p.lease === lease && p.sender && p.sender === sender && p.after,
        "pair_unverified",
      );
      check(this.current(p), "stale_hook");
      const after = checkpoint ? cursor(checkpoint) : p.after;
      check(after.epoch === p.after.epoch && after.seq >= p.after.seq, "stale_checkpoint");
      const grantId = randomUUID();
      // Older Workers ignore the grant's lower bound on input positions.
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 6)
        this.db.exec("PRAGMA user_version=6");
      const targets = p.targets.map(({ id, key }) => ({ id, key }));
      const previous = this.db
        .prepare("SELECT id FROM identity_grants WHERE lease=? AND hook=? AND sender=? AND role=?")
        .get(lease, p.source.id, sender, p.role);
      if (previous) this.access.retire?.(digest([previous.id]));
      this.db
        .prepare("INSERT OR REPLACE INTO identity_grants VALUES (?,?,?,?,?,?,?)")
        .run(grantId, lease, p.source.id, p.source.key, sender, p.role, JSON.stringify(targets));
      this.db
        .prepare("INSERT INTO identity_checkpoints VALUES (?,?,?)")
        .run(grantId, after.epoch, after.seq);
      return {
        id: grantId,
        name: p.source.name,
        role: p.role,
        sender,
        targets: summary(p).targets,
      };
    });
    this.challenges.delete(id);
    return grant;
  }

  list(lease: string): Grant[] {
    const all = this.access.list();
    return this.db
      .prepare("SELECT * FROM identity_grants WHERE lease=?")
      .all(lease)
      .flatMap((r) => {
        const source = all.find((h) => h.id === r.hook && h.key === r.source);
        if (!source) return [];
        const scopes: Binding[] = JSON.parse(String(r.targets));
        const targets = scopes.flatMap((s) => all.filter((h) => same(h, s)).map((h) => h.name));
        return [
          {
            id: String(r.id),
            name: source.name,
            role: r.role as Role,
            sender: String(r.sender),
            targets,
          },
        ];
      });
  }

  revoke(lease: string, id: string) {
    return this.access.transaction(() => {
      const removed =
        this.db
          .prepare("DELETE FROM identity_grants WHERE lease=? AND id=?")
          .run(lease, identifier(id)).changes === 1;
      if (removed) this.access.retire?.(digest([id]));
      return removed;
    });
  }

  // Caller holds the Hooks write transaction.
  invalidate(hookId: string) {
    const removed = this.db
      .prepare(
        `DELETE FROM identity_grants WHERE hook=? OR EXISTS (
      SELECT 1 FROM json_each(targets) WHERE json_extract(value,'$.id')=?) RETURNING id`,
      )
      .all(hookId, hookId);
    for (const row of removed) this.access.retire?.(digest([row.id]));
    for (const [id, p] of this.challenges)
      if (p.source.id === hookId || p.targets.some((t) => t.id === hookId))
        this.challenges.delete(id);
  }

  // Read-only so the host can recheck the exact grant generation under
  // the same lock as its final mutation after any network round-trip.
  token(lease: string, e: Input, op: Action, targets: Hook[]): string | undefined {
    if (!direct(e) || e.control?.op === "pair") return;
    if (op === "share" ? targets.length < 2 || targets.length > 8 : targets.length !== 1) return;
    if (new Set(targets.map((t) => t.key)).size !== targets.length) return;
    const all = this.access.list();
    const source = all.find(
      (h) => h.key === e.key && h.kind === e.kind && !h.observe && h.on !== "none",
    );
    if (!source || !this.exclusive(source, all) || !admitted(source, e)) return;
    const role = source.kind === "private" ? "steward" : op === "report" ? "reporter" : "operator";
    if (role === "steward") {
      if (op !== "inspect" && op !== "share") return;
    } else if (
      (op !== "inspect" && op !== "rotate" && op !== "report") ||
      !same(source, targets[0]!)
    )
      return;
    const r = this.db
      .prepare(
        `SELECT id,targets,epoch,seq FROM identity_grants
      LEFT JOIN identity_checkpoints ON grant_id=id
      WHERE lease=? AND hook=? AND source=? AND sender=? AND role=?`,
      )
      .get(lease, source.id, source.key, e.sender, role);
    // Pre-v6 grants have no checkpoint. A new Receiver epoch has no pending
    // deliveries from the old in-memory queue and restarts sequence numbers.
    if (!r || (r.epoch === e.cursor.epoch && Number(r.seq) >= e.cursor.seq)) return;
    const allowed: Binding[] = JSON.parse(String(r.targets));
    for (const t of targets) {
      if (!allowed.some((s) => same(s, t))) return;
      const h = all.find((x) => same(x, t));
      if (!h || h.kind !== "group" || h.version !== t.version || !this.exclusive(h, all)) return;
    }
    return String(r.id);
  }
}
