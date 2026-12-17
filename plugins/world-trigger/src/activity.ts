import type { Hook } from "./hooks.js";

type Counts = { last?: string; at?: number; counts: Record<string, number> };
const key = (h: Hook) => h.id + ":" + h.version;

// Volatile diagnostics only. Never retain text, SDK errors, platform ids,
// delivery receipts, or activity from a prior binding of the same name.
export class Activity {
  private readonly stats = new Map<string, Counts>();
  record(status: string, h: Hook, at: number) {
    const value = this.stats.get(key(h)) ?? { counts: {} as Record<string, number> };
    value.counts[status] = (value.counts[status] ?? 0) + 1;
    this.stats.set(key(h), { ...value, last: status, at });
  }
  read(h: Hook): Counts {
    return structuredClone(this.stats.get(key(h)) ?? { counts: {} });
  }
  prune(active: Hook[]) {
    const live = new Set(active.map(key));
    for (const id of this.stats.keys()) if (!live.has(id)) this.stats.delete(id);
  }
}
