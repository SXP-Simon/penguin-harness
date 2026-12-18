import type { DatabaseSync } from "node:sqlite";
import type { AccountRecord } from "./account-plan.js";
import type { Pending } from "./accounts.js";
import { check, digest } from "./delivery.js";
import type { Hook, Mode } from "./hooks.js";

export type RecoveryLive = {
  // This is the project worker lock. Account ownership lives at the Receiver.
  exclusive: boolean;
  subscribed(key: string, on: Mode, origin: boolean): boolean;
};

type Source = Hook | Pending;

export function initRecovery(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS input_receipts (
    event TEXT NOT NULL, hook TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(event, hook)) WITHOUT ROWID`);
}

// Count deliveries per destination. The first mention can acquire a managed
// Hook between receipt and redelivery, so use the same slot on either side.
function destination(source: Source) {
  if ("id" in source && !source.managedBy) return source.id;
  return digest(["account-slot", source.key]);
}

// Only authenticated event digests enter the journal. These markers carry no
// Task authority. A redelivery still has to pass admission and Hooks.claim.
export function recordReceipt(db: DatabaseSync, event: string, sources: readonly Source[]) {
  check(/^[a-f0-9]{64}$/.test(event), "invalid_event_digest");
  const insert = db.prepare(`INSERT INTO input_receipts VALUES (?,?,'received')
    ON CONFLICT(event,hook) DO UPDATE SET state='received' WHERE state='interrupted'`);
  for (const source of sources) insert.run(event, destination(source));
}

export function ackReceipt(db: DatabaseSync, event: string, sources: readonly Source[]) {
  const ack = db.prepare("UPDATE input_receipts SET state='acknowledged' WHERE event=? AND hook=?");
  for (const source of sources) ack.run(event, destination(source));
}

// Older stores may lack group changes or blocked contexts. The artifact
// service also creates its journal lazily, so do not cache availability.
function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

// Startup only, inside Hooks.change after workerLock succeeds and before
// serving any work. Opening another handle or inspecting status must be inert.
export function markInterrupted(db: DatabaseSync) {
  check(db.isTransaction, "recovery_transaction_required");
  db.exec(`
    UPDATE input_receipts SET state='interrupted' WHERE state='received';
    UPDATE runs SET state='interrupted' WHERE state='started';
    UPDATE rotations SET state='interrupted' WHERE state='started';
    UPDATE output_parts SET state='unconfirmed' WHERE state='reserved';
  `);
  if (hasTable(db, "group_changes"))
    db.exec("UPDATE group_changes SET state='unconfirmed' WHERE state='started'");
}

function bindingStatus(db: DatabaseSync, live: RecoveryLive) {
  const bindings = {
    tasks: 0,
    subscribed: 0,
    observers: 0,
    observing: 0,
    outputOnly: 0,
    unavailable: 0,
    blocked: 0,
  };
  const locked = hasTable(db, "blocked_contexts")
    ? db.prepare("SELECT 1 FROM blocked_contexts WHERE session=?")
    : undefined;
  for (const row of db.prepare("SELECT spec FROM hooks").all()) {
    const h: Hook = JSON.parse(String(row.spec));
    if (h.on === "none") {
      bindings.outputOnly++;
      continue;
    }
    if (h.observe) bindings.observers++;
    else bindings.tasks++;
    if (locked?.get(h.session)) bindings.blocked++;
    else if (!live.subscribed(h.key, h.on, h.back === "origin")) bindings.unavailable++;
    else if (h.observe) bindings.observing++;
    else bindings.subscribed++;
  }
  // Allocating is already a durable barrier. Changing it to pending after a
  // crash could create a second Session for an unconfirmed host request.
  const sessions = { pending: 0, subscribed: 0, paused: 0, unconfirmed: 0 };
  for (const row of db.prepare("SELECT spec FROM account_rules").all()) {
    const rule: AccountRecord = JSON.parse(String(row.spec));
    for (const e of rule.entries) {
      if (e.state === "paused") sessions.paused++;
      if (e.state === "allocating") sessions.unconfirmed++;
      if (e.state === "pending") {
        sessions.pending++;
        if (e.after && live.subscribed(e.key, "mention", rule.back === "origin"))
          sessions.subscribed++;
      }
    }
  }
  function state() {
    if (bindings.subscribed) return "subscribed";
    if (sessions.subscribed) return "awaiting_first_input";
    if (bindings.blocked) return "context_blocked";
    if (bindings.observing) return "observing";
    if (bindings.unavailable || sessions.pending) return "unavailable";
    if (sessions.unconfirmed) return "allocation_unconfirmed";
    if (sessions.paused) return "paused";
    if (bindings.outputOnly) return "output_only";
    return live.exclusive ? "exclusive_without_binding" : "unbound";
  }
  return { state: state(), bindings, sessions };
}

function tally(db: DatabaseSync, table: "runs" | "rotations" | "input_receipts" | "group_changes") {
  const rows = db.prepare(`SELECT state,COUNT(*) AS n FROM ${table} GROUP BY state`).all();
  return (state: string) => Number(rows.find((r) => r.state === state)?.n ?? 0);
}

function artifactStatus(db: DatabaseSync) {
  if (!hasTable(db, "artifact_sends")) return {};
  // A rejected submission does not imply no bytes left the machine.
  const row = db
    .prepare(
      `SELECT COUNT(*) FILTER (WHERE state='confirmed') AS confirmed,
        COUNT(*) FILTER (WHERE state='unconfirmed') AS unconfirmed,
        COUNT(*) FILTER (WHERE state='rejected') AS rejected,
        COUNT(*) FILTER (WHERE possible=1) AS possible,
        COUNT(*) FILTER (WHERE state='rejected' AND possible=1) AS rejected_possible
      FROM artifact_sends`,
    )
    .get();
  return {
    artifactSends: {
      confirmed: Number(row?.confirmed),
      unconfirmed: Number(row?.unconfirmed),
      rejected: Number(row?.rejected),
      mayHaveUploaded: Number(row?.possible),
      rejectedMayHaveUploaded: Number(row?.rejected_possible),
    },
  };
}

function outputStatus(db: DatabaseSync) {
  // A v1 reply marker predates output_parts. Count it once as unknown. For
  // multipart output count each part, retaining its direction even after rm.
  const legacy = db
    .prepare(
      `
    SELECT COUNT(*) AS n FROM replies r JOIN runs t ON t.hook=r.hook AND t.event=r.event
    WHERE NOT EXISTS (SELECT 1 FROM output_parts p
      WHERE p.hook=t.hook AND p.version=t.version AND p.task=t.event)`,
    )
    .get();
  const parts = db
    .prepare(
      `
    SELECT COUNT(*) FILTER (WHERE p.state='sent') AS sent,
      COUNT(*) FILTER (WHERE p.state='reserved') AS reserved,
      COUNT(*) FILTER (WHERE p.state<>'sent' AND t.event IS NOT NULL) AS origin,
      COUNT(*) FILTER (WHERE p.state<>'sent' AND t.event IS NULL) AS scope
    FROM output_parts p LEFT JOIN runs t
      ON t.hook=p.hook AND t.version=p.version AND t.event=p.task`,
    )
    .get();
  return {
    sent: Number(parts?.sent),
    reserved: Number(parts?.reserved),
    originUnconfirmed: Number(parts?.origin) + Number(legacy?.n),
    scopeUnconfirmed: Number(parts?.scope),
  };
}

// Aggregate only. Never serialize a journal row, account, event, Hook or
// Session. A receipt can outlive both the input body and the binding.
export function recoveryStatus(db: DatabaseSync, live: RecoveryLive) {
  const receipt = tally(db, "input_receipts");
  const task = tally(db, "runs");
  const rotation = tally(db, "rotations");
  const group = hasTable(db, "group_changes") ? tally(db, "group_changes") : () => 0;
  const blocked = hasTable(db, "blocked_contexts")
    ? db.prepare("SELECT COUNT(*) AS n FROM blocked_contexts").get()
    : undefined;
  const history = db
    .prepare(
      `
    SELECT COUNT(*) AS tracked,COUNT(*) FILTER (WHERE sources>1) AS shared
    FROM (SELECT COUNT(*) AS sources FROM contexts GROUP BY session)`,
    )
    .get();
  return {
    exclusive: live.exclusive,
    exclusiveScope: "worker" as const,
    ...bindingStatus(db, live),
    receipts: {
      received: receipt("received"),
      interrupted: receipt("interrupted"),
      acknowledged: receipt("acknowledged"),
    },
    tasks: {
      inFlight: task("started"),
      interrupted: task("interrupted"),
      failed: task("failed"),
      completed: task("completed"),
    },
    output: outputStatus(db),
    ...artifactStatus(db),
    groupChanges: {
      inFlight: group("started"),
      completed: group("completed"),
      unconfirmed: group("unconfirmed"),
    },
    rotations: {
      inFlight: rotation("started"),
      interrupted: rotation("interrupted"),
      failed: rotation("failed"),
      completed: rotation("completed"),
      refused: rotation("refused"),
    },
    history: {
      trackedSessions: Number(history?.tracked),
      previouslySharedSessions: Number(history?.shared),
      ...(blocked ? { blockedSessions: Number(blocked.n) } : {}),
    },
  };
}
