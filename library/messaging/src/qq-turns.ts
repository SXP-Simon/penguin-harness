import type { MessagingInboundMessage } from "./connector.js";
import { MESSAGING_INBOUND_OPEN_MAX_MS } from "./inbound-bundles.js";

interface QQTurnsOptions {
  quietMs: number;
  now: () => number;
  flush: (parts: MessagingInboundMessage[]) => Promise<void>;
  cancel: (chatId: string, senderId: string) => void;
  onError: (error: unknown) => void;
}

const MAX_WAIT_MS = 120_000;
const MAX_PARTS = 64;
const MAX_PENDING = 256;

interface Pending {
  parts: MessagingInboundMessage[];
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  waiting: boolean;
  overflowed?: boolean;
}

// QQ renders a quote as a Markdown block above the answer. Never search inside the
// message for instructions. Even an ASR-only event can look exactly like typed text.
function controlOf(msg: MessagingInboundMessage) {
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
  if (/^(?:不用了|别回了|停止回复|上一条发错了[，,]忽略吧)$/.test(text)) return "cancel";
  if (text === "等我发完") return "wait";
  if (text === "好了") return "done";
  if (/^(?:我?说错了|打错了|哦不(?=[，,] *是))[，,] *\S.*$/.test(text)) return "correct";
}

/** One opted-in QQ connection, after message-id deduplication. */
export class QQTurns {
  private readonly pending = new Map<string, Pending>();
  private closed = false;

  constructor(private readonly opts: QQTurnsOptions) {}

  offer(msg: MessagingInboundMessage, allowContent = true): void {
    if (this.closed) return;
    const sender = msg.senderId?.trim()
      ? msg.senderId
      : msg.chatKind === "direct"
        ? msg.chatId
        : null;
    const control = controlOf(msg);
    // Outside group hours only a known sender's explicit stop may pass.
    if (!allowContent && (!sender || control !== "cancel")) return;
    if (!sender) {
      // Unknown group members can neither share a turn nor control someone else's.
      void this.dispatch([msg]);
      return;
    }
    const key = JSON.stringify([msg.chatKind, msg.chatId, sender]);
    if (control === "cancel") {
      // A pending turn is itself the latest request. Do not revoke an older answer too.
      if (this.pending.has(key)) this.drop(key);
      else this.cancel(msg.chatId, sender);
      return;
    }

    const now = this.opts.now();
    let prev = this.pending.get(key);
    // After a suspended process wakes, an inbound event can beat the expiry callback.
    if (prev?.waiting && now >= prev.deadline) {
      this.drop(key);
      prev = undefined;
    }
    if (prev?.waiting) {
      // Fixed from the first wait. More messages (or more waits) cannot extend it.
      if (control === "done") {
        this.drop(key);
        if (prev.parts.length) {
          // The completion event supplies the newest reply anchor, but no prompt text.
          void this.dispatch([...prev.parts, { ...msg, text: null }]);
        }
      } else if (control !== "wait" && !prev.overflowed) {
        if (prev.parts.length < MAX_PARTS) {
          prev.parts.push(msg);
        } else {
          // Do not answer an incomplete request, including just its tail.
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
      this.pending.delete(key);
      // Expire an unfinished explicit wait silently. Only the sender may release it.
      if (!waiting) void this.dispatch(parts);
    }, delay);
    this.pending.set(key, { parts, deadline, timer, waiting });
    // An explicit correction of an already dispatched query supersedes its answer.
    // Within a burst keep both messages, in order, for the model to interpret.
    if (!prev && control === "correct") this.cancel(msg.chatId, sender);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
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

  private async dispatch(parts: MessagingInboundMessage[]): Promise<void> {
    try {
      await this.opts.flush(parts);
    } catch (error) {
      this.opts.onError(error);
    }
  }
}
