import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { check, delivery, digest, identifier, scopeIdentity } from "./delivery.js";
import { Hooks, pathOf, cursor, type Cursor, type Hook, type Mode } from "./hooks.js";
import { world, type Call } from "./dispatch.js";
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

export function admitted(h: Hook, e: Input) {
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
  ) {}
  async resource(scope: string) {
    const row = (await this.call("ls", { on: pathOf(scope) })) as Resource;
    check(row?.on === scope && Array.isArray(row.events) && !row.dryRunOnly, "unavailable_scope");
    check(scopeIdentity(row.channel).key === row.key, "invalid_scope");
    return row;
  }
  async binding(h: Hook) {
    const row = (await this.call("ls", { scopeId: h.key })) as Resource;
    check(
      row?.key === h.key &&
        scopeIdentity(row.channel).key === h.key &&
        Array.isArray(row.events) &&
        !row.dryRunOnly,
      "changed_scope",
    );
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
  async releaseUnused() {
    const active = this.hooks.list();
    for (const [subscription, f] of this.leases) {
      if (active.some((h) => h.key === f.key && h.on === f.match)) continue;
      this.leases.delete(subscription);
      // Even on disconnect, a non-renewed lease expires at the Receiver.
      await this.call("subscriptions.release", {
        subscription,
        consumer: f.consumer,
        key: f.key,
        lease: this.lease,
      }).catch(() => {});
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
        check(await admitted(), "expired_event");
        return id;
      },
      input.eventId,
      live,
    );
  }
}
