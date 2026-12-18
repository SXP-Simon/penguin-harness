import { createHash } from "node:crypto";
import type { AmspRecord } from "@prismshadow/penguin-core";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import type { SseFrame } from "@prismshadow/penguin-server/cli";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import { TaskOutcome } from "./task-outcome.js";

type Handler = Parameters<NonNullable<CliCommandContext["watchIMOutput"]>>[0]["onText"];
type Public = Parameters<Handler>[0];

export const visibleText = (text: string) => toFallbackMarkdown(text).trim();

// Align with Messaging's complete-message boundary. A new subscriber never
// flushes a run that was already in progress, even after a stream gap.
export class PublicTaskStream {
  private task?: {
    id: string;
    index: number;
    seenUser: boolean;
    last?: Public;
    outcome: TaskOutcome;
  };
  private cursor?: { epoch: string; seq: number };
  constructor(private armed: boolean) {}

  accept(frame: SseFrame): Public | undefined {
    if (frame.id !== undefined) {
      const match = /^(.+)-(\d+)$/.exec(frame.id);
      if (!match || !Number.isSafeInteger(Number(match[2]))) {
        this.reset(false);
        return;
      }
      const epoch = match[1]!,
        seq = Number(match[2]);
      if (this.cursor?.epoch === epoch && this.cursor.seq >= seq) return;
      if (this.cursor && this.cursor.epoch !== epoch) this.reset(false);
      this.cursor = { epoch, seq };
    }
    if (frame.event === "server_event") {
      const p = JSON.parse(frame.data);
      if (p.type === "resync_required") this.reset(false);
      if (p.type === "task_state" && p.state === "idle") this.reset(!p.pendingFollowUps?.length);
      return;
    }
    if (frame.event !== undefined) return;
    const r = JSON.parse(frame.data) as AmspRecord;
    if (r.origin?.length) return;
    const p = r.payload as { type?: string; role?: string; sender?: string; text?: string };
    if (r.type === "event_msg" && p.type === "task_begin") {
      if (!this.armed || !frame.id) {
        this.reset(false);
        return;
      }
      this.armed = false;
      this.task = {
        id: createHash("sha256").update(frame.id).digest("hex"),
        index: 0,
        seenUser: false,
        outcome: new TaskOutcome(),
      };
    }
    const t = this.task;
    if (!t) return;
    t.outcome.add(r);
    if (t.outcome.compacting) return;
    if (r.type === "event_msg") {
      if (p.type === "request_begin") t.last = undefined;
      if (p.type === "task_end") {
        this.reset(false);
        if (t.last && t.seenUser && t.outcome.end().status === "completed")
          return { ...t.last, final: true };
      }
      return;
    }
    if (r.type !== "model_msg" || p.type !== "text") return;
    if (p.role === "user") {
      if (
        t.seenUser ||
        (p.sender !== undefined && p.sender !== "user") ||
        !p.text?.trim() ||
        envelope(p.text)
      )
        this.reset(false);
      else t.seenUser = true;
      return;
    }
    if (!t.seenUser || p.role !== "assistant" || typeof p.text !== "string") return;
    const text = visibleText(p.text);
    if (!text) return;
    return (t.last = { taskId: t.id, index: ++t.index, text, final: false });
  }
  private reset(armed: boolean) {
    this.armed = armed;
    this.task = undefined;
  }
}

// Defense in depth. The Hook database separately prevents sessions with IM
// Task history from being used as independent output sources.
function envelope(text: string) {
  try {
    const obj = JSON.parse(text);
    return !!(obj && typeof obj === "object" && ("origin" in obj || "sender" in obj));
  } catch {
    return false;
  }
}
