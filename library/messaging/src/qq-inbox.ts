import type { MessagingInboundMessage } from "./connector.js";
import { isQQStop, qqTurnControl, QQTurns } from "./qq-turns.js";

const REQUEST_TTL_MS = 3_600_000;

// A string is read-only context. A notice completes a private turn locally.
type PrivateTurn = string | { notice: string };

/** Installed per binding. Absence keeps the normal, single-Session bridge. */
export interface QQChatPolicy {
  /** Process-local routing and quote authorizations never come from this replay filter. */
  replay?: { has(ref: string): boolean; record(refs: string[]): void };
  quietMs: number;
  groupOpen(mentioned?: boolean, chatId?: string, sentAtMs?: number, stop?: boolean): boolean;
  reserve(direct: boolean, chatId?: string): boolean;
  resolve(chatId: string): Promise<string>;
  /** Verify the existing route again after queueing. Never provision a replacement. */
  checkStart?(chatId: string, childId: string): Promise<void>;
  /** Keep traffic from an earlier private scope out of this conversation. */
  privateOpen?(chatId: string, sentAtMs?: number): boolean;
  close?(): void;
  /** Optional, synchronous and called only when a verified private turn launches. */
  privateContext?(
    chatId: string,
    childId: string,
    text: string,
    sentAtMs?: number,
  ): PrivateTurn | undefined;
  /** Read-only projection for a complete batch. No write, reset or local receipt. */
  privateBatchContext?(
    chatId: string,
    childId: string,
    lines: readonly string[],
  ): string | undefined;
  /** Recognize only an owner's explicit erase, never a chat or session switch. */
  isErase?(text: string): boolean;
  /** A plain private command can switch the route and send a local acknowledgement. */
  privateCommand?(
    chatId: string,
    text: string,
    sentAtMs: number | undefined,
    active: () => boolean,
    capped?: { pending: boolean },
  ): Promise<{ sessionId: string; notice: string; rotated: boolean } | undefined>;
}

function isOwnDM(msg: MessagingInboundMessage): boolean {
  return (
    msg.chatKind === "direct" && !!msg.senderId?.trim() && msg.chatId === "c2c:" + msg.senderId
  );
}

// Do not learn from a quote, an ASR transcript, an attachment caption, or
// the tail of a correction. The connector supplies the identity, never text.
function isPlainDM(msg: MessagingInboundMessage): boolean {
  return (
    isOwnDM(msg) &&
    !msg.qqForwarded &&
    !msg.qqHasQuote &&
    !msg.qqQuotedIndex &&
    !msg.qqQuotedSenderId &&
    !msg.qqHasAttachments &&
    !msg.images?.length &&
    !msg.files?.length &&
    !msg.omitted?.length
  );
}

function singleStatement(parts: readonly MessagingInboundMessage[]) {
  const msg = parts[0];
  if (parts.length !== 1 || !msg?.text?.trim() || !isPlainDM(msg)) return;
  return { text: msg.text, sentAtMs: msg.qqSentAtMs };
}

interface Request {
  indices: string[];
  refs: string[];
  chatId: string;
  sender: string | null;
  sessionId?: string;
  quotedRef?: string;
  notice?: string;
  queue?: "pending" | "started";
  since: number;
  stopWaiting?: () => void;
}

interface InboxOptions {
  policy: QQChatPolicy;
  now: () => number;
  flush: (sessionId: string, parts: MessagingInboundMessage[]) => Promise<void>;
  cancel: (sessionId: string | undefined, ref: string) => void;
  onError: (error: unknown) => void;
}

/**
 * A single gateway may serve many Sessions. Serialize *admission* per chat,
 * including delayed media, without waiting for unrelated chats or model output.
 * Authorization is positive: a removed, expired or unknown reference cannot send.
 */
export class QQInbox {
  private readonly turns: QQTurns;
  private readonly requests = new Map<string, Request>();
  private readonly chains = new Map<string, Promise<void>>();
  private closed = false;

  constructor(private readonly opts: InboxOptions) {
    this.turns = new QQTurns({
      quietMs: opts.policy.quietMs,
      now: opts.now,
      onError: opts.onError,
      flush: (parts, waitRef) => this.enqueue(parts, waitRef),
      discarded: (refs) => this.record(refs),
      cancel: (chatId, sender) => {
        let last: string | undefined;
        for (const [ref, req] of this.requests) {
          if (req.chatId === chatId && req.sender === sender) last = ref;
        }
        if (last === undefined) return;
        const req = this.active(last);
        if (!req) return;
        this.requests.delete(last);
        req.stopWaiting?.();
        this.record(req.refs);
        opts.cancel(req.sessionId, last);
      },
    });
  }

  acceptGroup(chatId: string, sentAtMs?: number, plainText?: string): boolean {
    // This connector currently accepts only GROUP_AT_MESSAGE_CREATE.
    return !this.closed && this.opts.policy.groupOpen(true, chatId, sentAtMs, isQQStop(plainText));
  }

  handled(ref: string): boolean {
    return this.opts.policy.replay?.has(ref) ?? false;
  }

  private record(refs: string[]): void {
    if (this.closed) return;
    try {
      this.opts.policy.replay?.record(refs);
    } catch (error) {
      // A bookkeeping error must not revoke an already admitted task's reply.
      this.opts.onError(error);
    }
  }

  acceptsEvent(msg: MessagingInboundMessage): boolean {
    if (this.closed || !msg.messageId) return false;
    if (msg.chatKind !== "direct" && !msg.chatId.startsWith("c2c:")) return true;
    const { policy } = this.opts;
    if (
      !policy.privateOpen &&
      !policy.privateContext &&
      !policy.privateBatchContext &&
      !policy.privateCommand
    )
      return true;
    if (!isOwnDM(msg)) return false;
    try {
      return policy.privateOpen?.(msg.chatId, msg.qqSentAtMs) ?? true;
    } catch {
      this.opts.onError(new Error("Cannot verify the QQ private message time"));
      return false;
    }
  }

  offer(msg: MessagingInboundMessage): void {
    if (!this.acceptsEvent(msg)) return;
    // Check both when the message arrives and when its batch closes. A quiet
    // period or an explicit wait can straddle either end of a group window.
    try {
      this.turns.offer(
        msg,
        msg.chatKind === "direct" ||
          this.opts.policy.groupOpen(msg.qqGroupMention, msg.chatId, msg.qqSentAtMs),
      );
    } catch (error) {
      this.opts.onError(error);
    }
  }

  allows(ref: string | null | undefined, sessionId: string): boolean {
    return !!ref && this.active(ref)?.sessionId === sessionId;
  }

  async checkStart(ref: string, sessionId: string): Promise<boolean> {
    const request = this.active(ref);
    if (!request || request.sessionId !== sessionId) return false;
    try {
      await this.opts.policy.checkStart?.(request.chatId, sessionId);
      return this.active(ref) === request;
    } catch (error) {
      if (this.requests.get(ref) === request) {
        this.requests.delete(ref);
        this.opts.onError(error);
      }
      return false;
    }
  }

  privateContext(
    sessionId: string,
    parts: readonly MessagingInboundMessage[],
  ): PrivateTurn | undefined {
    const { privateContext, privateBatchContext } = this.opts.policy;
    const msg = parts.at(-1);
    if (!msg || (!privateContext && !privateBatchContext)) return;
    const req = this.active(msg.messageId);
    if (
      !req ||
      req.sessionId !== sessionId ||
      req.chatId !== msg.chatId ||
      req.sender !== msg.senderId
    )
      return;
    try {
      if (parts.length === 1) {
        const statement = singleStatement(parts);
        if (!statement || req.refs.length !== 1) return;
        return privateContext?.(req.chatId, sessionId, statement.text, statement.sentAtMs);
      }

      // A completed explicit wait has one leading control ref and a null
      // final anchor. Neither is part of the user's question.
      const offset = req.refs.length - parts.length;
      if (!privateBatchContext || offset !== (msg.text === null ? 1 : 0)) return;
      const lines: string[] = [];
      for (const [index, part] of parts.entries()) {
        if (
          req.refs[offset + index] !== part.messageId ||
          part.chatId !== req.chatId ||
          part.senderId !== req.sender ||
          !isPlainDM(part) ||
          qqTurnControl(part)
        )
          return;
        if (part === msg && offset === 1) continue;
        if (!part.text?.trim()) return;
        lines.push(part.text);
      }
      return privateBatchContext(req.chatId, sessionId, lines);
    } catch {
      // A storage failure must not echo data in logs, claim a successful
      // write or throw out of a synchronous follow-up launch.
      this.opts.onError(new Error("Could not access QQ private preferences"));
      return { notice: "本次无法读写私聊偏好，请稍后再试。" };
    }
  }

  notice(ref: string): string | undefined {
    return this.active(ref)?.notice;
  }

  private revokePrevious(chatId: string, current: Request): void {
    for (const [ref, old] of this.requests) {
      if (old === current) break;
      if (old.chatId !== chatId || !old.sessionId) continue;
      this.requests.delete(ref);
      this.record(old.refs);
      try {
        this.opts.cancel(old.sessionId, ref);
      } catch (error) {
        this.opts.onError(error);
      }
    }
  }

  queued(ref: string): void {
    const req = this.active(ref);
    if (req && !req.queue) req.queue = "pending";
  }

  /** A web recall is final, unlike the loss of a queue on disconnect. */
  recalled(ref: string): void {
    const req = this.requests.get(ref);
    if (req?.queue !== "pending") return;
    this.requests.delete(ref);
    this.record(req.refs);
  }

  queuedStart(ref: string): boolean {
    const req = this.active(ref);
    if (req?.queue !== "pending") return false;
    req.queue = "started";
    this.record(req.refs);
    return true;
  }

  quoteStillValid(ref: string): boolean {
    // Resolve only the original source. A later message that reuses its
    // quote index cannot retroactively become the author of this question.
    const source = this.active(ref)?.quotedRef;
    return !!source && this.active(source) !== undefined;
  }

  private active(ref: string): Request | undefined {
    const req = this.requests.get(ref);
    if (req && this.opts.now() - req.since >= REQUEST_TTL_MS) {
      this.requests.delete(ref);
      req.stopWaiting?.();
      return;
    }
    return req;
  }

  private async enqueue(parts: MessagingInboundMessage[], waitRef?: string): Promise<void> {
    if (this.closed) return;
    const last = parts.at(-1)!;
    const { chatId, messageId: ref } = last;
    const direct = last.chatKind === "direct";
    const open = () =>
      direct
        ? parts.every((p) => this.acceptsEvent(p))
        : this.opts.policy.groupOpen(
            parts.every((p) => p.qqGroupMention === true),
            chatId,
          );
    if (this.requests.has(ref) || !open()) return;
    // The last event funds the reply. Quiet time and time spent in transit
    // count against that same passive window, before allocating a daily turn.
    const now = this.opts.now();
    const since = Math.min(now, last.qqSentAtMs ?? now);
    if (!Number.isFinite(since) || now - since >= REQUEST_TTL_MS) return;
    const statement = this.opts.policy.privateCommand && singleStatement(parts);
    const reserved = this.opts.policy.reserve(direct, chatId);
    if (!reserved && (!statement || !this.opts.policy.isErase?.(statement.text))) return;
    const req: Request = {
      refs: [...(waitRef ? [waitRef] : []), ...parts.map((p) => p.messageId)],
      // An explicit "好了" closes the batch and funds the reply. Its index
      // cannot replace the indices of the questions people will actually quote.
      indices: parts.flatMap((p) => (p.qqMessageIndex ? [p.qqMessageIndex] : [])),
      chatId,
      sender: last.senderId?.trim() ? last.senderId : direct ? chatId : null,
      since,
    };
    // Receipt order no longer implies expiry order. Reclaim expired slots
    // before evicting a live one at capacity.
    if (this.requests.size >= 2048) {
      for (const [id, prev] of this.requests) {
        if (now - prev.since < REQUEST_TTL_MS) continue;
        this.requests.delete(id);
        prev.stopWaiting?.();
      }
      if (this.requests.size >= 2048) {
        const oldest = this.requests.keys().next().value!;
        this.requests.get(oldest)?.stopWaiting?.();
        this.requests.delete(oldest);
      }
    }
    this.requests.set(ref, req);
    const previous = this.chains.get(chatId) ?? Promise.resolve();
    const prepare = async () => {
      // A private reset on the same lane can finish while this batch is
      // waiting. Check every original part again before resolving a route.
      if (direct && !open()) {
        this.requests.delete(ref);
        this.record(req.refs);
        return;
      }
      const active = () => this.active(ref) === req;
      // Only this DM's earlier queue can contain a write not yet visible
      // to the store. Re-evaluate it after the preceding admissions settle.
      const capped = reserved
        ? undefined
        : {
            pending: [...this.requests.values()].some(
              (r) => r.chatId === chatId && r.queue === "pending",
            ),
          };
      const command =
        statement &&
        (await this.opts.policy.privateCommand!(
          chatId,
          statement.text,
          statement.sentAtMs,
          active,
          capped,
        ));
      // A refusal or a policy mismatch must never fall through to a model
      // task, even if isErase mistakenly accepted an ordinary message.
      if (!reserved && !command?.notice?.trim()) {
        this.requests.delete(ref);
        return;
      }
      if (command?.rotated) {
        this.revokePrevious(chatId, req);
        // A failed acknowledgement must not repeat an already committed reset.
        this.record(req.refs);
      }
      if (!active()) return;
      const sessionId = command?.sessionId ?? (await this.opts.policy.resolve(chatId));
      if (!active()) return;
      if (command) req.notice = command.notice;
      if (!command?.rotated && !open()) {
        this.requests.delete(ref);
        return;
      }
      req.sessionId = sessionId;
      const quotes = parts.filter((p) => p.qqHasQuote || p.qqQuotedIndex);
      if (parts.some((part) => part.qqForwarded)) {
        // The task is built from the final part, often just "好了". Do not
        // let one envelope or a second quote supply an author for the batch.
        parts = [...parts.slice(0, -1), { ...last, qqHasQuote: true, qqForwarded: true }];
      } else if (quotes.length && !direct) {
        // Resolve at submission time. A queued source may have failed, expired,
        // been cancelled or belonged to a deleted child Session in the meantime.
        const index = quotes.length === 1 ? quotes[0]?.qqQuotedIndex : undefined;
        const sources: Request[] = [];
        const now = this.opts.now();
        if (index)
          for (const source of this.requests.values()) {
            if (source === req) break;
            if (
              source.sessionId === sessionId &&
              source.chatId === chatId &&
              source.indices.includes(index) &&
              now - source.since < REQUEST_TTL_MS
            )
              sources.push(source);
          }
        const source = sources.length === 1 ? sources[0] : undefined;
        const author = source?.sender;
        if (author) req.quotedRef = source.refs.at(-1);
        parts = [
          ...parts.slice(0, -1),
          {
            ...last,
            qqHasQuote: true,
            ...(index && { qqQuotedIndex: index }),
            ...(author && { qqQuotedSenderId: author }),
          },
        ];
      }
      await this.opts.flush(sessionId, parts);
      // A busy Session keeps a follow-up only in memory. Its synchronous
      // launch callback owns the durable commit, even if it already ran.
      if (this.requests.get(ref) === req && !req.queue) this.record(req.refs);
      // startTask can be waiting on a load or a lock when cancellation arrives.
      if (!this.allows(ref, sessionId)) this.opts.cancel(sessionId, ref);
    };
    const work = previous.then(async () => {
      if (this.active(ref) !== req) return;
      const stopped = new Promise<void>((done) => {
        req.stopWaiting = () => {
          clearTimeout(timer);
          done();
        };
      });
      // A stuck download must not keep a cancelled or expired lane pinned.
      // Late resolution is still gated by this request's identity and allows().
      const timer = setTimeout(
        () => {
          if (this.requests.get(ref) !== req) return;
          this.requests.delete(ref);
          req.stopWaiting?.();
          try {
            this.opts.cancel(req.sessionId, ref);
          } catch (err) {
            this.opts.onError(err);
          }
          this.opts.onError(new Error("QQ preparation exceeded the reply window"));
        },
        Math.max(0, req.since + REQUEST_TTL_MS - this.opts.now()),
      );
      timer.unref?.();
      try {
        await Promise.race([prepare(), stopped]);
      } finally {
        clearTimeout(timer);
        delete req.stopWaiting;
      }
    });
    const tail = work.catch((error) => {
      if (this.requests.get(ref) === req) this.requests.delete(ref);
      this.opts.onError(error);
    });
    this.chains.set(chatId, tail);
    await tail;
    if (this.chains.get(chatId) === tail) this.chains.delete(chatId);
  }

  /** Return only live follow-ups lost with this in-memory queue. */
  close(): string[] {
    this.closed = true;
    this.opts.policy.close?.();
    this.turns.close();
    const retry: string[] = [];
    const now = this.opts.now();
    for (const pending of this.requests.values()) {
      pending.stopWaiting?.();
      if (pending.queue === "pending" && now - pending.since < REQUEST_TTL_MS)
        retry.push(...pending.refs);
    }
    this.requests.clear();
    this.chains.clear();
    return retry;
  }
}
