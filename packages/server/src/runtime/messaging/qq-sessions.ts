import { createHash } from "node:crypto";
import type {
  MessagingBindings,
  MessagingConversations,
} from "@prismshadow/penguin-library-messaging";
import type { SessionServiceIface } from "@prismshadow/penguin-library-platform/session-manager";
import type { SessionIndex } from "@prismshadow/penguin-library-session";
import type { SessionRow } from "@prismshadow/penguin-library-session/repos/sessions";

interface QQSessionDeps {
  sessions: Pick<SessionIndex, "findById" | "updateTitleIfNull">;
  service: {
    createSession(
      args: Parameters<SessionServiceIface["createSession"]>[0],
    ): Promise<{ sessionId: string }>;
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

// A first message allocates a runtime, a workspace and a sidebar row. Charge attempts
// before opening the runtime, so parallel requests cannot race through the limit.
const CREATIONS_PER_MINUTE = 12;

/** One gateway on the binding Session, one independent user Session per QQ chat. */
export function createQQSessionResolver(deps: QQSessionDeps): (args: QQChat) => Promise<string> {
  const { sessions, service, bindings, conversations } = deps;
  const agentFor = (parent: SessionRow) => deps.agentId?.trim() || parent.agentId;
  const opening = new Map<string, Promise<string>>();
  const attempts = new Map<string, number[]>();

  function owner({ sessionId, accountId }: QQChat) {
    const binding = bindings.findEnabled(sessionId);
    const parent = sessions.findById(sessionId);
    if (!parent || binding?.channel !== "qq" || binding.accountId !== accountId) {
      throw new Error("QQ binding is no longer active for this Session");
    }
    return { parent, boundAt: binding.createdAt };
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
  }

  async function open(chat: QQChat, key: string, parent: SessionRow, boundAt: string) {
    const now = deps.now();
    const recent = (attempts.get(chat.accountId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= CREATIONS_PER_MINUTE) {
      throw new Error("Too many new QQ chat Sessions. Try again in a minute.");
    }
    attempts.set(chat.accountId, [...recent, now]);

    // Omit workspace so core allocates a fresh temporary directory. This isolates
    // the Trace, scratchpad and files. User Memory remains an Agent-wide setting.
    const { sessionId } = await service.createSession({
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
    const current = owner(chat);
    const child = sessions.findById(sessionId);
    if (!child || current.boundAt !== boundAt || current.parent.createdAt !== parent.createdAt) {
      throw new Error("QQ binding or Session changed during creation");
    }
    checkChild(current.parent, child);
    const kind = chat.chatId.startsWith("group:") ? "群聊" : "私聊";
    sessions.updateTitleIfNull(sessionId, `QQ ${kind} · ${key.slice(-10)}`);
    conversations.put("qq", chat.accountId, key, { sessionId, createdAt: child.createdAt, key });
    return sessionId;
  }

  return async (chat) => {
    if (!/^(?:c2c|group):\S+$/.test(chat.chatId)) throw new Error("Invalid QQ chat identity");
    const { parent, boundAt } = owner(chat);
    // Conversation storage is shared by every saved binding for the same bot.
    // Include the binding's lifetime, and keep openids out of titles and keys.
    const hash = createHash("sha256")
      .update(
        JSON.stringify([chat.accountId, chat.sessionId, boundAt, agentFor(parent), chat.chatId]),
      )
      .digest("hex");
    const key = `session:v1:${hash}`;
    const pending = opening.get(key);
    if (pending) return pending;
    const state = conversations.get("qq", chat.accountId, key);
    if (state?.key === key && typeof state.sessionId === "string") {
      const child = sessions.findById(state.sessionId);
      // A deleted Session has no row. Replace just its mapping on the next message.
      if (child && state.createdAt === child.createdAt) {
        checkChild(parent, child);
        return child.sessionId;
      }
    }
    const work = open(chat, key, parent, boundAt);
    opening.set(key, work);
    try {
      return await work;
    } finally {
      opening.delete(key);
    }
  };
}
