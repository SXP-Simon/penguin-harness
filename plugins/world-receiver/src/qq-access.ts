import { createHash } from "node:crypto";

type Kind = "c2c" | "group";
type Permission = { allow: boolean; receive?: "only_mention" | "all" | "mention_and_context" };
export type Change = Partial<Permission> & {
  openid: string;
  kind: Kind;
  timestamp: number;
  removed?: true;
};
type Guard = () => boolean;
type Media = { kind: "image" | "voice" | "file"; name: string; data: Buffer };
export type Access = {
  prepareMedia?(
    kind: Kind,
    openid: string,
    media: Media,
    current: Guard,
  ): Promise<(current: Guard) => Promise<void>>;
  permissions(kind: Kind, openid: string): Promise<Permission>;
  sendProactive(kind: Kind, openid: string, text: string, current: () => boolean): Promise<void>;
};
export type Channel = {
  peer: string;
  kind: "private" | "group";
  permissions?: boolean;
  send?: boolean;
  sendMedia?: boolean;
};

// A one-use grant is local to a single handshake and a single target.
// No caller gets a raw transport, token cache or arbitrary-send primitive.
export function accessPolicy(
  appId: string,
  channels: readonly Channel[],
  current: () => boolean,
  runtime: {
    access?(client: Access): void;
    permission?(event: Change): void;
  },
) {
  const rules = new Map(
    channels.filter((c) => c.send === true || c.permissions === true).map((c) => [c.peer, c]),
  );
  if (!rules.size || !runtime.access) return { reset() {} };
  const active = new Map<string, { until: number; used: boolean }>();
  const changes = new Map<string, number>();
  let generation = 0;
  function reset() {
    generation++;
    active.clear();
  }
  function rule(kind: Kind, id: string) {
    if (kind !== "c2c" && kind !== "group") return;
    const label = kind === "group" ? "group" : "private";
    const peer = createHash("sha256")
      .update(JSON.stringify(["qq", appId, label, id]))
      .digest("hex");
    const c = rules.get(peer);
    return c?.kind === label ? c : undefined;
  }
  return {
    reset,
    onPermission(event: Change) {
      const c = rule(event.kind, event.openid);
      if (!current() || !c) return;
      active.delete(c.peer);
      changes.set(c.peer, (changes.get(c.peer) ?? 0) + 1);
      runtime.permission?.(event);
    },
    onAccess(client: Access) {
      if (!current()) return;
      reset();
      const started = generation;
      const live = () => current() && generation === started;
      function consume(c: Channel | undefined, guard: Guard) {
        const ticket = c && active.get(c.peer);
        const valid = () =>
          !!c &&
          !!ticket &&
          live() &&
          active.get(c.peer) === ticket &&
          ticket.until > Date.now() &&
          guard();
        if (!ticket || ticket.used || !valid()) throw Error("send_denied");
        ticket.used = true;
        return valid;
      }
      const prepareMedia: Access["prepareMedia"] = async (kind, id, media, guard) => {
        const c = rule(kind, id);
        if (c?.send !== true || c.sendMedia !== true || !client.prepareMedia)
          throw Error("media_not_enabled");
        consume(c, guard);
        const revision = changes.get(c.peer);
        const until = Date.now() + 120000;
        const unchanged = () => live() && changes.get(c.peer) === revision && Date.now() < until;
        const uploading = () => unchanged() && guard();
        const commit = await client.prepareMedia(kind, id, media, uploading);
        if (!uploading()) throw Error("send_denied");
        // The upload used the first grant. An independent lookup must
        // authorize delivery, even if registration finished immediately.
        let used = false;
        return async (current) => {
          if (used || !unchanged()) throw Error("send_denied");
          used = true;
          await commit(consume(c, () => unchanged() && current()));
        };
      };
      runtime.access?.({
        ...(client.prepareMedia ? { prepareMedia } : {}),
        async permissions(kind, id) {
          const c = rule(kind, id);
          if (!live() || !c) throw Error("permission_unavailable");
          const ticket = { until: 0, used: false };
          active.set(c.peer, ticket);
          const result = await client.permissions(kind, id);
          if (!live() || active.get(c.peer) !== ticket) throw Error("permission_changed");
          if (c.send === true && result.allow === true) ticket.until = Date.now() + 10000;
          return result;
        },
        async sendProactive(kind, id, text, guard) {
          await client.sendProactive(kind, id, text, consume(rule(kind, id), guard));
        },
      });
    },
  };
}
