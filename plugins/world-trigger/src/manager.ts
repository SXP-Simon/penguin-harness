import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { check, delivery, digest, identifier, scopeIdentity } from "./delivery.js";
import { Hooks, pathOf, cursor, type Cursor, type Hook, type Mode } from "./hooks.js";
import { world, type Call } from "./dispatch.js";
import { accountCatalog } from "./account-plan.js";
import type { PairRequest } from "./identity.js";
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
export type Feed = Receipt & {
  controls?: true;
  key: string;
  on: string;
  match: Mode;
  media: boolean;
};
type Resource = OutputResource & {
  exclusive?: boolean;
  autoSession?: boolean;
  on: string;
  channel: { platform: string; bot: string; kind: "private" | "group" };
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
  platform?: string;
  control?: { op: "pair" | "confirm"; proof: string };
  original: boolean;
  canRotate: boolean;
};

export function admitted(h: Pick<Hook, "after">, e: Input) {
  return !h.after || h.after.epoch !== e.cursor.epoch || h.after.seq < e.cursor.seq;
}

export function incoming(raw: unknown, feed: Feed): Input {
  const e = delivery(raw);
  const { event, control } = raw as {
    event: { channel: { platform: string }; text: string; original?: boolean; canRotate?: boolean };
    control?: Input["control"];
  };
  if (control !== undefined)
    check(
      control &&
        (control.op === "pair" || control.op === "confirm") &&
        typeof control.proof === "string" &&
        /^[a-f0-9]{64}$/.test(control.proof) &&
        Object.keys(control).length === 2 &&
        event.text === "" &&
        event.channel.platform === "qq",
      "invalid_control",
    );
  check(
    e.key === feed.key && e.subscription === feed.subscription && e.consumer === feed.consumer,
    "wrong_source",
  );
  check(feed.match !== "mention" || e.mentioned, "missing_mention");
  return {
    ...e,
    platform: event.channel.platform,
    ...(control ? { control } : {}),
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
  get lease() {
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
  private async pairScopes(names: string[]) {
    const rows = await Promise.all(
      [...new Set(names)].map(async (name) => {
        const h = this.hooks.get(identifier(name));
        check(h, "missing_hook");
        const row = await this.binding(h);
        check(
          row.channel.platform === "qq" &&
            row.exclusive === true &&
            h.on !== "none" &&
            row.events.includes(h.on),
          "not_qq_input",
        );
        return { row, h };
      }),
    );
    check(new Set(rows.map(({ row }) => row.channel.bot)).size === 1, "different_account");
    return rows[0]!;
  }
  async beginPair(p: PairRequest) {
    check(
      !p.targets ||
        (Array.isArray(p.targets) &&
          p.targets.length <= 8 &&
          p.targets.every(
            (t) =>
              t &&
              typeof t === "object" &&
              Object.keys(t).length === 2 &&
              positive(t.version) &&
              identifier(t.name),
          )),
      "invalid_targets",
    );
    positive(p.version);
    await this.pairScopes([p.name, ...(p.targets ?? []).map((t) => t.name)]);
    return this.hooks.identity.begin(this.lease, p);
  }
  async confirmPair(id: string, sender: string) {
    const pending = this.hooks.identity.pending(this.lease).find((x) => x.id === identifier(id));
    check(pending?.sender && pending.sender === sender, "pair_unverified");
    const { row, h } = await this.pairScopes([pending.name, ...pending.targets]);
    check(h.on !== "none", "not_qq_input");
    // Include events still in the Receiver, even those outside the pending
    // page or received between the challenge and the owner's decision.
    const after = await this.subscribe(this.feed(row, h.on, h.back));
    return this.hooks.identity.confirm(this.lease, id, sender, after);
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
    const controls =
      row.channel.platform === "qq" &&
      row.exclusive === true &&
      (row.channel.kind === "private" || match === "mention");
    return {
      key: row.key,
      on: row.on,
      subscription,
      consumer,
      match,
      media,
      ...(controls ? { controls: true as const } : {}),
    };
  }
  async subscribe(f: Feed) {
    const { subscription, consumer, on, match } = f;
    const result = (await this.call("subscriptions.create", {
      checkpoint: true,
      ...(f.controls ? { controls: true } : {}),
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
  async switchGroup(
    targets: Hook[],
    mode: "share" | "split",
    eligible: () => Promise<boolean>,
    current: () => boolean,
    receipt: { event: string; generation: string },
  ) {
    const create = this.create;
    check(create && targets.length >= 2 && targets.length <= 8, "allocation_host_required");
    check(mode === "share" || mode === "split", "invalid_group_change");
    const verify = async () => check((await eligible()) && current(), "stale_proposal");
    const feed = async (h: Hook) => {
      check(h.kind === "group" && !h.observe && h.on !== "none", "not_group_input");
      const row = await this.binding(h);
      check(
        row.channel.platform === "qq" &&
          row.exclusive === true &&
          h.scope === row.on &&
          row.channel.kind === "group",
        "changed_scope",
      );
      return this.feed(row, h.on, h.back);
    };
    await verify();
    for (const h of targets) await feed(h);
    await verify();
    this.hooks.beginGroupChange(receipt.event, current);
    try {
      const sessions: string[] = [];
      for (let i = 0; i < targets.length; i++) {
        await verify();
        const next =
          mode === "share" && sessions.length
            ? sessions[0]!
            : identifier((await create(this.target)).sessionId);
        sessions.push(next);
        await verify();
      }
      const cursors: Cursor[] = [];
      for (const h of targets) {
        cursors.push(await this.subscribe(await feed(h)));
        await verify();
      }
      return this.hooks.switchGroup(targets, sessions, cursors, { ...receipt, mode }, current);
    } catch (error) {
      this.hooks.failGroupChange(receipt.event);
      throw error;
    }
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
  direct(input: Input): Hook {
    check(
      input.original &&
        !input.control &&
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
  rotationGrant(input: Input, h: Hook) {
    return input.canRotate
      ? "controller"
      : this.hooks.identity.token(this.lease, input, "rotate", [h]);
  }
  candidate(input: Input) {
    const h = this.direct(input);
    check(this.rotationGrant(input, h), "control_denied");
    return h;
  }
  async rotateCurrent(
    input: Input,
    selected: Hook,
    admitted: () => Promise<boolean>,
    expected?: string,
  ) {
    const permit = this.rotationGrant(input, selected);
    check(permit && (!expected || permit === expected), "control_denied");
    const verifySource = async () => {
      if (permit !== "controller")
        check((await this.binding(selected)).exclusive === true, "control_denied");
      else if (selected.managedBy) await this.binding(selected);
    };
    await verifySource();
    const live = () => {
      const h = this.candidate(input);
      return (
        h.id === selected.id &&
        h.version === selected.version &&
        permit === this.rotationGrant(input, h)
      );
    };
    check(live() && (await admitted()) && live(), "stale_hook");
    return this.hooks.rotate(
      selected.name,
      selected.version,
      async (session) => {
        const id = await this.allocate(session);
        await verifySource();
        check(await admitted(), "expired_event");
        return id;
      },
      input.eventId,
      live,
    );
  }
}
