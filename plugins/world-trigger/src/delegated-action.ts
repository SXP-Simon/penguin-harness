import type { Runner } from "./dispatch.js";
import { check, digest, identifier } from "./delivery.js";
export type DelegatedAction = Parameters<
  NonNullable<Parameters<Runner>[0]["approveDelegatedAction"]>
>[0];

export function delegatedAction(value: unknown): DelegatedAction {
  const v = value as Record<string, unknown>;
  check(v && typeof v.event === "string" && /^[a-f0-9]{64}$/.test(v.event), "denied");
  const event = v.event;
  const count = Object.keys(v).length;
  if (v.op === "bindings" && count === 2) return { op: "bindings", event };
  if (
    v.op === "propose" &&
    count === 4 &&
    (v.mode === "share" || v.mode === "split") &&
    Array.isArray(v.names) &&
    v.names.length >= 2 &&
    v.names.length <= 8
  ) {
    const names = Array.from(v.names, identifier);
    check(new Set(names).size === names.length, "denied");
    return { op: "propose", event, mode: v.mode, names };
  }
  if (
    v.op === "report" &&
    count === 3 &&
    typeof v.text === "string" &&
    v.text &&
    v.text.length <= 4000 &&
    v.text.trim() === v.text &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Surrogate}]/u.test(v.text)
  )
    return { op: "report", event, text: v.text };
  if (
    v.op === "send" &&
    count === 3 &&
    typeof v.artifactId === "string" &&
    v.artifactId.length >= 24
  )
    return { op: "send", event, artifactId: identifier(v.artifactId) };
  throw Error("denied");
}

// Native approval attests to an exact call, not a reusable tool name. Burn
// even a mismatched grant on use. A later policy revision never renews it.
export class Permissions {
  private readonly grants = new Map<string, { body: string; from: number; used: boolean }>();
  approve(action: DelegatedAction, now: number) {
    const a = delegatedAction(action);
    if (this.grants.has(a.op)) return false;
    this.grants.set(a.op, { body: digest([a]), from: now, used: false });
    return true;
  }
  take(action: DelegatedAction, now: number) {
    const a = delegatedAction(action);
    const grant = this.grants.get(a.op);
    check(grant && !grant.used, "denied");
    grant.used = true;
    check(now >= grant.from && now - grant.from < 10000 && grant.body === digest([a]), "denied");
  }
}

// The platform checks sender and provenance. An upload still needs an
// affirmative request in this very message. Neither model text, transcript,
// a quotation nor a mention of "report" in an arbitrary prompt is consent.
export function reportRequest(text: string) {
  const line = text.trim().replace(/[ \t]/g, "");
  if (/^(?:请)?(?:把|将)已批准的文件发(?:送)?到本群[。！!]?$/.test(line))
    return { type: "owner" as const, send: true };
  const m =
    /^(?:请)?(?:帮我)?(?:总结(?:一下)?(?:今天|本群|今天本群)的讨论[，,])?(?:请)?(?:生成|做|写)(?:一份|一个)?(?:今天的|本群|测试|会议|工作|项目)?(PDF|TXT|文本)?(报告|总结)?((?:并|然后|，|,)?发(?:送)?到(?:本群|当前群|群里))?[。！!]?$/i.exec(
      line,
    );
  if (!m || !(m[2] || m[1]?.toLowerCase() === "pdf")) return;
  return {
    type: m[1]?.toLowerCase() === "pdf" ? ("pdf" as const) : ("txt" as const),
    send: !!m[3],
  };
}
