import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MessagingBridgeDeps } from "@prismshadow/penguin-library-messaging/bridge";
import { createQQSessionResolver } from "./qq-sessions.js";

type Deps = Parameters<typeof createQQSessionResolver>[0] & {
  root: string;
  memoryDisabled(projectId: string, agentId: string): Promise<boolean>;
};

type Hours = [number, number];

interface QQSettings {
  projectId: string;
  sessionId: string;
  agentId: string;
  quietMs: number;
  groupHours: Hours | Hours[];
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

function valid(s: Partial<QQSettings>) {
  return (
    !!s &&
    [s.projectId, s.sessionId, s.agentId].every((v) => typeof v === "string" && v.trim()) &&
    integer(s.quietMs, 0, 5000) &&
    integer(s.dailyTurns, 0, 10000) &&
    (s.allowMentionsOutsideHours === undefined ||
      typeof s.allowMentionsOutsideHours === "boolean") &&
    (interval(s.groupHours) ||
      (Array.isArray(s.groupHours) &&
        s.groupHours.length > 0 &&
        s.groupHours.length <= 24 &&
        s.groupHours.every(interval)))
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
    const resolve = createQQSessionResolver(
      { ...deps, agentId },
      {
        boundAt: createdAt,
        parent: { ...parent },
        async checkMemory() {
          if ((await deps.memoryDisabled(opt.projectId, agentId)) !== true)
            throw new Error(
              "Disable shared User Memory on the dedicated QQ Agent before resuming.",
            );
        },
      },
    );
    const intervals = interval(opt.groupHours) ? [opt.groupHours] : opt.groupHours;
    deps.conversations.put("qq", accountId, marker, { boundAt: createdAt });
    // Mainland China local days. Store a pair of aggregate counters per binding,
    // with no message text, member identifier or credential. Reserve synchronously
    // before allocating a Session. Failed attempts also consume a turn.
    const local = () => new Date(deps.now() + 8 * 3_600_000);
    const key = "usage:v1:" + sessionId;
    return {
      replay: createQQReplay(deps.conversations, accountId, sessionId, createdAt),
      quietMs: opt.quietMs,
      resolve(chatId) {
        return resolve({ sessionId, accountId, chatId });
      },
      groupOpen(mentioned, _chatId, sentAtMs, stop) {
        if (stop || (opt.allowMentionsOutsideHours && mentioned === true)) return true;
        const open = (at: number) => {
          const hour = new Date(at + 8 * 3_600_000).getUTCHours();
          return intervals.some(([a, b]) =>
            a <= b ? a <= hour && hour < b : a <= hour || hour < b,
          );
        };
        const now = deps.now();
        // A reconnect after opening must not import the previous quiet period.
        return open(now) && (sentAtMs === undefined || open(Math.min(now, sentAtMs)));
      },
      reserve(direct) {
        const date = local().toISOString().slice(0, 10);
        const prev = deps.conversations.get("qq", accountId, key);
        const same = prev?.date === date;
        const dm = same ? prev.dm : 0;
        const group = same ? prev.group : 0;
        if (!integer(dm, 0, 10000) || !integer(group, 0, 10000) || dm + group >= opt.dailyTurns)
          return false;
        deps.conversations.put("qq", accountId, key, {
          date,
          dm: dm + Number(direct),
          group: group + Number(!direct),
        });
        return true;
      },
    };
  };
}
