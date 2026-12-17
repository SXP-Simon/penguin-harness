import type { Hook } from "./hooks.js";
import type { Manager } from "./manager.js";
import type { Output, Watch } from "./output.js";
import { plan } from "./output-policy.js";
import { setTimeout as delay } from "node:timers/promises";

type Slot = {
  stop: AbortController;
  done: Promise<void>;
  state: "connecting" | "watching" | "retrying";
  ready: Promise<void>;
};
const key = (h: Hook) => h.id + ":" + h.version;

// Each generation attaches at the live edge. Rebinding, rotating, losing a
// listener or restarting must never fan out historical text to a new scope.
export class OutputWatches {
  private readonly slots = new Map<string, Slot>();
  private readonly retiring = new Set<Promise<void>>();
  private closed = false;
  constructor(
    private manager: Manager,
    private watch: Watch,
    private out: Output,
    private audit: (status: string, hook: string) => void,
  ) {}
  describe(h: Hook) {
    if (h.on !== "none") return h;
    return { ...h, listener: this.slots.get(key(h))?.state ?? "pending" };
  }
  async refresh(h: Hook) {
    this.sync();
    const slot = this.slots.get(key(h));
    if (slot) await Promise.race([slot.ready, delay(3000, undefined, { ref: false })]);
    return this.describe(h);
  }
  sync() {
    if (this.closed) return;
    const wanted = new Map(
      this.manager.hooks
        .list()
        .filter((h) => h.on === "none")
        .map((h) => [key(h), h]),
    );
    for (const [id, slot] of this.slots) {
      if (wanted.has(id)) continue;
      this.slots.delete(id);
      this.retiring.add(slot.done);
      slot.stop.abort();
      void slot.done.finally(() => this.retiring.delete(slot.done));
    }
    for (const [id, h] of wanted) {
      if (this.slots.has(id)) continue;
      const stop = new AbortController();
      let ready!: () => void;
      const slot: Slot = {
        stop,
        done: Promise.resolve(),
        state: "connecting",
        ready: new Promise<void>((r) => {
          ready = r;
        }),
      };
      this.slots.set(id, slot);
      slot.done = this.follow(h, slot, ready);
    }
  }
  private async follow(h: Hook, slot: Slot, ready: () => void) {
    const { signal } = slot.stop;
    const { emit } = plan(h);
    let backoff = 1000;
    const live = () => !signal.aborted && !this.closed && this.manager.hooks.matches(h);
    while (live()) {
      try {
        slot.state = "connecting";
        await this.watch({
          ...this.manager.target,
          sessionId: h.session,
          signal,
          ready: () => {
            slot.state = "watching";
            ready();
            this.audit("output_listening", h.name);
          },
          onText: async (msg) => {
            if (!live() || (emit === "final") !== msg.final) return;
            try {
              await this.out.route(h, msg, live);
              backoff = 1000;
            } catch {
              this.audit("output_refused_or_unconfirmed", h.name);
            }
          },
        });
      } catch {
        /* Fail closed; never redirect to the last active session. */
      }
      if (!live()) break;
      slot.state = "retrying";
      ready();
      this.audit("output_unavailable", h.name);
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(30000, backoff * 2);
    }
    ready();
  }
  async close() {
    this.closed = true;
    for (const slot of this.slots.values()) slot.stop.abort();
    await Promise.all([...this.retiring, ...[...this.slots.values()].map((s) => s.done)]);
    this.slots.clear();
  }
}
