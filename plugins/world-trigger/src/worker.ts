import type { DelegatedAction } from "./delegated-action.js";
import { Delegation, unapprovedReport } from "./delegation.js";
import { Activity } from "./activity.js";
import { setTimeout as delay } from "node:timers/promises";
import { CurrentGrants, actionOf, type CurrentAction } from "./current-action.js";
import { check } from "./delivery.js";
import { commands } from "./command-map.js";
import { Output, type Watch } from "./output.js";
import { OutputWatches } from "./output-watches.js";
import { plan } from "./output-policy.js";
import { taskInput, type Runner } from "./dispatch.js";
import type { Hook, Mode } from "./hooks.js";
import { qqHealth } from "./qq-health.js";
import type { Pending } from "./accounts.js";
type Source = Hook | Pending;
import { Manager, incoming, admitted, type Input, type Feed } from "./manager.js";

type Audit = (status: string, hook?: string) => void;
type QueuedAuthority = { rotation?: string; delegated?: string };
type Active = {
  input: Input;
  feed: Feed;
  hook: Hook;
  result?: Hook;
  grants: CurrentGrants;
  generation: string;
  sent?: boolean;
};
type Observation = { eventId: string; sender: string; text: string; at: number };
const receipt = (f: Feed) => ({ consumer: f.consumer, subscription: f.subscription });

export class Worker {
  readonly delegation?: Delegation;
  readonly activity = new Activity();
  private readonly active = new Map<string, Active>();
  private readonly busy = new Map<string, { deliveryId: string; work: Promise<void> }>();
  private readonly sessions = new Map<string, Promise<void>>();
  private readonly observed = new Map<string, Observation[]>();
  private readonly rotating = new Map<string, Promise<Hook>>();
  private readonly feeds = new Map<string, { feed: Feed; origin: boolean; until: number }>();
  private stopped = false;
  private readonly output: Output;
  readonly watches?: OutputWatches;
  constructor(
    readonly manager: Manager,
    private readonly run: Runner,
    private readonly audit: Audit = () => {},
    private readonly now: () => number = Date.now,
    private readonly resolveCommand = commands(),
    watch?: Watch,
    delegated = false,
  ) {
    if (delegated)
      this.delegation = new Delegation(manager, this.now, () => !this.stopped, this.record);
    this.output = new Output(manager, this.record);
    if (watch) this.watches = new OutputWatches(manager, watch, this.output, this.record);
  }
  private readonly record = (status: string, h: Hook) => {
    this.activity.record(status, h, this.now());
    this.audit(status, h.name);
  };
  private report(status: string, source: Source) {
    if ("session" in source) this.record(status, source);
    else this.audit(status, source.name);
  }
  private get hooks() {
    return this.manager.hooks;
  }

  private readonly subscribed = (key: string, on: Mode, origin: boolean) => {
    const f = this.feeds.get(key + ":" + on);
    return !!f && f.until > this.now() && (!origin || f.origin) && !this.stopped;
  };
  recovery() {
    return this.hooks.recovery({ exclusive: !this.stopped, subscribed: this.subscribed });
  }
  async health() {
    const qq = await qqHealth(this.manager, this.subscribed);
    return { ...this.recovery(), qq };
  }
  private remember(h: Hook, e: Input) {
    const slot = h.id + ":" + h.version;
    const list = this.observed.get(slot) ?? [];
    if (!list.some((x) => x.eventId === e.eventId))
      list.push({ eventId: e.eventId, sender: e.sender, text: e.text, at: this.now() });
    this.observed.set(slot, list.slice(-32));
    this.record("observed", h);
  }
  private sweep() {
    const slots = new Set(
      this.hooks
        .list()
        .filter((h) => h.observe)
        .map((h) => h.id + ":" + h.version),
    );
    for (const [key, list] of this.observed) {
      const valid = list.filter((x) => x.at > this.now() - 300000);
      if (!slots.has(key) || !valid.length) this.observed.delete(key);
      else this.observed.set(key, valid);
    }
  }
  observations(name: string, session: string) {
    this.sweep();
    const h = this.hooks.get(name);
    check(h?.observe && h.session === session, "no_observation_access");
    return structuredClone(this.observed.get(h.id + ":" + h.version) ?? []);
  }
  private async pending(f: Feed) {
    const data = await this.manager.call("inbox.pending", receipt(f));
    check(Array.isArray(data) && data.length <= 16, "invalid_pending");
    return data.map((item) => incoming(item, f));
  }
  private async refresh(f: Feed, e: Input) {
    if (this.stopped) return;
    const pending = await this.pending(f);
    if (this.stopped) return;
    return pending.find(
      (x) =>
        x.deliveryId === e.deliveryId &&
        x.cursor.epoch === e.cursor.epoch &&
        x.cursor.seq === e.cursor.seq &&
        x.sender === e.sender &&
        x.platform === e.platform &&
        x.control?.op === e.control?.op &&
        x.control?.proof === e.control?.proof &&
        x.self === e.self &&
        JSON.stringify(x.media) === JSON.stringify(e.media) &&
        x.original === e.original &&
        x.canRotate === e.canRotate &&
        x.mentioned === e.mentioned &&
        x.text === e.text,
    );
  }
  private async live(f: Feed, e: Input) {
    return !!(await this.refresh(f, e));
  }
  private rotate({ input, feed, hook, generation }: Active) {
    const prior = this.rotating.get(input.eventId);
    if (prior) return prior;
    const work = this.manager
      .rotateCurrent(input, hook, () => this.live(feed, input), generation)
      .finally(() => this.rotating.delete(input.eventId));
    this.rotating.set(input.eventId, work);
    return work;
  }
  // A configured tool process alone cannot rotate. Only the host can approve
  // one native call from this exact Task. The public event id is not a grant.
  private async approve(
    a: Active,
    eventId: string,
    action: CurrentAction | { op: "rotate" } = { op: "rotate" },
  ) {
    if (eventId !== a.input.eventId || this.active.get(eventId) !== a) return false;
    try {
      if (action.op !== "rotate") actionOf(action);
      if (action.op === "reply" && (!(await this.canReply(a)) || action.event !== eventId))
        return false;
      const current = await this.context(a.hook.session);
      if (
        current.eventId !== eventId ||
        this.active.get(eventId) !== a ||
        !a.grants.approve(action, this.now())
      )
        return false;
      this.record("agent_approved", a.hook);
      return true;
    } catch {
      return false;
    }
  }
  private async canReply(a: Active) {
    return (
      a.hook.back === "origin" &&
      plan(a.hook).emit !== "each" &&
      (await this.refresh(a.feed, a.input))?.replyAvailable === true
    );
  }
  async agentAction(value: unknown) {
    const op = (value as { op?: string })?.op;
    if (op && ["bindings", "propose", "send", "report"].includes(op)) {
      check(this.delegation, "denied");
      return this.delegation.consume(value);
    }
    const action = actionOf(value);
    const a = this.active.get(action.event);
    check(a && !this.stopped, "denied");
    a.grants.take(action, this.now());
    const current = () =>
      this.active.get(action.event) === a && !this.stopped && this.hooks.matches(a.hook);
    const valid = async () =>
      current() && (await this.context(a.hook.session)).eventId === action.event;
    const reply = await this.canReply(a);
    check(await valid(), "denied");
    if (action.op === "inspect") {
      this.record("agent_inspected", a.hook);
      return {
        kind: a.input.kind,
        match: a.hook.on,
        automatic: plan(a.hook).emit,
        reply,
        rotate: true,
      };
    }
    check(reply, "denied");
    const count = await this.output.route(
      a.hook,
      { taskId: action.event, index: 1, text: action.text, final: true },
      current,
      {
        event: a.input,
        feed: a.feed,
        check: async () => (await this.canReply(a)) && (await valid()),
      },
      true,
    );
    check(count === 1, "denied");
    a.sent = true;
    this.record("agent_replied", a.hook);
    return { replied: true };
  }
  async agentRotate(eventId: string) {
    const a = this.active.get(eventId);
    check(a && !this.stopped, "denied");
    a.grants.take({ op: "rotate" }, this.now());
    const next = await this.current(eventId, a.hook.session);
    this.record("agent_rotated", next);
    return { rotated: true };
  }
  // Only a currently running Task can delegate --current. No historical
  // event lookup and no guesses based on the most recent active Session.
  async context(session: string) {
    const matches = [...this.active.values()].filter((a) => a.hook.session === session);
    const a = matches[0];
    check(matches.length === 1 && a && (await this.live(a.feed, a.input)), "no_current_input");
    const { hook, input } = a;
    check(
      this.active.get(input.eventId) === a &&
        this.hooks.matches(hook) &&
        this.manager.candidate(input).id === hook.id &&
        a.generation === this.manager.rotationGrant(input, hook),
      "no_current_input",
    );
    return {
      projectId: this.manager.target.projectId,
      sessionId: hook.session,
      hookId: hook.id,
      hookVersion: hook.version,
      scope: hook.scope,
      scopeId: hook.key,
      eventId: input.eventId,
    };
  }
  async current(eventId: string | undefined, session: string) {
    if (eventId === undefined) {
      const matches = [...this.active.values()].filter((a) => a.hook.session === session);
      check(matches.length === 1 && matches[0], "no_current_input");
      eventId = matches[0].input.eventId;
    }
    const a = this.active.get(eventId);
    check(a && a.hook.session === session, "no_current_input");
    if (a.result) {
      check(
        (await this.live(a.feed, a.input)) && this.active.get(eventId) === a,
        "no_current_input",
      );
      return a.result;
    }
    const result = await this.rotate(a);
    a.result = result;
    return result;
  }
  private async control(feed: Feed, e: Input) {
    try {
      // Resolve the unique original target separately from its grant. An
      // ambiguous, quoted or replayed command must not flag a different Hook.
      const h = this.manager.direct(e);
      if (h.on !== feed.match) return;
      const generation = this.manager.rotationGrant(e, h);
      if (!generation) {
        if (this.hooks.refuseRotation(e.eventId))
          this.activity.record("rotation_refused", h, this.now());
        this.audit("control_refused");
        return;
      }
      const next = await this.rotate({
        input: e,
        feed,
        hook: h,
        generation,
        grants: new CurrentGrants(),
      });
      this.record("rotated", next);
    } catch {
      this.hooks.refuseRotation(e.eventId);
      this.audit("control_refused");
    }
  }
  private async ack(f: Feed, e: Input) {
    await this.manager.call("inbox.ack", { ...receipt(f), deliveryId: e.deliveryId });
  }
  private async execute(h: Hook, f: Feed, e: Input, queued: QueuedAuthority) {
    if (h.managedBy) await this.manager.binding(h);
    if (!this.hooks.matches(h) || !(await this.live(f, e))) return;
    if (!this.hooks.claim(h, e.eventId)) {
      this.record("duplicate_or_stale", h);
      return;
    }
    let delegation: ReturnType<Delegation["open"]>;
    let failure = "input_failed";
    let tail = Promise.resolve();
    let accepting = true,
      failed = false,
      sent = 0,
      idx = 0;
    const policy = plan(h);
    const publish = async (text: string, final: boolean) => {
      if (
        failed ||
        this.stopped ||
        !this.hooks.matches(h) ||
        (delegation && !delegation.permitted())
      )
        return;
      const message = { text, final, taskId: e.eventId, index: ++idx };
      sent += await this.output.route(h, message, () => !this.stopped, {
        event: e,
        feed: f,
        check: async () =>
          (await this.refresh(f, e))?.replyAvailable === true &&
          (!delegation || delegation.permitted()),
      });
    };
    const each = (text: string) => {
      if (!accepting || policy.emit !== "each") return;
      tail = tail
        .then(() => publish(text, false))
        .catch(() => {
          failed = true;
        });
    };
    try {
      check(e.text.trim() || e.media.length, "empty_input");
      const prompt = await taskInput(e, e.text, this.manager.call, f.media, h.scope);
      if (!this.hooks.matches(h) || this.stopped) throw Error("stale_hook");
      if (queued.delegated)
        delegation = this.delegation?.open(h, e, () => this.live(f, e), queued.delegated);
      const refusal = this.delegation && !delegation ? unapprovedReport(e) : undefined;
      try {
        if (
          queued.rotation &&
          !refusal &&
          (!delegation || e.kind === "private") &&
          this.manager.candidate(e).id === h.id
        ) {
          const generation = this.manager.rotationGrant(e, h);
          if (generation === queued.rotation)
            this.active.set(e.eventId, {
              hook: h,
              feed: f,
              input: e,
              generation,
              grants: new CurrentGrants(),
            });
        }
      } catch {
        /* A normal Task needs no control grant. */
      }
      failure = "task_failed";
      const a = this.active.get(e.eventId);
      // A DM controller may also be a steward. The first native approval
      // owns this Task, so two concurrent calls cannot combine roles.
      type Role = "current" | "delegated";
      let role: Role | undefined,
        approving = false;
      const use = async (kind: Role, grant: () => Promise<boolean>) => {
        if (approving || (role && role !== kind)) return false;
        approving = true;
        try {
          if (!(await grant())) return false;
          role = kind;
          return true;
        } finally {
          approving = false;
        }
      };
      this.activity.record("task_attempted", h, this.now());
      const result = await this.run({
        ...this.manager.target,
        sessionId: h.session,
        ...prompt,
        ...(policy.emit === "each" ? { onPublicText: each } : {}),
        ...(delegation
          ? {
              approveDelegatedAction: (action: DelegatedAction) =>
                use("delegated", () => delegation!.approve(action)),
            }
          : {}),
        ...(a?.hook.id === h.id
          ? {
              approveCurrentRotation: (id: string) => use("current", () => this.approve(a, id)),
              approveCurrentAction: (action: CurrentAction) =>
                use("current", () => this.approve(a, action.event, action)),
            }
          : {}),
      });
      // Close the delegation window before resolving a late reply. A command
      // already submitted by this Task must settle before the version check.
      accepting = false;
      delegation?.close();
      if (this.active.get(e.eventId)?.hook.id === h.id) this.active.delete(e.eventId);
      await this.rotating.get(e.eventId);
      await tail;
      check(result.sessionId === h.session, "session_mismatch");
      this.activity.record("task_completed", h, this.now());
      failure = "reply_unconfirmed";
      check(!failed, "unconfirmed");
      failure = "reply_check_failed";
      const fresh = await this.refresh(f, e);
      if (
        !a?.grants.replying &&
        !delegation?.sent() &&
        policy.emit === "final" &&
        fresh?.replyAvailable &&
        this.hooks.matches(h)
      ) {
        failure = "reply_unconfirmed";
        await publish(delegation?.summary() ?? refusal ?? result.text, true);
      }
      this.hooks.finish(h, e.eventId, !!fresh, false, !fresh || this.stopped);
      if (sent || a?.sent || delegation?.sent()) return;
      if (a?.grants.replying) this.record("agent_reply_unconfirmed", h);
      else if (!fresh) this.record("input_expired", h);
      else if (!this.hooks.matches(h)) this.record("stale_hook", h);
      else if (h.back === "origin" && !fresh.replyAvailable) this.record("reply_not_available", h);
      else this.record("completed_without_reply", h);
    } catch (err) {
      accepting = false;
      failed = true;
      await tail;
      this.hooks.finish(h, e.eventId, false, false, this.stopped);
      if (
        failure === "task_failed" &&
        err instanceof Error &&
        ["task_timeout", "session_busy", "incomplete_task", "unsafe_session"].includes(err.message)
      )
        failure = err.message;
      this.record(failure, h);
    } finally {
      delegation?.dispose();
      if (this.active.get(e.eventId)?.hook.id === h.id) this.active.delete(e.eventId);
    }
  }
  private task(h: Hook, f: Feed, e: Input) {
    // Another group may occupy this Session while the owner replaces a
    // grant. Capture absence too: a queued request cannot acquire a role.
    const queued = {
      rotation: this.manager.rotationGrant(e, h),
      delegated: this.delegation?.authority(h, e),
    };
    const previous = this.sessions.get(h.session) ?? Promise.resolve();
    const next = previous
      .then(() => this.execute(h, f, e, queued))
      .catch(() => this.record("input_unavailable", h));
    this.sessions.set(h.session, next);
    return next.finally(() => {
      if (this.sessions.get(h.session) === next) this.sessions.delete(h.session);
    });
  }
  private async subscription(id: string, group: Source[]) {
    const first = group[0]!;
    const origin = group.some((h) => h.back === "origin");
    const cached = this.feeds.get(id);
    if (cached && cached.origin === origin && cached.until > this.now()) return cached.feed;
    // A separately approved observer can share this subscription without
    // inheriting, or depending on, the account's allocation authority.
    const row = await this.manager.binding({ key: first.key, scope: first.scope });
    if (!group.some((h) => "session" in h && !h.managedBy))
      check(row.autoSession === true, "account_scope_disabled");
    check(first.on !== "none", "output_only");
    const f = this.manager.feed(row, first.on, origin ? "origin" : "none");
    await this.manager.subscribe(f);
    this.feeds.set(id, { feed: f, origin, until: this.now() + 10000 });
    return f;
  }
  private async poll(id: string, group: Source[]) {
    const first = group[0]!;
    const f = await this.subscription(id, group);
    const pending = await this.pending(f);
    const head = pending[0];
    if (!head || this.stopped) return;
    const busy = this.busy.get(f.subscription);
    if (busy && busy.deliveryId !== head.deliveryId) return;
    // A direct /new may overtake the one already-running Task, never another
    // queued turn. An observer's copy cannot invoke the Task Hook a second time.
    const e = busy ? pending[1] : head;
    if (!e) return;
    const rotate = !e.control && this.resolveCommand(e.text) === "hook.rotate.current";
    if (busy && !e.control && !rotate) return;
    const sources = group.filter((h) => admitted(h, e));
    this.hooks.received(e.eventId, sources);
    const acknowledge = async () => {
      await this.ack(f, e);
      this.hooks.acknowledged(e.eventId, sources);
    };
    if (e.control) {
      // Never allow a challenge, including malformed or stale proof, to
      // provision a Session, enter a prompt, or appear in observations.
      if (f.controls && e.control.op === "pair" && (await this.live(f, e))) {
        const ok = this.hooks.identity.accept(this.manager.lease, e);
        this.audit(ok ? "pair_verified" : "pair_refused");
      } else if (f.controls && e.control.op === "confirm" && this.delegation) {
        try {
          const changed = await this.delegation.proposals.confirm(e, () => this.live(f, e));
          for (const h of changed) this.record("change_committed", h);
        } catch {
          this.audit("control_refused");
        }
      } else this.audit("control_refused");
      await acknowledge();
      return;
    }
    if (rotate) {
      await this.control(f, e);
      await acknowledge();
      return;
    }
    const work = async () => {
      if (!e.self) {
        // Provision in the same delivery, before resolving the Task list.
        // This preserves the first input, with no synthetic or replayed turn.
        const slot = group.find((h): h is Pending => !("session" in h));
        if (
          slot &&
          admitted(slot, e) &&
          e.mentioned &&
          e.original &&
          e.text.trim() &&
          !e.media.length
        ) {
          try {
            const created = await this.manager.provision(slot, () => this.live(f, e));
            this.record("session_created", created);
          } catch {
            this.report("allocation_unconfirmed", slot);
          }
        }
        const activeHooks = this.hooks
          .list()
          .filter((h) => h.key === f.key && h.on === f.match && admitted(h, e));
        if (activeHooks.length) {
          this.hooks.history.record({
            scopeKey: f.key,
            eventId: e.eventId,
            platform: e.platform ?? "unknown",
            kind: e.kind === "private" ? "private" : "group",
            sender: e.sender,
            text: e.text,
            media: e.media,
            mentioned: e.mentioned,
            receivedAt: this.now(),
            control: e.control,
          });
        }
        const tasks: Promise<void>[] = [];
        for (const h of activeHooks) {
          if (h.observe) this.remember(h, e);
          else tasks.push(this.task(h, f, e));
        }
        await Promise.all(tasks);
      }
      await acknowledge();
    };
    this.busy.set(f.subscription, {
      deliveryId: e.deliveryId,
      work: work()
        .catch(() => this.report("delivery_unconfirmed", first))
        .finally(() => this.busy.delete(f.subscription)),
    });
  }
  async tick() {
    this.sweep();
    this.watches?.sync();
    const groups = new Map<string, Source[]>();
    const active = this.hooks.list();
    this.activity.prune(active);
    for (const h of [...active, ...this.hooks.accounts.pending()]) {
      if (h.on === "none") continue;
      const id = h.key + ":" + h.on;
      const group = groups.get(id) ?? [];
      group.push(h);
      groups.set(id, group);
    }
    for (const key of this.feeds.keys()) if (!groups.has(key)) this.feeds.delete(key);
    await this.manager.releaseUnused(new Set(this.busy.keys()));
    for (const [id, group] of groups) {
      try {
        await this.poll(id, group);
      } catch {
        this.feeds.delete(id);
        for (const h of group) this.report("scope_unavailable", h);
      }
    }
  }
  async drain() {
    await Promise.all([...this.busy.values()].map((x) => x.work));
  }
  async serve(signal: AbortSignal) {
    const stop = () => {
      this.stopped = true;
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      while (!signal.aborted) {
        await this.tick();
        await delay(500, undefined, { signal }).catch(() => {});
      }
    } finally {
      stop();
      signal.removeEventListener("abort", stop);
      await this.watches?.close();
      await this.drain();
      this.observed.clear();
    }
  }
}
