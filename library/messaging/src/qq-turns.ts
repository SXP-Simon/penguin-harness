import type { MessagingInboundMessage } from "./connector.js";
import { MESSAGING_INBOUND_OPEN_MAX_MS } from "./inbound-bundles.js";

interface QQTurnsOptions {
  quietMs: number;
  now: () => number;
  flush: (parts: MessagingInboundMessage[], waitRef?: string) => Promise<void>;
  /** Controls and discarded drafts must not affect a newer turn on replay. */
  discarded?: (refs: string[]) => void;
  cancel: (chatId: string, senderId: string) => void;
  onError: (error: unknown) => void;
}

const MAX_WAIT_MS = 120_000;
const MAX_PARTS = 64;
const MAX_PENDING = 256;
const MAX_RECENT_SENDERS = 16_384;

interface Pending {
  parts: MessagingInboundMessage[];
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  waiting: boolean;
  overflowed?: boolean;
  waitRef?: string;
}

export function isQQStop(text?: string | null): boolean {
  return (
    !!text && /^(?:不用了|别回了|停止回复|上一条发错了[，,]忽略吧)[。！!.]?$/.test(text.trim())
  );
}

// QQ renders a quote as a Markdown block above the answer. Never search inside the
// message for instructions. Even an ASR-only event can look exactly like typed text.
export function qqTurnControl(msg: MessagingInboundMessage) {
  if (
    msg.qqHasQuote ||
    msg.qqQuotedIndex ||
    msg.qqHasAttachments ||
    msg.images?.length ||
    msg.files?.length ||
    msg.omitted?.length
  )
    return;
  const text = msg.text?.trim().replace(/[。！!.]$/, "");
  if (!text) return;
  if (isQQStop(msg.text)) return "cancel";
  if (text === "等我发完") return "wait";
  if (text === "好了") return "done";
  if (/^(?:我?说错了|打错了|哦不(?=[，,] *是))[，,] *\S.*$/.test(text)) return "correct";
}

/** One opted-in QQ connection, after message-id deduplication. */
export class QQTurns {
  private readonly pending = new Map<string, Pending>();
  private readonly latestSecond = new Map<string, number>();
  private closed = false;

  constructor(private readonly opts: QQTurnsOptions) {}

  offer(msg: MessagingInboundMessage, allowContent = true): void {
    if (this.closed) return;
    const sender = msg.senderId?.trim()
      ? msg.senderId
      : msg.chatKind === "direct"
        ? msg.chatId
        : null;
    const control = qqTurnControl(msg);
    // Outside group hours only a known sender's explicit stop may pass.
    if (!allowContent && (!sender || control !== "cancel")) return;
    if (!sender) {
      // Unknown group members can neither share a turn nor control someone else's.
      void this.dispatch([msg]);
      return;
    }
    const key = JSON.stringify([msg.chatKind, msg.chatId, sender]);
    // A resumed gateway may deliver an earlier control after a newer draft or
    // submission. Keep ordinary text in arrival order, even when delayed. QQ
    // timestamps may have only second precision, so ties also use arrival order.
    if (msg.qqSentAtMs === undefined) {
      this.latestSecond.delete(key);
    } else {
      const second = Math.floor(msg.qqSentAtMs / 1000);
      const prior = this.latestSecond.get(key);
      if (prior !== undefined && second < prior) {
        if (control) {
          this.discard(undefined, msg.messageId);
          return;
        }
      } else {
        this.latestSecond.delete(key);
        this.latestSecond.set(key, second);
        if (this.latestSecond.size > MAX_RECENT_SENDERS)
          this.latestSecond.delete(this.latestSecond.keys().next().value!);
      }
    }
    if (control === "cancel") {
      // A pending turn is itself the latest request. Do not revoke an older answer too.
      const pending = this.pending.get(key);
      if (pending) this.drop(key);
      else this.cancel(msg.chatId, sender);
      this.discard(pending, msg.messageId);
      return;
    }

    const now = this.opts.now();
    let prev = this.pending.get(key);
    // After a suspended process wakes, an inbound event can beat the expiry callback.
    if (prev?.waiting && now >= prev.deadline) {
      this.drop(key);
      this.discard(prev);
      prev = undefined;
    }
    if (prev?.waiting) {
      // Fixed from the first wait. More messages (or more waits) cannot extend it.
      if (control === "done") {
        this.drop(key);
        if (prev.parts.length) {
          // The completion event supplies the newest reply anchor, but no prompt text.
          void this.dispatch([...prev.parts, { ...msg, text: null }], prev.waitRef);
        } else this.discard(prev, msg.messageId);
      } else if (control === "wait" || prev.overflowed) {
        this.discard(undefined, msg.messageId);
      } else {
        if (prev.parts.length < MAX_PARTS) {
          prev.parts.push(msg);
        } else {
          // Do not answer an incomplete request, including just its tail.
          this.discard(prev, msg.messageId);
          prev.parts.length = 0;
          prev.overflowed = true;
          this.opts.onError(new Error("QQ waiting turn exceeded the message limit"));
        }
      }
      return;
    }

    if (!prev && this.pending.size >= MAX_PENDING) {
      this.opts.onError(new Error("Too many pending QQ turns"));
      return;
    }
    this.drop(key);
    const parts = prev?.parts ?? [];
    const waiting = control === "wait";
    if (!waiting) {
      parts.push(msg);
      if (parts.length === MAX_PARTS) {
        void this.dispatch(parts);
        return;
      }
    }
    const deadline = waiting
      ? now + MAX_WAIT_MS
      : (prev?.deadline ?? now + MESSAGING_INBOUND_OPEN_MAX_MS);
    const delay = waiting ? MAX_WAIT_MS : Math.max(0, Math.min(this.opts.quietMs, deadline - now));
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      if (current?.timer !== timer) return;
      this.pending.delete(key);
      // Expire an unfinished explicit wait silently. Only the sender may release it.
      if (waiting) this.discard(current);
      else void this.dispatch(parts);
    }, delay);
    this.pending.set(key, {
      parts,
      deadline,
      timer,
      waiting,
      ...(waiting && { waitRef: msg.messageId }),
    });
    // An explicit correction of an already dispatched query supersedes its answer.
    // Within a burst keep both messages, in order, for the model to interpret.
    if (!prev && control === "correct") this.cancel(msg.chatId, sender);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    this.latestSecond.clear();
  }

  private drop(key: string): void {
    const pending = this.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(key);
  }

  private cancel(chatId: string, sender: string): void {
    try {
      this.opts.cancel(chatId, sender);
    } catch (error) {
      this.opts.onError(error);
    }
  }

  private discard(pending?: Pending, ref?: string): void {
    if (!this.opts.discarded) return;
    const ids = pending?.parts.map((p) => p.messageId) ?? [];
    if (pending?.waitRef) ids.push(pending.waitRef);
    if (ref) ids.push(ref);
    this.opts.discarded(ids);
  }

  private async dispatch(parts: MessagingInboundMessage[], waitRef?: string): Promise<void> {
    try {
      await this.opts.flush(parts, waitRef);
    } catch (error) {
      this.opts.onError(error);
    }
  }
}
