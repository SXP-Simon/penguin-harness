import type { Runner } from "./dispatch.js";
import { check, digest } from "./delivery.js";

export type CurrentAction = Parameters<
  NonNullable<Parameters<Runner>[0]["approveCurrentAction"]>
>[0];

export function actionOf(value: unknown): CurrentAction {
  const v = value as Record<string, unknown>;
  check(v && typeof v.event === "string" && /^[a-f0-9]{64}$/.test(v.event), "denied");
  const event = v.event;
  const size = Object.keys(v).length;
  if (v.op === "inspect" && size === 2) return { op: "inspect", event };
  const text = v.text;
  check(
    v.op === "reply" &&
      size === 3 &&
      typeof text === "string" &&
      text.length >= 1 &&
      text.length <= 1500 &&
      text.trim() === text &&
      !text.includes("\0"),
    "denied",
  );
  return { op: "reply", event, text };
}

// One read and at most one mutation per Task. Bind the exact bytes of the
// approved message without keeping another copy of the conversation.
export class CurrentGrants {
  private readUntil?: number;
  private mutation?: { kind: "rotate" | "reply"; until: number; body?: string };
  get replying() {
    return this.mutation?.kind === "reply";
  }
  approve(action: CurrentAction | { op: "rotate" }, now: number) {
    if (this.mutation) return false;
    if (action.op === "inspect") {
      if (this.readUntil !== undefined) return false;
      this.readUntil = now + 10000;
    } else {
      this.mutation = {
        kind: action.op,
        until: now + 10000,
        ...(action.op === "reply" ? { body: digest([action.text]) } : {}),
      };
    }
    return true;
  }
  take(action: CurrentAction | { op: "rotate" }, now: number) {
    if (action.op === "inspect") {
      check(!this.mutation && this.readUntil !== undefined && this.readUntil > now, "denied");
      this.readUntil = 0;
    } else {
      const permit = this.mutation;
      check(
        permit &&
          permit.kind === action.op &&
          permit.until > now &&
          (action.op !== "reply" || digest([action.text]) === permit.body),
        "denied",
      );
      permit.until = 0;
    }
  }
}
