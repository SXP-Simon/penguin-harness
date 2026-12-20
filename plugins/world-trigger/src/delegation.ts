import { setTimeout as delay } from "node:timers/promises";
import { check, digest, identifier } from "./delivery.js";
import { Proposals } from "./proposals.js";
import {
  Permissions,
  delegatedAction,
  reportRequest,
  type DelegatedAction,
} from "./delegated-action.js";
import { type ArtifactGrant, type Artifacts } from "./artifacts.js";
import { renderPdf } from "./report-pdf.js";
import { plan } from "./output-policy.js";
import type { Hook } from "./hooks.js";
import type { Manager, Input } from "./manager.js";

const uncertain = "文件可能已上传，投递未确认。请先核对，不会自动重发。";
export function unapprovedReport(e: Input) {
  if (
    e.platform === "qq" &&
    e.kind === "group" &&
    e.original &&
    e.mentioned &&
    !e.media.length &&
    reportRequest(e.text)?.send
  )
    return "本次没有获得文件发送授权，未提交发送。";
}
type Intent = NonNullable<ReturnType<typeof reportRequest>>;
type Flight = {
  hook: Hook;
  input: Input;
  expires: number;
  generation: string;
  live: () => Promise<boolean>;
  grants: Permissions;
  file?: { intent: Intent; grant: ArtifactGrant; approveUntil: number };
  summary?: string;
  sent?: boolean;
  closed?: boolean;
  used?: boolean;
};
export type FileSelection = {
  event: string;
  name: string;
  version: number;
  sender: string;
  path: string;
};

// Actual grants never travel to the MCP subprocess. The event id alone
// cannot authorize an operation. The secondary check runs on every use.
export class Delegation {
  readonly proposals: Proposals;
  private readonly tasks = new Map<string, Flight>();
  private readonly artifacts: Artifacts;
  constructor(
    private readonly manager: Manager,
    private readonly now: () => number,
    private readonly running: () => boolean,
    private readonly record: (status: string, h: Hook) => void,
  ) {
    this.proposals = new Proposals(manager, now);
    this.artifacts = manager.hooks.artifacts({
      current: (grant) => {
        const t = this.tasks.get(grant.eventId);
        return !!t && !t.closed && t.file?.grant.taskId === grant.taskId && this.valid(t);
      },
      check: async ({ eventId }) => (await this.tasks.get(eventId)?.live()) === true,
      now,
      call: manager.call,
      renderPdf,
    });
  }
  authority(h: Hook, e: Input) {
    const { hooks, lease } = this.manager;
    if (e.kind === "group") return hooks.identity.token(lease, e, "report", [h]);
    for (const target of hooks.list()) {
      const token = hooks.identity.token(lease, e, "inspect", [target]);
      if (token) return token;
    }
  }
  private valid(t: Flight) {
    if (
      !this.running() ||
      this.now() < t.expires - 45000 ||
      this.now() >= t.expires ||
      this.tasks.get(t.input.eventId) !== t ||
      !this.manager.hooks.matches(t.hook)
    )
      return false;
    return t.generation === this.authority(t.hook, t.input);
  }
  private eligible(t: Flight, a: DelegatedAction) {
    if (t.closed || !this.valid(t) || t.sent || t.summary || a.event !== t.input.eventId)
      return false;
    if (a.op === "bindings") return true;
    if (a.op === "propose") return !t.file;
    if (a.op === "report") return !!t.file && t.file.intent.type !== "owner";
    return (
      t.file?.intent.send === true &&
      this.artifacts.list(t.file.grant).some((x) => x.artifactId === a.artifactId)
    );
  }
  private async approve(t: Flight, value: DelegatedAction) {
    try {
      const a = delegatedAction(value);
      if (!this.eligible(t, a) || !(await t.live()) || !this.eligible(t, a)) return false;
      if (!t.grants.approve(a, this.now())) return false;
      t.used = true;
      this.record("delegated_approved", t.hook);
      return true;
    } catch {
      return false;
    }
  }
  open(h: Hook, e: Input, live: () => Promise<boolean>, queued?: string) {
    if (
      !this.running() ||
      this.tasks.has(e.eventId) ||
      e.control ||
      e.platform !== "qq" ||
      h.back !== "origin" ||
      plan(h).emit !== "final" ||
      !e.replyAvailable
    )
      return;
    const intent = e.kind === "group" ? reportRequest(e.text) : undefined;
    if (e.kind === "group" && !intent) return;
    const generation = this.authority(h, e);
    if (
      !generation ||
      (queued !== undefined && generation !== queued) ||
      this.manager.direct(e).id !== h.id
    )
      return;
    const expires = this.now() + 45000;
    const t: Flight = { hook: h, input: e, live, expires, generation, grants: new Permissions() };
    if (intent)
      t.file = {
        intent,
        approveUntil: expires - 20000,
        grant: {
          taskId: digest(["im-task", h.id, h.version, e.eventId]),
          eventId: e.eventId,
          hookId: h.id,
          version: h.version,
          session: h.session,
          sender: e.sender,
          grantId: digest([generation]),
          scope: h.scope,
          key: h.key,
          kind: h.kind,
          expiresAt: expires,
        },
      };
    this.tasks.set(e.eventId, t);
    return {
      approve: (a: DelegatedAction) => this.approve(t, a),
      close: () => {
        t.closed = true;
      },
      permitted: () => !t.used || this.valid(t),
      summary: () =>
        t.sent
          ? undefined
          : (t.summary ??
            (t.file?.intent.send ? "本次没有完成文件审批或提交，未提交发送。" : undefined)),
      sent: () => !!t.sent,
      dispose: () => {
        if (this.tasks.get(e.eventId) === t) this.tasks.delete(e.eventId);
        if (t.file) this.artifacts.release(t.file.grant.taskId);
      },
    };
  }
  private async files(t: Flight) {
    if (!t.file) return [];
    const { grant, intent } = t.file;
    // Only an explicit request for an owner file waits for local approval.
    if (intent.type === "owner") {
      while (this.waitingForFile(t)) await delay(150);
    }
    check(!t.closed && this.valid(t) && (await t.live()) && this.valid(t), "denied");
    return this.artifacts.list(grant);
  }
  async consume(value: unknown) {
    const a = delegatedAction(value);
    const t = this.tasks.get(a.event);
    check(t, "denied");
    t.grants.take(a, this.now());
    check(this.eligible(t, a) && (await t.live()) && this.eligible(t, a), "denied");
    const { hook, input } = t;
    switch (a.op) {
      case "bindings": {
        const artifacts = await this.files(t);
        check(this.valid(t) && !t.closed, "denied");
        return { bindings: this.proposals.list(input), artifacts };
      }
      case "propose": {
        const { summary } = this.proposals.propose(input, hook, a.mode, a.names);
        check(summary.length <= 1500, "preview_too_long");
        t.summary = summary;
        this.record("change_proposed", hook);
        // The host owns the preview. The tool history must not contain the private code.
        return { pending: true };
      }
      case "report": {
        const file = t.file!;
        check(file.intent.type !== "owner", "denied");
        const { artifactId } = await this.artifacts.report(file.grant, a.text, file.intent.type);
        check(this.valid(t) && !t.closed, "denied");
        this.record("report_created", hook);
        return { artifactId, approved: true };
      }
      case "send": {
        // The caller can time out before upload settles. Never echo a model's claim of success.
        t.summary = uncertain;
        try {
          const result = await this.artifacts.send(t.file!.grant, a.artifactId);
          this.record("artifact_" + result.status, hook);
          if (result.status === "confirmed") {
            t.sent = true;
            return { sent: true };
          }
          t.summary = result.mayHaveUploaded ? uncertain : "当前群未获准接收这份文件，未提交发送。";
        } catch {
          const result = this.artifacts.status(a.event);
          t.summary = result?.mayHaveUploaded
            ? uncertain
            : "无法确认当前任务的文件或发送权限，未提交发送。";
          this.record(result?.mayHaveUploaded ? "artifact_unconfirmed" : "artifact_refused", hook);
        }
        throw Error("denied");
      }
    }
  }
  private waitingForFile(t: Flight) {
    return (
      t.file?.intent.type === "owner" &&
      !t.closed &&
      this.now() < t.file.approveUntil &&
      this.valid(t) &&
      !this.artifacts.list(t.file.grant).length
    );
  }
  pending() {
    return [...this.tasks.values()]
      .filter((t) => this.waitingForFile(t))
      .map((t) => ({
        event: t.input.eventId,
        name: t.hook.name,
        version: t.hook.version,
        sender: t.input.sender,
        remainingMs: Math.max(0, t.file!.approveUntil - this.now()),
      }));
  }
  async approveFile(p: FileSelection) {
    const t = this.tasks.get(identifier(p.event));
    check(
      t?.file?.intent.type === "owner" &&
        t.input.sender === p.sender &&
        t.hook.name === p.name &&
        t.hook.version === p.version &&
        this.waitingForFile(t) &&
        (await t.live()) &&
        this.waitingForFile(t),
      "denied",
    );
    await this.artifacts.approveFile(t.file.grant, p.path, () => this.waitingForFile(t));
    return { approved: true };
  }
}
