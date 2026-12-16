import { createHash } from "node:crypto";
import { readQQPreferences, updateQQPreferences, type QQReset } from "./qq-preferences.js";
import type {
  MessagingBindings,
  MessagingConversations,
} from "@prismshadow/penguin-library-messaging";
import type { SessionServiceIface } from "@prismshadow/penguin-library-platform/session-manager";
import type { SessionIndex } from "@prismshadow/penguin-library-session";
import type { SessionRow } from "@prismshadow/penguin-library-session/repos/sessions";

type QQDestination = Pick<SessionRow, "sessionId" | "workspace" | "createdAt" | "approvalMode">;

interface QQSessionDeps {
  sessions: Pick<SessionIndex, "findById" | "updateTitleIfNull">;
  service: {
    createSession(
      args: Parameters<SessionServiceIface["createSession"]>[0],
    ): Promise<Pick<QQDestination, "sessionId"> | QQDestination>;
  };
  conversations: Pick<MessagingConversations, "get" | "put">;
  bindings: Pick<MessagingBindings, "findEnabled">;
  /** Optional dedicated Agent in the binding's Project. Disable its User Memory for shared bots. */
  agentId?: string;
  now: () => number;
}

interface QQChat {
  sessionId: string;
  accountId: string;
  chatId: string;
}

// The title shows a short local label. Only the full digest resolves a route.
export function qqSessionDigest(chat: QQChat, boundAt: string, agentId: string) {
  return createHash("sha256")
    .update(JSON.stringify([chat.accountId, chat.sessionId, boundAt, agentId, chat.chatId]))
    .digest("hex");
}

interface QQOwner {
  boundAt: string;
  parent: SessionRow;
}

interface QQIsolation extends QQOwner {
  checkMemory(): Promise<void>;
  privatePreferences?: boolean;
  // A formerly opted-in binding can still honor an owner's erase request.
  eraseRetained?: boolean;
}

interface QQRotation {
  reset: QQReset;
  sentAtMs: number;
  active(): boolean;
}

// The opt-in mode has its own private trace, even when toggled off. A
// group always uses the ordinary session key and never reads this profile.
export function qqPrivateRouteKey(chat: QQChat, boundAt: string, agentId: string) {
  if (!/^c2c:\S+$/.test(chat.chatId)) throw new Error("Expected a private QQ chat");
  return "session:private:v1:" + qqSessionDigest(chat, boundAt, agentId);
}

export function qqOrdinaryRouteKey(chat: QQChat, boundAt: string, agentId: string) {
  return "session:v1:" + qqSessionDigest(chat, boundAt, agentId);
}

// A first message allocates a runtime, a workspace and a sidebar row. Charge attempts
// before opening the runtime, so parallel requests cannot race through the limit.
const CREATIONS_PER_MINUTE = 12;

/** One gateway on the binding Session, one independent user Session per QQ chat. */
export function createQQSessionResolver(
  deps: QQSessionDeps,
  isolation?: QQIsolation,
): (args: QQChat, action?: { childId: string } | QQRotation) => Promise<string> {
  const { sessions, service, bindings, conversations } = deps;
  const agentFor = (parent: SessionRow) => deps.agentId?.trim() || parent.agentId;
  const opening = new Map<string, Promise<string>>();
  const attempts = new Map<string, number[]>();

  function owner({ sessionId, accountId }: QQChat, expected?: QQOwner) {
    const binding = bindings.findEnabled(sessionId);
    const parent = sessions.findById(sessionId);
    if (!parent || binding?.channel !== "qq" || binding.accountId !== accountId) {
      throw new Error("QQ binding is no longer active for this Session");
    }
    if (
      expected &&
      (binding.createdAt !== expected.boundAt ||
        parent.createdAt !== expected.parent.createdAt ||
        parent.projectId !== expected.parent.projectId ||
        parent.agentId !== expected.parent.agentId ||
        parent.workspace !== expected.parent.workspace)
    )
      throw new Error("QQ binding or parent Session changed. Reconnect before resuming.");
    return { parent: { ...parent }, boundAt: binding.createdAt };
  }

  function checkChild(parent: SessionRow, child: SessionRow) {
    if (
      child.sessionId === parent.sessionId ||
      child.projectId !== parent.projectId ||
      child.agentId !== agentFor(parent) ||
      child.workspace === parent.workspace ||
      bindings.findEnabled(child.sessionId) !== null
    ) {
      throw new Error("QQ chat Session is no longer isolated from other Sessions or bindings");
    }
    // A user can edit the Session in the UI. Never silently undo their choice, and
    // never forward an external prompt into a Session that auto-approves tools.
    if (child.approvalMode !== "deny-all" && child.approvalMode !== "always-ask") {
      throw new Error("QQ chat Session requires deny-all or always-ask tool approval");
    }
    if (isolation && (child.sandbox?.mode !== "read-only" || child.sandbox.network !== "none")) {
      throw new Error("QQ chat Session requires a read-only sandbox without network access");
    }
  }

  // A memory check yields. Do the final binding and child checks synchronously
  // afterwards, against the original destination, before returning or publishing it.
  function recheck(chat: QQChat, initial: QQOwner, expected: QQDestination) {
    const { parent } = owner(chat, initial);
    const child = sessions.findById(expected.sessionId);
    if (
      !child ||
      child.createdAt !== expected.createdAt ||
      child.workspace !== expected.workspace ||
      child.approvalMode !== expected.approvalMode
    )
      throw new Error("QQ chat Session changed during admission");
    checkChild(parent, child);
    return child;
  }

  async function open(
    chat: QQChat,
    key: string,
    initial: QQOwner,
    original: Record<string, unknown> | null,
    rotation?: QQRotation,
  ) {
    // Refuse before allocating a runtime. Only a new Session needs a second
    // memory check, since creation can outlive a change to the Agent config.
    if (isolation) await isolation.checkMemory();
    const { parent } = isolation ? owner(chat, initial) : initial;
    if (rotation && !rotation.active()) throw new Error("Private QQ request cancelled");
    const now = deps.now();
    const recent = (attempts.get(chat.accountId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= CREATIONS_PER_MINUTE) {
      throw new Error("Too many new QQ chat Sessions. Try again in a minute.");
    }
    attempts.set(chat.accountId, [...recent, now]);

    // Omit workspace so core allocates a fresh temporary directory. This isolates
    // the Trace, scratchpad and files. User Memory remains an Agent-wide setting.
    const created = await service.createSession({
      projectId: parent.projectId,
      agentId: agentFor(parent),
      provider: parent.provider,
      modelId: parent.modelId,
      ...(parent.thinkingLevel != null && { thinkingLevel: parent.thinkingLevel }),
      approvalMode: "deny-all",
      sandbox: { mode: "read-only", network: "none" },
    });

    // Session creation yields. An unbind or deletion during it must never publish
    // this route to a replacement binding or allow the waiting task to start.
    const row = "workspace" in created ? created : sessions.findById(created.sessionId);
    if (!row) throw new Error("QQ chat Session disappeared during creation");
    const expected: QQDestination = { ...row, approvalMode: "deny-all" };
    if (isolation) await isolation.checkMemory();
    const child = recheck(chat, initial, expected);
    // A reconnect gets a different resolver. Its new child may already be
    // live by the time this creation resumes. Keep that newer route intact.
    const previous = conversations.get("qq", chat.accountId, key);
    if (
      previous?.sessionId !== original?.sessionId ||
      previous?.createdAt !== original?.createdAt ||
      previous?.resetAtMs !== original?.resetAtMs ||
      previous?.key !== original?.key
    )
      throw new Error("QQ chat route changed during creation");
    const { sessionId } = child;
    const kind = chat.chatId.startsWith("group:") ? "群聊" : "私聊";
    sessions.updateTitleIfNull(sessionId, `QQ ${kind} · ${key.slice(-10)}`);
    // A reset must never leave the old trace attached to a cleared profile.
    let preferences;
    let resetAtMs;
    if (isolation?.privatePreferences && chat.chatId.startsWith("c2c:")) {
      if (previous && previous.key !== key) throw new Error("Invalid private QQ route");
      preferences = readQQPreferences(previous?.preferences);
      resetAtMs = rotation?.sentAtMs ?? previous?.resetAtMs;
      if (rotation) {
        if (!rotation.active()) throw new Error("Private QQ request cancelled");
        preferences = updateQQPreferences(preferences, rotation.reset, rotation.sentAtMs);
        if (!preferences) throw new Error("Stale private QQ request");
      }
    } else if (isolation?.eraseRetained && chat.chatId.startsWith("c2c:")) {
      resetAtMs = rotation?.sentAtMs ?? previous?.resetAtMs;
      if (rotation) {
        if (!rotation.active()) throw new Error("Private QQ request cancelled");
        // Clear and detach the suspended trace in one write before publishing
        // the new ordinary route. Never copy retained fields to that route.
        const dormant = qqPrivateRouteKey(chat, initial.boundAt, agentFor(parent));
        const saved = conversations.get("qq", chat.accountId, dormant);
        if (saved) {
          if (saved.key !== dormant) throw new Error("Invalid private QQ route");
          const retained = updateQQPreferences(
            readQQPreferences(saved.preferences),
            rotation.reset,
            rotation.sentAtMs,
          );
          if (!retained) throw new Error("Stale private QQ request");
          conversations.put("qq", chat.accountId, dormant, {
            key: dormant,
            resetAtMs,
            preferences: retained,
          });
        }
      }
    }
    conversations.put("qq", chat.accountId, key, {
      sessionId,
      createdAt: child.createdAt,
      key,
      ...(preferences && { preferences }),
      ...(resetAtMs !== undefined && { resetAtMs }),
    });
    return sessionId;
  }

  return async (chat, action) => {
    const start = action && "childId" in action ? action : undefined;
    const rotation = action && "reset" in action ? action : undefined;
    if (!/^(?:c2c|group):\S+$/.test(chat.chatId)) throw new Error("Invalid QQ chat identity");
    // The socket's lifetime, not a replacement binding found after an await,
    // determines which conversation we are allowed to look up.
    const initial = isolation ?? owner(chat);
    const { parent, boundAt } = initial;
    // Conversation storage is shared by every saved binding for the same bot.
    // Include the binding's lifetime, and keep openids out of titles and keys.
    const direct = chat.chatId.startsWith("c2c:");
    const personal = isolation?.privatePreferences && direct;
    if (
      rotation &&
      !personal &&
      !(direct && isolation?.eraseRetained && rotation.reset !== "session")
    )
      throw new Error("Private QQ preferences are disabled");
    const key = personal
      ? qqPrivateRouteKey(chat, boundAt, agentFor(parent))
      : qqOrdinaryRouteKey(chat, boundAt, agentFor(parent));
    // A queued task may only use its original route. Never join a new
    // allocation or repair a missing route on its behalf.
    const pending = opening.get(key);
    if (pending && rotation) throw new Error("Private QQ Session is opening");
    if (!start && pending) return pending;
    const state = conversations.get("qq", chat.accountId, key);
    const child =
      state?.key === key && typeof state.sessionId === "string"
        ? sessions.findById(state.sessionId)
        : null;
    if (rotation && child) checkChild(parent, child);
    if (!rotation && child && child.createdAt === state?.createdAt) {
      if (start && child.sessionId !== start.childId)
        throw new Error("QQ chat no longer routes to the queued Session");
      if (isolation) {
        const expected = { ...child };
        await isolation.checkMemory();
        if (start) {
          const current = conversations.get("qq", chat.accountId, key);
          if (
            current?.key !== key ||
            current.sessionId !== expected.sessionId ||
            current.createdAt !== expected.createdAt
          )
            throw new Error("QQ chat route changed before task start");
        }
        return recheck(chat, initial, expected).sessionId;
      }
      checkChild(parent, child);
      return child.sessionId;
    }
    if (start) throw new Error("QQ chat Session is no longer available");
    // A deleted Session has no row. Replace just its mapping on the next message.
    const work = open(chat, key, initial, state, rotation);
    opening.set(key, work);
    try {
      return await work;
    } finally {
      opening.delete(key);
    }
  };
}
