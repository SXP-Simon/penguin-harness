import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MessagingBridgeDeps } from "@prismshadow/penguin-library-messaging/bridge";
import {
  createQQSessionResolver,
  qqSessionDigest,
  qqPrivateRouteKey,
  qqOrdinaryRouteKey,
} from "./qq-sessions.js";
import {
  parseQQChange,
  parseQQReset,
  qqPreferenceLookup,
  qqPreferenceNote,
  readQQPreferences,
  updateQQPreferences,
} from "./qq-preferences.js";

type Deps = Parameters<typeof createQQSessionResolver>[0] & {
  root: string;
  memoryDisabled(projectId: string, agentId: string): Promise<boolean>;
};

type Hours = [number, number];
type Schedule = Hours | Hours[];

interface QQGroupRule {
  dailyTurns?: number;
  groupHours?: Schedule;
  restHours?: Schedule;
  allowMentionsOutsideHours?: boolean;
}

interface QQSettings {
  projectId: string;
  sessionId: string;
  agentId: string;
  privatePreferences?: boolean;
  quietMs: number;
  groupHours: Schedule;
  restHours?: Schedule;
  groupRules?: Record<string, QQGroupRule>;
  allowMentionsOutsideHours?: boolean;
  dailyTurns: number;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function interval(hours: unknown): hours is Hours {
  return (
    Array.isArray(hours) &&
    hours.length === 2 &&
    integer(hours[0], 0, 23) &&
    integer(hours[1], 0, 24)
  );
}

function schedule(value: unknown): value is Schedule {
  return (
    interval(value) ||
    (Array.isArray(value) && value.length > 0 && value.length <= 24 && value.every(interval))
  );
}

function contains(hours: Schedule | undefined, hour: number) {
  if (!hours) return false;
  return (interval(hours) ? [hours] : hours).some(([a, b]) =>
    a <= b ? a <= hour && hour < b : a <= hour || hour < b,
  );
}

function validRule(rule: QQGroupRule) {
  return (
    !!rule &&
    typeof rule === "object" &&
    !Array.isArray(rule) &&
    Object.keys(rule).every((key) =>
      ["groupHours", "restHours", "allowMentionsOutsideHours", "dailyTurns"].includes(key),
    ) &&
    (rule.dailyTurns === undefined || integer(rule.dailyTurns, 0, 10000)) &&
    (rule.groupHours === undefined || schedule(rule.groupHours)) &&
    (rule.restHours === undefined || schedule(rule.restHours)) &&
    (rule.allowMentionsOutsideHours === undefined ||
      typeof rule.allowMentionsOutsideHours === "boolean")
  );
}

function validCounts(counts: unknown): counts is Record<string, number> {
  return (
    !!counts &&
    typeof counts === "object" &&
    !Array.isArray(counts) &&
    Object.entries(counts).every(([key, n]) => /^[a-f0-9]{10}$/.test(key) && integer(n, 0, 10000))
  );
}

function valid(s: Partial<QQSettings>) {
  return (
    !!s &&
    [s.projectId, s.sessionId, s.agentId].every((v) => typeof v === "string" && v.trim()) &&
    (s.privatePreferences === undefined || typeof s.privatePreferences === "boolean") &&
    integer(s.quietMs, 0, 5000) &&
    integer(s.dailyTurns, 0, 10000) &&
    (s.allowMentionsOutsideHours === undefined ||
      typeof s.allowMentionsOutsideHours === "boolean") &&
    schedule(s.groupHours) &&
    (s.restHours === undefined || schedule(s.restHours)) &&
    (s.groupRules === undefined ||
      (!!s.groupRules &&
        typeof s.groupRules === "object" &&
        !Array.isArray(s.groupRules) &&
        Object.entries(s.groupRules).every(
          ([id, rule]) => /^[a-f0-9]{10}$/.test(id) && validRule(rule),
        )))
  );
}

// A binding-wide ring of digests. QQ reply refs already scope a gateway id
// by direct/group and chat. Retain no payload, reply credentials or raw openid.
// This is admission deduplication, not a durable outbox or a delivery receipt.
const QQ_REPLAY_LIMIT = 512;
export function createQQReplay(
  conversations: Deps["conversations"],
  accountId: string,
  sessionId: string,
  boundAt: string,
) {
  const key = "replay:v1:" + sessionId;
  const saved = conversations.get("qq", accountId, key);
  const previous = saved?.boundAt === boundAt ? saved.digests : [];
  if (
    !Array.isArray(previous) ||
    previous.length > QQ_REPLAY_LIMIT ||
    !previous.every((x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x))
  )
    throw new Error("Invalid QQ replay history");
  const seen = new Set<string>(previous);
  const digest = (ref: string) =>
    createHash("sha256")
      .update(JSON.stringify([accountId, sessionId, boundAt, ref]))
      .digest("hex");
  return {
    has(ref: string) {
      return seen.has(digest(ref));
    },
    record(refs: string[]) {
      let changed = false;
      for (const ref of refs) {
        if (!ref) continue;
        const id = digest(ref);
        if (seen.has(id)) continue;
        seen.add(id);
        changed = true;
        if (seen.size > QQ_REPLAY_LIMIT) seen.delete(seen.values().next().value!);
      }
      if (changed) conversations.put("qq", accountId, key, { boundAt, digests: [...seen] });
    },
  };
}

// The policy applies only to opted-in QQ bindings. A malformed file must never
// downgrade isolation silently. Other channels keep working even on parse errors.
export function createQQPolicy(deps: Deps): NonNullable<MessagingBridgeDeps["qqPolicy"]> {
  return ({ sessionId, accountId, createdAt }) => {
    // Loss of an opted-in binding's file (including a missing entry) must not
    // turn mixed external traffic into tasks on the operator's parent Session.
    const marker = "isolation:v1:" + sessionId;
    const noPolicy = () => {
      const previous = deps.conversations.get("qq", accountId, marker);
      if (previous && previous.boundAt === createdAt)
        throw new Error(
          "Missing qqbot.json rule for an isolated QQ binding. Restore it or bind again.",
        );
      return undefined;
    };
    let settings: QQSettings[];
    try {
      const json = readFileSync(join(deps.root, "qqbot.json"), "utf8").replace(/^\uFEFF/, "");
      settings = JSON.parse(json);
      if (
        !Array.isArray(settings) ||
        !settings.every(valid) ||
        new Set(settings.map((s) => s.sessionId)).size !== settings.length
      )
        throw new Error();
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return noPolicy();
      throw new Error("Cannot read qqbot.json. Fix the QQ isolation policy before reconnecting.");
    }
    const opt = settings.find((s) => s.sessionId === sessionId);
    if (!opt) return noPolicy();
    const parent = deps.sessions.findById(sessionId);
    const agentId = opt.agentId.trim();
    if (!parent || parent.projectId !== opt.projectId || parent.agentId === agentId)
      throw new Error("QQ policy requires a dedicated Agent in the same Project");
    const history = deps.conversations.get("qq", accountId, marker);
    const enabled = opt.privatePreferences === true;
    const same = history?.boundAt === createdAt;
    const guardDM = enabled || (same && history.dmSince !== undefined);
    let connected = true;
    const resolve = createQQSessionResolver(
      { ...deps, agentId },
      {
        boundAt: createdAt,
        parent: { ...parent },
        privatePreferences: enabled,
        eraseRetained: guardDM && !enabled,
        async checkMemory() {
          if ((await deps.memoryDisabled(opt.projectId, agentId)) !== true)
            throw new Error(
              "Disable shared User Memory on the dedicated QQ Agent before resuming.",
            );
          if (!connected) throw new Error("QQ connection closed during admission");
        },
      },
    );
    // Both launch callbacks run after the final binding, Agent memory and
    // child checks. Never trust a replacement route or a group.
    const privateRoute = (chatId: string, childId: string) => {
      const chat = { sessionId, accountId, chatId };
      const key = qqPrivateRouteKey(chat, createdAt, agentId);
      const binding = deps.bindings.findEnabled(sessionId);
      const child = deps.sessions.findById(childId);
      if (
        binding?.channel !== "qq" ||
        binding.accountId !== accountId ||
        binding.createdAt !== createdAt ||
        !child ||
        child.agentId !== agentId ||
        child.projectId !== opt.projectId
      )
        throw new Error("Inactive private QQ binding");
      const state = deps.conversations.get("qq", accountId, key);
      if (state?.key !== key || state.sessionId !== childId || state.createdAt !== child.createdAt)
        throw new Error("Private QQ route changed");
      return { key, state, prefs: readQQPreferences(state.preferences) };
    };
    const privatePolicy = {
      privateBatchContext(chatId: string, childId: string, lines: readonly string[]) {
        // Never treat a fragment as a committed change or an instruction to
        // disclose the old value. Only ordinary questions can use this path.
        if (lines.some((text) => parseQQReset(text) || parseQQChange(text))) return;
        const { prefs } = privateRoute(chatId, childId);
        return qqPreferenceNote(prefs, lines.join("\n"));
      },
      privateContext(chatId: string, childId: string, text: string, sentAtMs?: number) {
        const { key, state, prefs } = privateRoute(chatId, childId);
        const update = parseQQChange(text);
        if (!update) {
          const notice = qqPreferenceLookup(prefs, text);
          return notice ? { notice } : qqPreferenceNote(prefs, text);
        }
        const next =
          sentAtMs === undefined ? undefined : updateQQPreferences(prefs, update, sentAtMs);
        if (!next) return { notice: "这条偏好未保存，消息可能过期或已达到保存上限。" };
        deps.conversations.put("qq", accountId, key, { ...state, preferences: next });
        // Only the committed change is acknowledged. Do not echo any other
        // profile field, earlier value or raw user message in this receipt.
        return {
          notice:
            "name" in update
              ? `好，以后私聊就叫你${update.name}，换个会话也记得。`
              : `这条忌口记下了，以后私聊推荐吃的会避开${update.avoid}。`,
        };
      },
      isErase(text: string) {
        const cmd = parseQQReset(text);
        return cmd !== undefined && cmd !== "session";
      },
      async privateCommand(
        chatId: string,
        text: string,
        sentAtMs: number | undefined,
        active: () => boolean,
        capped?: { pending: boolean },
      ) {
        const reset = parseQQReset(text);
        if (!reset || !chatId.startsWith("c2c:") || (!enabled && reset === "session")) return;
        const chat = { sessionId, accountId, chatId };
        // Never allocate an empty route for a stranger or repeatedly switch
        // sessions after the daily limit. A still queued write can be revoked
        // by the same sender even when no value has yet reached the store.
        if (capped) {
          if (reset === "session") return;
          const key = qqPrivateRouteKey(chat, createdAt, agentId);
          const state = deps.conversations.get("qq", accountId, key);
          // A partial erase while paused detaches the Session. Its remaining
          // field can still be erased even before the next opted-in message.
          if (state?.key !== key) return;
          const prefs = readQQPreferences(state.preferences);
          if (
            !state.sessionId &&
            (prefs?.clearedAt === undefined || state.resetAtMs !== prefs.clearedAt)
          )
            return;
          const name = reset !== "food" && !!prefs?.name;
          const food = reset !== "name" && !!prefs?.avoid?.length;
          if (!name && !food && !(enabled && state.sessionId && capped.pending)) return;
        }
        try {
          if (sentAtMs === undefined) throw new Error("Unknown QQ command time");
          const id = await resolve(chat, { reset, sentAtMs, active });
          const notice =
            reset === "session"
              ? "已开启新会话，保留本次绑定的私聊偏好。"
              : "已清除" +
                { name: "称呼", food: "忌口", all: "私聊偏好" }[reset] +
                "并开启新会话。历史聊天记录仍保留。";
          return { sessionId: id, notice, rotated: true };
        } catch (err) {
          if (!active()) throw err;
          // Do not let a failed local command turn into a model claim of success.
          return {
            sessionId: await resolve(chat),
            notice: "本次操作未完成，请稍后重试。",
            rotated: false,
          };
        }
      },
    };
    const groupLabel = (chatId: string) =>
      qqSessionDigest({ sessionId, accountId, chatId }, createdAt, agentId).slice(-10);
    // Keep a time boundary across ordinary reconnects so genuine pending
    // events still qualify. Groups never consult a private route.
    const mode = createHash("sha256")
      .update(JSON.stringify([agentId, enabled]))
      .digest("hex");
    const dmSince =
      same && history.mode === mode && integer(history.dmSince, 0, Number.MAX_SAFE_INTEGER)
        ? history.dmSince
        : deps.now();
    deps.conversations.put("qq", accountId, marker, {
      boundAt: createdAt,
      ...(guardDM && { mode, dmSince }),
    });
    function privateOpen(chatId: string, sentAtMs?: number) {
      if (!connected || !integer(sentAtMs, dmSince, Number.MAX_SAFE_INTEGER)) return false;
      const route = enabled ? qqPrivateRouteKey : qqOrdinaryRouteKey;
      const key = route({ sessionId, accountId, chatId }, createdAt, agentId);
      const state = deps.conversations.get("qq", accountId, key);
      if (!state) return true;
      if (state.key !== key) return false;
      // QQ may deliver whole-second timestamps. When ordering a message
      // against a private reset is ambiguous, never carry that text forward.
      const at = state.resetAtMs;
      return at === undefined || (integer(at, 0, Number.MAX_SAFE_INTEGER) && sentAtMs > at);
    }
    // Mainland China local days. Only explicitly capped groups need an extra counter,
    // with no message text, member identifier or credential. Reserve synchronously
    // before allocating a Session. Failed attempts also consume a turn.
    const local = () => new Date(deps.now() + 8 * 3_600_000);
    const key = "usage:v1:" + sessionId;
    return {
      replay: createQQReplay(deps.conversations, accountId, sessionId, createdAt),
      ...(enabled && {
        privateContext: privatePolicy.privateContext,
        privateBatchContext: privatePolicy.privateBatchContext,
      }),
      ...(guardDM && {
        privateOpen,
        isErase: privatePolicy.isErase,
        privateCommand: privatePolicy.privateCommand,
      }),
      close() {
        connected = false;
      },
      quietMs: opt.quietMs,
      resolve(chatId) {
        return resolve({ sessionId, accountId, chatId });
      },
      async checkStart(chatId: string, childId: string): Promise<void> {
        await resolve({ sessionId, accountId, chatId }, { childId });
      },
      groupOpen(mentioned, chatId, sentAtMs, stop) {
        const rule = chatId ? opt.groupRules?.[groupLabel(chatId)] : undefined;
        const exceptions = rule?.allowMentionsOutsideHours ?? opt.allowMentionsOutsideHours;
        const open = (at: number) => {
          const hour = new Date(at + 8 * 3_600_000).getUTCHours();
          // Hard rest applies even to mentions and stop commands. A group can
          // add rest periods, never override binding-wide rest.
          if (contains(opt.restHours, hour) || contains(rule?.restHours, hour)) return false;
          return (
            !!stop ||
            (!!exceptions && mentioned === true) ||
            contains(rule?.groupHours ?? opt.groupHours, hour)
          );
        };
        const now = deps.now();
        // A reconnect after opening must not import the previous quiet period.
        return open(now) && (sentAtMs === undefined || open(Math.min(now, sentAtMs)));
      },
      reserve(direct, chatId) {
        const date = local().toISOString().slice(0, 10);
        const prev = deps.conversations.get("qq", accountId, key);
        const same = prev?.date === date;
        const dm = same ? prev.dm : 0;
        const group = same ? prev.group : 0;
        if (!integer(dm, 0, 10000) || !integer(group, 0, 10000) || dm + group >= opt.dailyTurns)
          return false;
        const counts = same && prev.groupCounts !== undefined ? prev.groupCounts : {};
        if (!validCounts(counts)) return false;
        const label = !direct && chatId && opt.groupRules ? groupLabel(chatId) : undefined;
        const limit = label ? opt.groupRules?.[label]?.dailyTurns : undefined;
        if (label && limit !== undefined && (counts[label] ?? 0) >= limit) return false;
        const updated =
          label && limit !== undefined ? { ...counts, [label]: (counts[label] ?? 0) + 1 } : counts;
        // A rejected group must not use a slot from private or other chats.
        deps.conversations.put("qq", accountId, key, {
          date,
          ...(Object.keys(updated).length && { groupCounts: updated }),
          dm: dm + Number(direct),
          group: group + Number(!direct),
        });
        return true;
      },
    };
  };
}
