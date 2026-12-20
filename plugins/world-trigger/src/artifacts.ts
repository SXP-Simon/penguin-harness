import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { approvedFile, maxFileBytes, sha256 } from "./artifact-file.js";
import { prepareUpload, verifyTarget, type ArtifactResult } from "./artifact-upload.js";
import { check, digest, identifier } from "./delivery.js";
import { world, type Call } from "./dispatch.js";
import { pathOf } from "./hooks.js";

export type { ArtifactResult };

// Constructed by Worker from the active event and its independently verified
// grant. No fields of this object, including the target, are agent arguments.
export type ArtifactGrant = Readonly<{
  taskId: string;
  eventId: string;
  hookId: string;
  version: number;
  session: string;
  sender: string;
  grantId: string;
  scope: string;
  key: string;
  kind: "private" | "group";
  expiresAt: number;
}>;

type Host = {
  current(a: ArtifactGrant): boolean;
  check?(a: ArtifactGrant): Promise<boolean>;
  call?: Call;
  now?: () => number;
  renderPdf?(text: string): Promise<Uint8Array>;
};
type Item = Awaited<ReturnType<typeof approvedFile>> & { artifactId: string; owner: boolean };
type Task = { grant: ArtifactGrant; items: Item[]; stop: AbortController };
const describe = ({ artifactId, name, size }: Item) => ({ artifactId, name, size });
const attempt = (eventId: string) => digest(["artifact-send-v1", eventId]);

function validate(a: ArtifactGrant) {
  for (const id of [a.taskId, a.hookId, a.session, a.sender]) identifier(id);
  for (const hash of [a.key, a.eventId, a.grantId])
    check(/^[a-f0-9]{64}$/.test(identifier(hash)), "invalid_artifact_grant");
  pathOf(a.scope);
  check(
    (a.kind === "group" || a.kind === "private") &&
      Number.isSafeInteger(a.version) &&
      a.version > 0 &&
      Number.isSafeInteger(a.expiresAt),
    "invalid_artifact_grant",
  );
}

export class Artifacts {
  private readonly tasks = new Map<string, Task>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly host: Host,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS artifact_sends (" +
        "attempt TEXT PRIMARY KEY, state TEXT NOT NULL, possible INTEGER NOT NULL)",
    );
  }

  private live(t: Task) {
    const { grant: a } = t;
    try {
      const now = (this.host.now ?? Date.now)();
      return (
        !t.stop.signal.aborted &&
        a.expiresAt > now &&
        a.expiresAt <= now + 900000 &&
        this.host.current(a) === true
      );
    } catch {
      return false;
    }
  }

  private task(input: ArtifactGrant) {
    const a = Object.freeze({ ...input });
    validate(a);
    const existing = this.tasks.get(a.taskId);
    if (existing) {
      const keys = Object.keys(existing.grant) as (keyof ArtifactGrant)[];
      check(
        keys.every((k) => existing.grant[k] === a[k]),
        "wrong_artifact_grant",
      );
      check(this.live(existing), "artifact_denied");
      return existing;
    }
    const task = { grant: a, items: [], stop: new AbortController() };
    check(this.live(task), "artifact_denied");
    this.tasks.set(a.taskId, task);
    return task;
  }

  release(taskId: string) {
    const t = this.tasks.get(taskId);
    this.tasks.delete(taskId);
    t?.stop.abort();
  }

  list(a: ArtifactGrant) {
    return this.task(a).items.map(describe);
  }

  private add(t: Task, owner: boolean, source: Awaited<ReturnType<typeof approvedFile>>) {
    check(this.live(t), "artifact_denied");
    check(!t.items.some((i) => i.owner === owner), "artifact_limit");
    const item = { ...source, artifactId: randomUUID(), owner };
    t.items.push(item);
    return describe(item);
  }

  // Local owner entry point. Never register it as an agent tool.
  async approveFile(a: ArtifactGrant, absolutePath: string, current: () => boolean = () => true) {
    const task = this.task(a);
    check(current(), "artifact_denied");
    const file = await approvedFile(absolutePath);
    check(current(), "artifact_denied");
    return this.add(task, true, file);
  }

  async report(a: ArtifactGrant, text: string, format: "txt" | "pdf" = "txt") {
    const task = this.task(a);
    check(
      typeof text === "string" &&
        text.length <= 65536 &&
        text.trim() &&
        Buffer.byteLength(text) <= 65536 &&
        !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) &&
        (format === "txt" || format === "pdf"),
      "invalid_artifact_report",
    );
    let bytes: Buffer<ArrayBuffer>;
    if (format === "pdf") {
      check(this.host.renderPdf, "pdf_renderer_unavailable");
      const rendered = await this.host.renderPdf(text);
      check(rendered.byteLength <= maxFileBytes, "artifact_limit");
      bytes = Buffer.from(rendered);
      check(bytes.toString("latin1", 0, 5) === "%PDF-", "invalid_pdf");
    } else {
      bytes = Buffer.from(text, "utf8");
    }
    return this.add(task, false, {
      name: "report." + format,
      size: bytes.length,
      hash: sha256(bytes),
      load: async () => bytes,
    });
  }

  status(eventId: string): ArtifactResult | undefined {
    const row = this.db
      .prepare("SELECT state,possible FROM artifact_sends WHERE attempt=?")
      .get(attempt(eventId));
    if (row)
      return {
        status: row.state as ArtifactResult["status"],
        mayHaveUploaded: row.possible === 1,
      };
  }

  async send(input: ArtifactGrant, artifactId: string): Promise<ArtifactResult> {
    const t = this.task(input);
    const a = t.grant;
    const item = t.items.find((i) => i.artifactId === artifactId);
    check(item, "unknown_artifact");
    check(!this.status(a.eventId), "artifact_already_attempted");
    await verifyTarget(this.host.call ?? world, a, item.size);
    check(
      this.live(t) && (!this.host.check || (await this.host.check(a)) === true),
      "artifact_denied",
    );
    check(this.live(t), "artifact_denied");
    const bytes = await item.load();
    check(bytes.length === item.size && sha256(bytes) === item.hash, "artifact_changed");
    const id = attempt(a.eventId);
    const upload = prepareUpload(a, item.name, id);
    check(this.live(t), "artifact_denied");
    // A crash after this point leaves a durable unknown result. Neither a new
    // task nor a regenerated artifact can spend the same event a second time.
    check(!this.db.isTransaction, "artifact_transaction_open");
    const claim = this.db
      .prepare("INSERT OR IGNORE INTO artifact_sends VALUES (?, 'unconfirmed', 1)")
      .run(id);
    check(claim.changes === 1, "artifact_already_attempted");
    const watch = setInterval(() => {
      if (!this.live(t)) t.stop.abort();
    }, 50).unref();
    try {
      const remaining = a.expiresAt - (this.host.now ?? Date.now)();
      const result: ArtifactResult =
        remaining > 0 && this.live(t)
          ? await upload(bytes, t.stop.signal, remaining)
          : { status: "rejected", mayHaveUploaded: false };
      this.db
        .prepare("UPDATE artifact_sends SET state=?,possible=? WHERE attempt=?")
        .run(result.status, Number(result.mayHaveUploaded), id);
      return result;
    } finally {
      clearInterval(watch);
    }
  }
}
