/**
 * Tests for the Symmetric Inbound & Outbound Hook Filter Engine (`src/world/hook-filters.ts`).
 *
 * Covers:
 * 1. Real external Node script: 30% probability group trigger (mention always dispatch,
 *    non-mention probabilistic drop/dispatch — deterministic env test + genuine Math.random smoke)
 * 2. Debounce batching (`defer` -> merged `dispatch`)
 * 3. Real external Node outbound redaction script (`10.0.1.24` -> `[REDACTED_IP]` via `textOverride`)
 * 4. Real external Node outbound draft suppression script (`[INTERNAL_DRAFT]` -> `drop`)
 * 5. Real external Node outbound timeout / crash / invalid JSON -> strict fail-closed `drop`
 *    (never leaks raw text, plus explicit `onError: "send"` opt-in)
 * 6. Zero-secret child process environment (`sanitizeFilterChildEnv` + live child script assertion:
 *    ZERO BOT_TOKEN / API_KEY / SECRET / PEM / PASSWORD / COOKIE / AUTH / CREDENTIAL keys!)
 * 7. Wildcard (`*` / `telegram/*`) + Binding-attached (`bindingName` / `inboundFilter` / `outboundFilter`)
 *    chaining order, `textOverride` & `markdown` propagation, and immediate short-circuiting.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compilePersistedInboundRule,
  compilePersistedOutboundRule,
  createDebounceInboundFilter,
  evaluateInboundFilterChain,
  evaluateOutboundFilterChain,
  executeExternalHookScript,
  matchesFilterScope,
  sanitizeFilterChildEnv,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldOutboundFilterContext,
} from "../src/world/hook-filters.js";

const tempDirs: string[] = [];

function makeTempScript(filename: string, code: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "world-hook-filter-test-"));
  tempDirs.push(dir);
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, code, "utf8");
  return fullPath;
}

function makeInboundCtx(overrides?: Partial<WorldInboundFilterContext>): WorldInboundFilterContext {
  return {
    platform: "telegram",
    botId: "tg-main",
    scopeKey: "telegram/tg-main/group/-100123456",
    chatKind: "group",
    chatLabel: "研发讨论群",
    eventId: "ev-1",
    senderId: "u-1001",
    senderName: "Alice",
    text: "大家好，今天聊什么？",
    mentioned: false,
    timestampMs: 1_700_000_000_000,
    recentMessages: [],
    ...overrides,
  };
}

function makeOutboundCtx(overrides?: Partial<WorldOutboundFilterContext>): WorldOutboundFilterContext {
  return {
    direction: "outbound",
    source: "inbound_reply",
    bindingName: "tg-eng-group",
    scopeKey: "telegram/tg-main/group/-100123456",
    platform: "telegram",
    sessionId: "sess-1",
    origin: {
      scopeKey: "telegram/tg-main/group/-100123456",
      chatId: "-100123456",
      replyToMessageId: "ev-1",
      senderId: "u-1001",
    },
    text: "部署完成，内网地址为 10.0.1.24。",
    markdown: true,
    ...overrides,
  };
}

function makeRule(overrides: Partial<WorldHookFilterRule> & { name: string }): WorldHookFilterRule {
  const now = new Date().toISOString();
  return {
    scopeKey: "*",
    direction: "inbound",
    kind: "command",
    config: {},
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient lock
    }
  }
});

describe("world/hook-filters symmetric inbound & outbound filter engine", () => {
  it(
    "1. Real external Node script: 30% probability group trigger (mention always dispatch, non-mention deterministic & genuine Math.random smoke)",
    { timeout: 15_000 },
    async () => {
    const scriptPath = makeTempScript(
      "group-prob-30.mjs",
      `
      import fs from "node:fs";
      const raw = fs.readFileSync(0, "utf8");
      const evt = JSON.parse(raw);

      if (evt.mentioned) {
        process.stdout.write(JSON.stringify({ action: "dispatch", reason: "direct_mention" }));
        process.exit(0);
      }

      // Deterministic override via safe non-secret env var for exact threshold testing;
      // otherwise uses genuine Math.random() < 0.30.
      const forcedRoll = process.env.WORLD_TEST_ROLL !== undefined ? Number(process.env.WORLD_TEST_ROLL) : Math.random();
      if (forcedRoll < 0.3) {
        process.stdout.write(JSON.stringify({ action: "dispatch", reason: "prob_30_hit" }));
      } else {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "prob_30_miss" }));
      }
      `,
    );

    const rule = makeRule({
      name: "group-30-pct",
      direction: "inbound",
      scopeKey: "telegram/*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedInboundRule(rule);

    // Mentioned message ALWAYS dispatches regardless of roll
    const prevRoll = process.env.WORLD_TEST_ROLL;
    try {
      process.env.WORLD_TEST_ROLL = "0.99";
      const mentionDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: true, text: "@bot 帮我看下" }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(mentionDecision).toEqual({ action: "dispatch", reason: "direct_mention" });

      // Non-mention with roll = 0.29 (< 0.30) -> dispatch
      process.env.WORLD_TEST_ROLL = "0.29";
      const hitDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: false }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(hitDecision).toEqual({ action: "dispatch", reason: "prob_30_hit" });

      // Non-mention with roll = 0.31 (>= 0.30) -> drop
      process.env.WORLD_TEST_ROLL = "0.31";
      const missDecision = await evaluateInboundFilterChain({
        ctx: makeInboundCtx({ mentioned: false }),
        primary: { name: "tg-eng-group" },
        programmaticFilters: new Map(),
        persistedRules: [compiled],
      });
      expect(missDecision).toEqual({ action: "drop", reason: "prob_30_miss" });

      // Genuine Math.random() smoke test over 10 runs (2 batches of 5): every decision is valid drop or dispatch
      delete process.env.WORLD_TEST_ROLL;
      const results = [];
      for (let batch = 0; batch < 2; batch += 1) {
        const chunk = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            evaluateInboundFilterChain({
              ctx: makeInboundCtx({ eventId: `rand-${batch}-${i}`, mentioned: false }),
              primary: { name: "tg-eng-group" },
              programmaticFilters: new Map(),
              persistedRules: [compiled],
            }),
          ),
        );
        results.push(...chunk);
      }
      expect(results).toHaveLength(10);
      for (const r of results) {
        expect(["dispatch", "drop"]).toContain(r.action);
        if (r.action === "dispatch") {
          expect(r.reason).toBe("prob_30_hit");
        } else {
          expect(r.reason).toBe("prob_30_miss");
        }
      }
      // At 30% over 10 independent trials, P(all dispatch) = 0.3^10 < 6e-6
      expect(results.some((r) => r.action === "drop")).toBe(true);
    } finally {
      if (prevRoll === undefined) delete process.env.WORLD_TEST_ROLL;
      else process.env.WORLD_TEST_ROLL = prevRoll;
    }
    },
  );

  it("2. Debounce batching: defers rapid bursts then merges deferredMessages into a single dispatch textOverride", async () => {
    const debounce = createDebounceInboundFilter({ windowMs: 120, maxWaitMs: 600 });

    const d1 = await debounce(
      makeInboundCtx({
        eventId: "m1",
        text: "第一句",
      }),
    );
    expect(d1.action).toBe("defer");
    expect(d1.reason).toBe("debounce_wait");

    const d2 = await debounce(
      makeInboundCtx({
        eventId: "m2",
        text: "第二句",
        deferredMessages: [{ eventId: "m1", senderId: "u-1001", text: "第一句", timestampMs: 1 }],
      }),
    );
    expect(d2.action).toBe("defer");

    // Simulate timer wakeup carrying accumulated deferredMessages including the latest eventId ("m2")
    const flushed = await debounce(
      makeInboundCtx({
        eventId: "m2",
        text: "第二句",
        deferredMessages: [
          { eventId: "m1", senderId: "u-1001", text: "第一句", timestampMs: 1 },
          { eventId: "m2", senderId: "u-1001", text: "第二句", timestampMs: 2 },
        ],
      }),
    );
    expect(flushed).toEqual({
      action: "dispatch",
      textOverride: "第一句\n第二句",
      reason: "debounce_flushed",
    });
  });

  it("3. Real external Node outbound redaction script: rewrites internal IPs (`10.0.1.24` -> `[REDACTED_IP]`) via textOverride", async () => {
    const scriptPath = makeTempScript(
      "redact-ip.mjs",
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      const redacted = String(evt.text ?? "").replace(/\\b10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b/g, "[REDACTED_IP]");
      process.stdout.write(JSON.stringify({
        action: "send",
        textOverride: redacted,
        markdown: false,
        reason: "ip_redacted",
      }));
      `,
    );

    const rule = makeRule({
      name: "redact-internal-ip",
      direction: "outbound",
      scopeKey: "*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedOutboundRule(rule);

    const decision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "主节点 10.0.1.24 与备节点 10.0.2.88 已同步完成。" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });

    expect(decision).toEqual({
      action: "send",
      textOverride: "主节点 [REDACTED_IP] 与备节点 [REDACTED_IP] 已同步完成。",
      markdown: false,
      reason: "ip_redacted",
    });
  });

  it("4. Real external Node outbound draft suppression script: drops `[INTERNAL_DRAFT]` messages cleanly", async () => {
    const scriptPath = makeTempScript(
      "suppress-draft.mjs",
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      if (String(evt.text ?? "").includes("[INTERNAL_DRAFT]")) {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "internal_draft_blocked" }));
      } else {
        process.stdout.write(JSON.stringify({ action: "send", reason: "clean_outbound" }));
      }
      `,
    );

    const rule = makeRule({
      name: "draft-guard",
      direction: "outbound",
      scopeKey: "*",
      config: { command: process.execPath, args: [scriptPath], timeoutMs: 3000 },
    });
    const compiled = compilePersistedOutboundRule(rule);

    const dropped = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "[INTERNAL_DRAFT] 尚未评审的定价方案 9999 元" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });
    expect(dropped).toEqual({ action: "drop", reason: "internal_draft_blocked" });

    const allowed = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "已确认对外发布的正式公告。" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [compiled],
    });
    expect(allowed).toEqual({ action: "send", reason: "clean_outbound" });
  });

  it("5. Outbound strict fail-closed on timeout / crash / invalid JSON (never leaks raw text) + explicit onError=send opt-in", async () => {
    const activities: Array<{ kind: string; status: string; summary: string; detail?: string }> = [];
    const reportActivity = (entry: { kind: string; status: string; summary: string; detail?: string }) => {
      activities.push(entry);
    };

    const hangScript = makeTempScript("hang.mjs", "setTimeout(() => {}, 15000);");
    const crashScript = makeTempScript(
      "crash.mjs",
      'process.stderr.write("boom_crash"); process.exit(2);',
    );
    const badJsonScript = makeTempScript("bad-json.mjs", 'process.stdout.write("not valid json");');

    // 5a. Timeout -> fail-closed drop (clamped to min 500ms)
    const hangRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-timeout",
        direction: "outbound",
        config: { command: process.execPath, args: [hangScript], timeoutMs: 500 },
      }),
      reportActivity,
    );
    const timeoutDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "SUPER_SENSITIVE_RAW_TEXT" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [hangRule],
      reportActivity,
    });
    expect(timeoutDecision.action).toBe("drop");
    expect(timeoutDecision.reason).toContain("outbound_filter_error:out-timeout:timeout");
    expect(JSON.stringify(timeoutDecision)).not.toContain("SUPER_SENSITIVE_RAW_TEXT");

    // 5b. Crash (non-zero exit) -> fail-closed drop
    const crashRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-crash",
        direction: "outbound",
        config: { command: process.execPath, args: [crashScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const crashDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "NEVER_LEAK_ME" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [crashRule],
      reportActivity,
    });
    expect(crashDecision.action).toBe("drop");
    expect(crashDecision.reason).toContain("outbound_filter_error:out-crash:non_zero_exit");

    // 5c. Invalid JSON stdout -> fail-closed drop
    const badJsonRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-bad-json",
        direction: "outbound",
        config: { command: process.execPath, args: [badJsonScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const badJsonDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "NEVER_LEAK_JSON" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [badJsonRule],
      reportActivity,
    });
    expect(badJsonDecision.action).toBe("drop");
    expect(badJsonDecision.reason).toContain("outbound_filter_error:out-bad-json:invalid_json");

    // Verify activities logged warnings without leaking raw outbound text
    expect(activities.length).toBeGreaterThanOrEqual(3);
    for (const act of activities) {
      expect(act.status).toBe("warning");
      expect(act.summary).not.toContain("SUPER_SENSITIVE_RAW_TEXT");
      expect(act.detail ?? "").not.toContain("SUPER_SENSITIVE_RAW_TEXT");
    }

    // 5d. Explicit opt-in `onError: "send"` allows fallback send on crash
    const optInSendRule = compilePersistedOutboundRule(
      makeRule({
        name: "out-crash-opt-in",
        direction: "outbound",
        onError: "send",
        config: { command: process.execPath, args: [crashScript], timeoutMs: 2000 },
      }),
      reportActivity,
    );
    const optInDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "allowed fallback" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map(),
      persistedRules: [optInSendRule],
      reportActivity,
    });
    expect(optInDecision).toEqual({
      action: "send",
      reason: "outbound_filter_error_fallback:out-crash-opt-in",
    });
  });

  it("6. Zero-secret child environment: strips TOKEN / SECRET / KEY / PASSWORD / COOKIE / AUTH / CREDENTIAL / PEM from child process.env", async () => {
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WORLD_SAFE_FLAG: "hello-safe",
      TELEGRAM_BOT_TOKEN: "123456:AAFakeTelegramBotToken",
      OPENAI_API_KEY: "sk-fake-openai-key",
      FEISHU_APP_SECRET: "fake-feishu-secret",
      GITHUB_PRIVATE_PEM: ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
      SESSION_COOKIE: "sid=secret-cookie",
      DB_PASSWORD: "super-password",
      ADMIN_PASSWD: "super-passwd",
      OAUTH_AUTH_HEADER: "Bearer xyz",
      GOOGLE_CREDENTIAL_JSON: '{"private":true}',
    };

    // Unit check on sanitizeFilterChildEnv directly
    const sanitized = sanitizeFilterChildEnv(poisonedEnv);
    expect(sanitized.WORLD_SAFE_FLAG).toBe("hello-safe");
    for (const forbidden of [
      "TELEGRAM_BOT_TOKEN",
      "OPENAI_API_KEY",
      "FEISHU_APP_SECRET",
      "GITHUB_PRIVATE_PEM",
      "SESSION_COOKIE",
      "DB_PASSWORD",
      "ADMIN_PASSWD",
      "OAUTH_AUTH_HEADER",
      "GOOGLE_CREDENTIAL_JSON",
    ]) {
      expect(sanitized[forbidden]).toBeUndefined();
    }

    // Live spawned child script check: inspect actual process.env inside child process!
    const envAuditScript = makeTempScript(
      "env-audit.mjs",
      `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      const leaked = Object.keys(process.env).filter((k) =>
        /TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i.test(k)
      );
      process.stdout.write(JSON.stringify({
        action: leaked.length === 0 ? "send" : "drop",
        leaked,
        safeFlag: process.env.WORLD_SAFE_FLAG ?? null,
      }));
      `,
    );

    const execRes = await executeExternalHookScript({
      command: process.execPath,
      args: [envAuditScript],
      timeoutMs: 3000,
      payload: { probe: true },
      env: poisonedEnv,
    });
    expect(execRes.ok).toBe(true);
    if (execRes.ok) {
      expect(execRes.parsed.leaked).toEqual([]);
      expect(execRes.parsed.safeFlag).toBe("hello-safe");
      expect(execRes.parsed.action).toBe("send");
    }
  });

  it("7. Wildcard (`*` / `telegram/*`) + Binding-attached (`bindingName` / `inboundFilter` / `outboundFilter`) chaining order & short-circuiting", async () => {
    expect(matchesFilterScope("*", "telegram/tg-main/group/-1001")).toBe(true);
    expect(matchesFilterScope("telegram/*", "telegram/tg-main/group/-1001")).toBe(true);
    expect(matchesFilterScope("discord/*", "telegram/tg-main/group/-1001")).toBe(false);
    expect(matchesFilterScope("telegram/tg-main/group/-1001", "telegram/tg-main/group/-1001")).toBe(true);

    const callOrder: string[] = [];

    // 7a. Inbound chain: programmatic -> wildcard -> binding-attached (even if binding rule appears earlier in persisted array!)
    const bindingRule = {
      rule: makeRule({
        name: "binding-inbound-tag",
        direction: "inbound",
        bindingName: "tg-eng-group",
        scopeKey: "*",
      }),
      fn: (ctx: WorldInboundFilterContext) => {
        callOrder.push("inbound:binding");
        return { action: "dispatch" as const, textOverride: `${ctx.text} [B]`, reason: "binding_tagged" };
      },
    };
    const wildcardRule = {
      rule: makeRule({
        name: "wildcard-inbound-tag",
        direction: "inbound",
        scopeKey: "telegram/*",
      }),
      fn: (ctx: WorldInboundFilterContext) => {
        callOrder.push("inbound:wildcard");
        return { action: "dispatch" as const, textOverride: `${ctx.text} [W]` };
      },
    };
    const otherBindingRule = {
      rule: makeRule({
        name: "other-binding-drop",
        direction: "inbound",
        bindingName: "discord-other",
        scopeKey: "*",
      }),
      fn: () => {
        callOrder.push("inbound:other_binding_should_not_run");
        return { action: "drop" as const, reason: "wrong_binding" };
      },
    };

    const inDecision = await evaluateInboundFilterChain({
      ctx: makeInboundCtx({ text: "hello" }),
      primary: { name: "tg-eng-group" },
      programmaticFilters: new Map([
        [
          "prog-1",
          (ctx) => {
            callOrder.push("inbound:prog");
            return { action: "dispatch", textOverride: `${ctx.text} [P]` };
          },
        ],
      ]),
      // Deliberately place bindingRule BEFORE wildcardRule in the input array to prove ordering!
      persistedRules: [bindingRule, otherBindingRule, wildcardRule],
    });
    expect(callOrder).toEqual(["inbound:prog", "inbound:wildcard", "inbound:binding"]);
    expect(inDecision).toEqual({
      action: "dispatch",
      textOverride: "hello [P] [W] [B]",
      reason: "binding_tagged",
    });

    // 7b. Inbound short-circuit: wildcard drop prevents binding-attached rule from running
    const shortOrder: string[] = [];
    const inDrop = await evaluateInboundFilterChain({
      ctx: makeInboundCtx({ text: "spam" }),
      primary: { name: "tg-eng-group", inboundFilter: "attached-in" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({ name: "attached-in", direction: "inbound", scopeKey: "unmatched-scope" }),
          fn: () => {
            shortOrder.push("attached_should_not_run");
            return { action: "dispatch" };
          },
        },
        {
          rule: makeRule({ name: "global-spam-drop", direction: "inbound", scopeKey: "*" }),
          fn: () => {
            shortOrder.push("wildcard_drop");
            return { action: "drop", reason: "spam_blocked" };
          },
        },
      ],
    });
    expect(shortOrder).toEqual(["wildcard_drop"]);
    expect(inDrop).toEqual({ action: "drop", reason: "spam_blocked" });

    // 7c. Outbound chain: wildcard redacts IP + sets markdown=false, then binding-attached (`primary.outboundFilter`) appends footer
    const outOrder: string[] = [];
    const outDecision = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "server 10.0.1.24 ready", markdown: true }),
      primary: { name: "tg-eng-group", outboundFilter: "custom-footer" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({
            name: "custom-footer",
            direction: "outbound",
            scopeKey: "custom-only", // matched via primary.outboundFilter!
          }),
          fn: (ctx) => {
            outOrder.push("outbound:binding_attached");
            expect(ctx.markdown).toBe(false);
            return { action: "send", textOverride: `${ctx.text} — [BOT]`, reason: "footer_added" };
          },
        },
        {
          rule: makeRule({
            name: "global-ip-mask",
            direction: "outbound",
            scopeKey: "*",
          }),
          fn: (ctx) => {
            outOrder.push("outbound:wildcard");
            return {
              action: "send",
              textOverride: ctx.text.replace("10.0.1.24", "[REDACTED_IP]"),
              markdown: false,
            };
          },
        },
      ],
    });
    expect(outOrder).toEqual(["outbound:wildcard", "outbound:binding_attached"]);
    expect(outDecision).toEqual({
      action: "send",
      textOverride: "server [REDACTED_IP] ready — [BOT]",
      markdown: false,
      reason: "footer_added",
    });

    // 7d. Outbound short-circuit: wildcard drop stops binding-attached outbound rule immediately
    const outShortOrder: string[] = [];
    const outDropped = await evaluateOutboundFilterChain({
      ctx: makeOutboundCtx({ text: "[INTERNAL_DRAFT]" }),
      primary: { name: "tg-eng-group", outboundFilter: "custom-footer" },
      programmaticFilters: new Map(),
      persistedRules: [
        {
          rule: makeRule({ name: "custom-footer", direction: "outbound", bindingName: "tg-eng-group" }),
          fn: () => {
            outShortOrder.push("binding_should_not_run");
            return { action: "send", textOverride: "override" };
          },
        },
        {
          rule: makeRule({ name: "global-draft-drop", direction: "outbound", scopeKey: "*" }),
          fn: () => {
            outShortOrder.push("wildcard_drop");
            return { action: "drop", reason: "draft_stopped" };
          },
        },
      ],
    });
    expect(outShortOrder).toEqual(["wildcard_drop"]);
    expect(outDropped).toEqual({ action: "drop", reason: "draft_stopped" });
  });
});
