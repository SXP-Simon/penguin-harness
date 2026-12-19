import { randomBytes } from "node:crypto";
import { check, digest } from "./delivery.js";
import type { Hook } from "./hooks.js";
import type { IdentityStore } from "./identity.js";
import type { Input } from "./manager.js";

type Mode = "share" | "split";
type Host = {
  readonly lease: string;
  hooks: { list(): Hook[]; identity: Pick<IdentityStore, "token"> };
  switchGroup(
    targets: Hook[],
    mode: Mode,
    eligible: () => Promise<boolean>,
    current: () => boolean,
    receipt: { event: string; generation: string },
  ): Promise<Hook[]>;
};

type Review = { source: string; targets: string[]; mode: Mode };
type Pending = Review & {
  owner: string;
  generation: string;
  request: string;
  created: number;
};
const ttl = 5 * 60_000;
const denied = "proposal_denied";

function snapshot(h: Hook) {
  // A display rename does not bump the Hook version, but it changes the
  // description the person is confirming.
  return digest([h.id, h.key, h.name, h.scope, h.version, h.session]);
}
function active(h: Hook) {
  return !h.observe && h.on !== "none";
}
function summary(targets: Hook[], mode: Mode, id: string) {
  // Present the same order as binding ls even if the model selected B first.
  // Preserve the reviewed selection and its order for the versioned commit.
  const ordered = [...targets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const sessions = [...new Set(ordered.map((h) => h.session))];
  const rows = ordered.map(
    (h) =>
      `${h.name}（${h.scope}，版本 ${h.version}，当前会话 ${sessions.indexOf(h.session) + 1}）`,
  );
  return [
    mode === "share"
      ? "以下群将共用一个新会话，后续对话可跨群影响回答。"
      : "以下群将拆分，每个群各用一个独立的新会话。",
    ...rows,
    "只变更以上群。旧会话保留历史，历史不会转入新会话。",
    "请在 5 分钟内于本私聊直接发送 /confirm " + id,
  ].join("\n");
}

// Ephemeral by design. The proof alone is never authority, and no raw code,
// sender, Session, prompt or display path is stored in the proposal journal.
export class Proposals {
  private readonly pending = new Map<string, Pending>();
  private readonly consumed = new Map<string, number>();

  constructor(
    private readonly manager: Host,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(now: number) {
    for (const [key, p] of this.pending)
      if (now < p.created || now >= p.created + ttl) this.pending.delete(key);
    for (const [event, at] of this.consumed)
      if (now < at || now >= at + ttl) this.consumed.delete(event);
  }

  list(input: Input) {
    if (input.control) return [];
    const { hooks, lease } = this.manager;
    return hooks
      .list()
      .filter(
        (h) =>
          h.kind === "group" && active(h) && hooks.identity.token(lease, input, "inspect", [h]),
      )
      .map(({ name, scope, version }) => ({ name, scope, version }));
  }

  private authorize(e: Input, review: Review, all: Hook[]) {
    if (
      e.kind !== "private" ||
      e.platform !== "qq" ||
      e.original !== true ||
      e.self !== false ||
      e.media.length
    )
      return;
    const source = all.find((h) => h.kind === "private" && h.key === e.key && active(h));
    if (!source || snapshot(source) !== review.source) return;
    const groups = new Map(
      all.filter((h) => active(h) && h.kind === "group").map((h) => [snapshot(h), h]),
    );
    const targets: Hook[] = [];
    for (const key of review.targets) {
      const h = groups.get(key);
      if (!h) return;
      targets.push(h);
    }
    const { hooks, lease } = this.manager;
    const token = hooks.identity.token(lease, e, "share", targets);
    if (!token) return;
    // Never leave an unselected peer using a formerly shared context. Do
    // not reveal whether a missing name, an outsider or a grant blocked it.
    const sessions = new Set(targets.map((h) => h.session));
    if (review.mode === "split" && sessions.size !== 1) return;
    if (all.some((h) => active(h) && sessions.has(h.session) && !targets.includes(h))) return;
    return { targets, generation: digest([token]) };
  }

  propose(input: Input, source: Hook, mode: Mode, names: string[]) {
    check(!input.control && (mode === "share" || mode === "split"), denied);
    check(Array.isArray(names) && names.length >= 2 && names.length <= 8, denied);
    check(new Set(names).size === names.length, denied);
    const all = this.manager.hooks.list();
    const targets = Array.from(names, (name) => {
      const h = all.find((row) => row.name === name);
      check(h, denied);
      return snapshot(h);
    });
    const review = { source: snapshot(source), mode, targets };
    const selected = this.authorize(input, review, all);
    check(selected, denied);
    const created = this.now();
    this.prune(created);
    const owner = digest([this.manager.lease, input.sender]);
    check([...this.pending.values()].filter((p) => p.owner === owner).length < 4, denied);
    const proposalId = randomBytes(12).toString("hex");
    this.pending.set(digest(["world.control.v1", "confirm", proposalId]), {
      ...review,
      owner,
      created,
      generation: selected.generation,
      request: input.eventId,
    });
    return { proposalId, summary: summary(selected.targets, mode, proposalId) };
  }

  async confirm(input: Input, live: () => Promise<boolean>): Promise<Hook[]> {
    const now = this.now();
    this.prune(now);
    check(input.control?.op === "confirm", denied);
    const proof = input.control.proof;
    const p = this.pending.get(proof);
    check(p, denied);
    // Consume before the first await, including on refusal or transport loss.
    this.pending.delete(proof);
    check(/^[a-f0-9]{64}$/.test(input.eventId), denied);
    const event = input.eventId;
    check(!this.consumed.has(event) && event !== p.request, denied);
    this.consumed.set(event, now);
    const verify = () => {
      const at = this.now();
      if (
        at < p.created ||
        at >= p.created + ttl ||
        input.eventId !== event ||
        input.text !== "" ||
        input.control?.op !== "confirm" ||
        input.control.proof !== proof ||
        p.owner !== digest([this.manager.lease, input.sender])
      )
        return;
      const actual = this.authorize(input, p, this.manager.hooks.list());
      if (actual?.generation === p.generation) return actual.targets;
    };
    // switchGroup must call eligible around host I/O and current inside its
    // final write transaction, before installing any of the new Sessions.
    const current = () => !!verify();
    const eligible = async () => current() && (await live()) && current();
    try {
      const targets = verify();
      check(targets && (await live()) && current(), denied);
      return await this.manager.switchGroup(targets, p.mode, eligible, current, {
        event,
        generation: p.generation,
      });
    } catch {
      throw Error(denied);
    }
  }
}
