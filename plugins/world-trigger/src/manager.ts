import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { check, delivery, digest, identifier, scopeIdentity } from "./delivery.js";
import { Hooks, pathOf, cursor, type Cursor, type Hook, type Mode } from "./hooks.js";
import { world, type Call } from "./dispatch.js";
import { accountCatalog } from "./account-plan.js";
import type { AccountEdit, Pending } from "./accounts.js";
import { limits, originAllowed, type OutputResource, type Presentation } from "./output-policy.js";

export type Target = { port: number; projectId: string; agentId: string; workspace: string };
export type ManageSession = NonNullable<CliCommandContext["imSession"]>;
export type SetHook = Presentation & {
  name: string;
  scope: string;
  session: string;
  on?: Mode | "none";
  back?: "none" | "origin" | "scope";
  observe?: boolean;
  version?: number;
  shareContext?: boolean;
};
export type Receipt = { subscription: string; consumer: string };
export type Feed = Receipt & { key: string; on: string; match: Mode; media: boolean };
type Resource = OutputResource & {
  autoSession?: boolean;
  on: string;
  channel: { kind: "private" | "group" };
  key: string;
  events: Mode[];
  reply?: Receipt;
  media?: Receipt;
  dryRunOnly?: boolean;
};
export type Input = ReturnType<typeof delivery> & {
  cursor: Cursor;
  replyAvailable: boolean;
  text: string;
  original: boolean;
  canRotate: boolean;
};

export function admitted(h: Pick<Hook, "after">, e: Input) {
  return !h.after || h.after.epoch !== e.cursor.epoch || h.after.seq < e.cursor.seq;
}

export function incoming(raw: unknown, feed: Feed): Input {
  const e = delivery(raw);
  const { event } = raw as { event: { text: string; original?: boolean; canRotate?: boolean } };
  check(
    e.key === feed.key && e.subscription === feed.subscription && e.consumer === feed.consumer,
    "wrong_source",
  );
  check(feed.match !== "mention" || e.mentioned, "missing_mention");
  return {
    ...e,
    cursor: cursor((raw as { cursor: unknown }).cursor),
    replyAvailable: (raw as { replyAvailable?: boolean }).replyAvailable === true,
    text: event.text,
    original: event.original === true,
    canRotate: event.canRotate === true,
  };
}
export function positive(version: unknown): number {
  check(
    typeof version === "number" && Number.isSafeInteger(version) && version > 0,
    "invalid_version",
  );
  return version;
}

export class Manager {
  private enrolling = 0;
  private readonly leases = new Map<string, Feed>();
  private get lease() {
    const { projectId, agentId, workspace } = this.target;
    return digest(["penguin-im", projectId, agentId, workspace]);
  }
  constructor(
    readonly hooks: Hooks,
    readonly target: Target,
    readonly session: ManageSession,
    readonly call: Call = world,
    private readonly create?: CliCommandContext["createIMSession"],
  ) {
    this.hooks.accounts.checkOwner(this.lease);
  }
  async preview(account: string) {
    return this.hooks.accounts.preview(
      await accountCatalog(this.call, account),
      this.target.agentId,
    );
  }
  private async approved(input: { key: string; scope: string }, back: string) {
    const row = await this.binding(input);
    check(row.autoSession === true && row.channel.kind === "group", "account_scope_disabled");
    limits(row, { on: "mention", observe: false, back: back === "origin" ? "origin" : "none" });
    return this.feed(row, "mention", back);
  }
  async enroll(o: AccountEdit) {
    this.enrolling++;
    try {
      return await this.installAccount(o);
    } finally {
      this.enrolling--;
    }
  }
  private async installAccount(o: AccountEdit) {
    check(this.create, "allocation_host_required");
    check(identifier(o.agent) === this.target.agentId, "wrong_account_host");
    if (o.version !== undefined) positive(o.version);
    const catalog = await accountCatalog(this.call, o.account);
    const plan = this.hooks.accounts.preview(catalog, o.agent);
    check(plan.selection === o.selection, "selection_changed");
    check(!plan.rule || plan.rule.name === o.name, "account_in_use");
    check(plan.rule?.version === o.version, "stale_hook");
    const cursors = new Map<string, Cursor>();
    for (const row of plan.scopes) {
      if (row.state === "fixed" || row.state === "paused") continue;
      const feed = await this.approved(row, o.back ?? "none");
      check(feed.on === row.scope, "selection_changed");
      cursors.set(row.key, await this.subscribe(feed));
    }
    // Catch concurrent platform configuration changes as well as DB edits.
    return this.hooks.accounts.set(
      o,
      await accountCatalog(this.call, o.account),
      this.lease,
      cursors,
    );
  }
  async toggle(name: string, version: number, key: string, enabled: boolean) {
    const rule = this.hooks.accounts.find(name);
    check(rule && rule.version === positive(version), "stale_hook");
    const entry = rule.entries.find((e) => e.key === key);
    check(entry, "outside_account");
    if (!enabled) return this.hooks.accounts.toggle(name, version, key);
    check(this.create, "allocation_host_required");
    const after = await this.subscribe(await this.approved(entry, rule.back));
    return this.hooks.accounts.toggle(name, version, key, after);
  }
  async provision(p: Pending, live: () => Promise<boolean>) {
    const create = this.create;
    check(create, "allocation_host_required");
    await this.approved(p, p.back);
    check(await live(), "expired_event");
    return this.hooks.accounts.allocate(p, async () => {
      const next = await create(this.target);
      await this.approved(p, p.back);
      check(await live(), "expired_event");
      return next.sessionId;
    });
  }
  async resource(scope: string) {
    const row = (await this.call("ls", { on: pathOf(scope) })) as Resource;
    check(row?.on === scope && Array.isArray(row.events) && !row.dryRunOnly, "unavailable_scope");
    check(scopeIdentity(row.channel).key === row.key, "invalid_scope");
    return row;
  }
  async binding(h: Pick<Hook, "scope" | "key" | "managedBy">) {
    const row = (await this.call("ls", { scopeId: h.key })) as Resource;
    check(
      row?.key === h.key &&
        scopeIdentity(row.channel).key === h.key &&
        Array.isArray(row.events) &&
        !row.dryRunOnly,
      "changed_scope",
    );
    if (h.managedBy) check(row.autoSession === true, "account_scope_disabled");
    if (pathOf(row.on) !== h.scope) this.hooks.rename(h.key, row.on);
    return row;
  }
  feed(row: Resource, match: Mode, back: string): Feed {
    check(row.events.includes(match), "outside_scope");
    const eligible = originAllowed(row, match);
    check(back !== "origin" || (eligible && row.reply), "reply_not_enabled");
    // Media-only adapters can still own the private / mention receipt.
    const mediaOwner =
      row.channel.kind === "private" || match === "mention" ? row.media : undefined;
    const owner = (eligible ? row.reply : undefined) ?? mediaOwner;
    const subscription = identifier(
      owner?.subscription ?? "im_" + digest([this.target.projectId, row.key, match]),
    );
    const consumer = identifier(owner?.consumer ?? "penguin");
    const media = row.media?.consumer === consumer && row.media?.subscription === subscription;
    return { key: row.key, on: row.on, subscription, consumer, match, media };
  }
  async subscribe(f: Feed) {
    const { subscription, consumer, on, match } = f;
    const result = (await this.call("subscriptions.create", {
      checkpoint: true,
      lease: this.lease,
      subscription,
      consumer,
      on,
      match,
    })) as Receipt & { key: string; match: string; cursor: unknown; lease?: string };
    check(
      result.key === f.key &&
        result.lease === this.lease &&
        result.match === match &&
        result.subscription === subscription &&
        result.consumer === consumer,
      "wrong_subscription",
    );
    this.leases.set(subscription, f);
    return cursor(result.cursor);
  }
  async releaseUnused(busy: ReadonlySet<string> = new Set()) {
    const inUse = () =>
      new Set(
        [...this.hooks.list(), ...this.hooks.accounts.pending()].map((h) => h.key + ":" + h.on),
      );
    let active = inUse();
    for (const [subscription, f] of this.leases) {
      if (this.enrolling) return;
      if (busy.has(subscription)) continue;
      if (active.has(f.key + ":" + f.match)) continue;
      this.leases.delete(subscription);
      // Even on disconnect, a non-renewed lease expires at the Receiver.
      await this.call("subscriptions.release", {
        subscription,
        consumer: f.consumer,
        key: f.key,
        lease: this.lease,
      }).catch(() => {});
      active = inUse();
    }
  }
  async set(o: SetHook, expectedKey?: string) {
    const row = await this.resource(o.scope);
    // The picker may have stayed open while an alias was reassigned.
    check(expectedKey === undefined || row.key === expectedKey, "scope_mismatch");
    return this.apply(o, row);
  }
  // Changing only the session must preserve the stored source and policy.
  // The alias could already belong to a different conversation. Resolve by
  // key, refresh the input checkpoint, then compare the version at commit.
  async rebind(name: string, session: string, version: number) {
    const before = this.hooks.get(identifier(name));
    check(before && before.version === positive(version), "stale_hook");
    check(before.session !== identifier(session), "unchanged_session");
    const row = await this.binding(before);
    return this.apply({ ...before, scope: row.on, session }, row);
  }
  private async apply(o: SetHook, row: Resource) {
    const { name, scope, session, on = "mention", back = "none", observe = false } = o;
    identifier(name);
    identifier(session);
    if (o.version !== undefined) positive(o.version);
    check(on === "mention" || on === "message" || on === "none", "invalid_match");
    check(
      (back === "none" || back === "origin" || back === "scope") &&
        typeof observe === "boolean" &&
        !(observe && back === "origin"),
      "invalid_mode",
    );
    const style = { emit: o.emit, split: o.split, markdown: o.markdown };
    limits(row, { on, back, observe, ...style });
    const sessionInfo = await this.session({
      ...this.target,
      sessionId: session,
      rotate: false,
      ...(on === "none" ? { outputOnly: true } : {}),
    });
    check(sessionInfo.sessionId === session, "wrong_session");
    const after = on === "none" ? undefined : await this.subscribe(this.feed(row, on, back));
    return this.hooks.set(
      {
        name,
        scope,
        session,
        on,
        back,
        observe,
        ...style,
        key: row.key,
        kind: row.channel.kind,
        after,
      },
      o.version,
      o.shareContext,
    );
  }
  async rotate(name: string, version: number) {
    const output = this.hooks.get(identifier(name))?.on === "none";
    return this.hooks.rotate(
      name,
      positive(version),
      output
        ? async (sessionId) =>
            (await this.session({ ...this.target, sessionId, rotate: true, outputOnly: true }))
              .sessionId
        : this.allocate,
    );
  }
  private allocate = async (sessionId: string) =>
    (await this.session({ ...this.target, sessionId, rotate: true })).sessionId;
  // Input comes only from an authenticated pending delivery. Never select
  // by most recent Session, text, alias or a caller-supplied Hook name.
  candidate(input: Input): Hook {
    check(
      input.original &&
        input.canRotate &&
        !input.self &&
        !input.media.length &&
        (input.kind === "private" || input.mentioned),
      "control_denied",
    );
    const targets = this.hooks
      .list()
      .filter(
        (h) =>
          h.key === input.key &&
          h.on !== "none" &&
          !h.observe &&
          admitted(h, input) &&
          (h.on === "message" || input.mentioned),
      );
    check(targets.length === 1, "ambiguous_current");
    return targets[0]!;
  }
  async rotateCurrent(input: Input, selected: Hook, admitted: () => Promise<boolean>) {
    if (selected.managedBy) await this.binding(selected);
    const live = () => {
      const h = this.candidate(input);
      return h.id === selected.id && h.version === selected.version;
    };
    check(live() && (await admitted()), "stale_hook");
    return this.hooks.rotate(
      selected.name,
      selected.version,
      async (session) => {
        const id = await this.allocate(session);
        if (selected.managedBy) await this.binding(selected);
        check(await admitted(), "expired_event");
        return id;
      },
      input.eventId,
      live,
    );
  }
}
