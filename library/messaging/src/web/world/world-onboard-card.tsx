/**
 * Chat-inline Day 0 Onboarding Card for `world_onboard` tool outputs.
 *
 * Parses structured `world_onboard` tool result JSON (`worldOnboardCard: true` or a valid
 * `WorldAuthChallenge`) and renders a friendly, plain-Chinese interactive card directly inside
 * the desktop chat stream — zero forced redirects, zero secrets in chat or LLM context.
 */
import { useState } from "react";
import { Badge, Button, Notice } from "@prismshadow/penguin-ui";
import { registerToolInlineCard } from "@prismshadow/penguin-library-session/web/chat/tool-inline-cards";
import type {
  WorldAuthChallenge,
  WorldAuthChallengeKind,
  WorldPlatform,
} from "../../world-vocabulary";
import { copyWorldText, WORLD_PLATFORM_META } from "./world-api";

const VALID_CHALLENGE_KINDS = new Set<WorldAuthChallengeKind>([
  "qr_scan",
  "credential_input",
  "app_key",
]);

const VALID_PLATFORMS = new Set<WorldPlatform>([
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
]);

const KIND_LABELS: Readonly<Record<WorldAuthChallengeKind, string>> = {
  qr_scan: "扫码快捷接入",
  credential_input: "安全凭据录入",
  app_key: "GitHub App 密钥接入",
};

export const WORLD_ONBOARD_SECURITY_REMINDER =
  "密钥直写本机保险库，绝不进入聊天记录和大模型上下文";

export interface ParsedWorldOnboardCard {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  title: string;
  summary: string;
  steps: string[];
  cliCommand: string;
  oneTimeUrl?: string;
  expiresAt?: string;
  qrSupported: boolean;
  qrEndpoint?: string;
  securityNotice?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function sanitizeSafeUrl(raw: unknown): string | undefined {
  const url = asNonEmptyString(raw);
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url) || url.startsWith("/")) {
    return url;
  }
  return undefined;
}

function inferPlatform(raw: unknown): WorldPlatform | undefined {
  const val = asNonEmptyString(raw)?.toLowerCase();
  if (val && VALID_PLATFORMS.has(val as WorldPlatform)) {
    return val as WorldPlatform;
  }
  return undefined;
}

function inferKind(
  raw: unknown,
  platform: WorldPlatform,
  qrSupported?: boolean,
): WorldAuthChallengeKind {
  const val = asNonEmptyString(raw);
  if (val && VALID_CHALLENGE_KINDS.has(val as WorldAuthChallengeKind)) {
    return val as WorldAuthChallengeKind;
  }
  if (qrSupported || platform === "wechat" || platform === "qq") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

function defaultCliCommand(platform: WorldPlatform): string {
  return `penguin world --server auth set ${platform} --prompt`;
}

/**
 * Parses a `world_onboard` tool result (raw JSON string or already-parsed object) into a
 * normalized `ParsedWorldOnboardCard`. Returns `null` when the payload is not a valid
 * Day 0 onboarding card (e.g. `action: "status"`, error payload, or unrelated tool output).
 */
export function parseWorldOnboardResult(raw: unknown): ParsedWorldOnboardCard | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      obj = asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  } else {
    obj = asRecord(raw);
  }
  if (!obj) return null;

  const isExplicitCard = obj.worldOnboardCard === true;
  const challenge = asRecord(obj.challenge);
  const submit = asRecord(obj.submit);
  const challengeKindRaw = challenge ? asNonEmptyString(challenge.kind) : undefined;
  const hasValidChallengeKind =
    challengeKindRaw !== undefined &&
    VALID_CHALLENGE_KINDS.has(challengeKindRaw as WorldAuthChallengeKind);

  // Also allow passing a bare WorldAuthChallenge object directly.
  const directKindRaw = asNonEmptyString(obj.kind);
  const isDirectChallenge =
    directKindRaw !== undefined &&
    VALID_CHALLENGE_KINDS.has(directKindRaw as WorldAuthChallengeKind) &&
    inferPlatform(obj.platform) !== undefined;

  if (!isExplicitCard && !hasValidChallengeKind && !isDirectChallenge) {
    return null;
  }

  const source = challenge ?? (isDirectChallenge ? obj : submit ?? obj);
  const platform =
    inferPlatform(source.platform) ??
    inferPlatform(obj.platform) ??
    inferPlatform(submit?.platform);
  if (!platform) return null;

  const platformMeta = WORLD_PLATFORM_META[platform];
  const platformLabel =
    asNonEmptyString(source.platformLabel) ??
    asNonEmptyString(obj.platformLabel) ??
    platformMeta.label;

  const qrSupported =
    typeof source.qrSupported === "boolean"
      ? source.qrSupported
      : typeof obj.qrSupported === "boolean"
        ? obj.qrSupported
        : platform === "wechat" || platform === "qq";

  const kind = inferKind(source.kind ?? obj.kind, platform, qrSupported);

  const oneTimeUrl =
    sanitizeSafeUrl(source.oneTimeUrl) ??
    sanitizeSafeUrl(obj.oneTimeUrl) ??
    sanitizeSafeUrl(submit?.url) ??
    sanitizeSafeUrl(obj.url);

  const expiresAt = asNonEmptyString(submit?.expiresAt) ?? asNonEmptyString(obj.expiresAt);
  const qrEndpoint = asNonEmptyString(source.qrEndpoint) ?? asNonEmptyString(obj.qrEndpoint);

  const rawSteps = Array.isArray(source.steps)
    ? source.steps
    : Array.isArray(obj.steps)
      ? obj.steps
      : [];
  const steps = rawSteps
    .map((step) => asNonEmptyString(step))
    .filter((step): step is string => step !== undefined);

  const cliCommand =
    asNonEmptyString(source.cliCommand) ??
    asNonEmptyString(obj.cliCommand) ??
    defaultCliCommand(platform);

  const title =
    asNonEmptyString(source.title) ??
    asNonEmptyString(obj.title) ??
    `接入 ${platformLabel} 机器人`;

  const summary =
    asNonEmptyString(source.summary) ??
    asNonEmptyString(obj.summary) ??
    `按以下安全步骤完成 ${platformLabel} 机器人接入，凭据直接写入本机保险库。`;

  const securityNotice =
    asNonEmptyString(source.securityNotice) ??
    asNonEmptyString(submit?.securityNotice) ??
    asNonEmptyString(obj.securityNotice);

  return {
    platform,
    platformLabel,
    kind,
    title,
    summary,
    steps,
    cliCommand,
    ...(oneTimeUrl ? { oneTimeUrl } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    qrSupported,
    ...(qrEndpoint ? { qrEndpoint } : {}),
    ...(securityNotice ? { securityNotice } : {}),
  };
}

export interface WorldOnboardCardProps {
  /** Raw JSON string or parsed object returned by `world_onboard`. */
  rawOutput?: unknown;
  /** Already-parsed onboarding card payload (takes precedence over `rawOutput`). */
  card?: ParsedWorldOnboardCard;
  /** Direct `WorldAuthChallenge` convenience prop. */
  challenge?: WorldAuthChallenge;
}

export function WorldOnboardCard({ rawOutput, card, challenge }: WorldOnboardCardProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  const parsed =
    card ??
    (challenge ? parseWorldOnboardResult(challenge) : undefined) ??
    parseWorldOnboardResult(rawOutput);

  if (!parsed) return null;

  const platformMeta = WORLD_PLATFORM_META[parsed.platform];
  const kindLabel = KIND_LABELS[parsed.kind];
  const qrCliCommand = `penguin world --server auth login ${parsed.platform} --qr`;

  const handleCopyCli = async () => {
    const ok = await copyWorldText(parsed.cliCommand);
    if (ok) {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2_000);
    }
  };

  return (
    <div
      data-testid="world-onboard-card"
      data-world-platform={parsed.platform}
      className="space-y-3 rounded-xl border border-accent/35 bg-surface p-3.5 text-xs shadow-sm"
    >
      {/* Header: platform badge + title + summary */}
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={platformMeta?.tone ?? "info"} size="sm">
            {parsed.platformLabel}
          </Badge>
          <Badge tone="neutral" size="sm">
            {kindLabel}
          </Badge>
          {parsed.qrSupported && (
            <Badge tone="success" size="sm">
              支持手机扫码
            </Badge>
          )}
        </div>
        <div className="text-sm font-semibold text-fg">{parsed.title}</div>
        <p className="leading-relaxed text-fg-subtle">{parsed.summary}</p>
      </div>

      {/* Prominent one-time local secure vault link */}
      {parsed.oneTimeUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={parsed.oneTimeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
          >
            🔐 打开本机安全录入表（5 分钟有效，不进聊天记录）
          </a>
        </div>
      )}

      {/* QR scan hint for WeChat / QQ */}
      {parsed.qrSupported && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-2 text-[11px] text-fg-subtle">
          <div className="space-y-0.5">
            <div className="font-medium text-fg">
              📱 可直接在右侧「远程控制 → 添加机器人」中扫码连接
            </div>
            <div className="text-fg-muted">
              也可在本机终端执行{" "}
              <code className="font-mono text-fg">{qrCliCommand}</code> 扫码登录。
            </div>
          </div>
          <Badge tone="success" size="sm">
            免手填密钥
          </Badge>
        </div>
      )}

      {/* Numbered plain-Chinese steps */}
      {parsed.steps.length > 0 && (
        <ol className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/50 p-2.5 text-[11px] leading-relaxed text-fg-subtle">
          {parsed.steps.map((step, idx) => (
            <li key={`${idx}-${step.slice(0, 24)}`} className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[10px] font-semibold text-accent">
                {idx + 1}
              </span>
              <span className="min-w-0 flex-1 text-fg">{step}</span>
            </li>
          ))}
        </ol>
      )}

      {/* Copyable CLI command block */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
          <span>本机终端安全录入命令（无回显）</span>
          <Button variant="secondary" size="sm" onClick={() => void handleCopyCli()}>
            {copiedCmd ? "已复制" : "复制命令"}
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-lg border border-line/70 bg-surface-subtle/70 px-2.5 py-2 font-mono text-[11px] text-fg">
          {parsed.cliCommand}
        </pre>
      </div>

      {/* Zero-secret security notice */}
      <Notice tone="info">
        <div className="space-y-0.5 text-[11px]">
          <div className="font-medium text-fg">🛡️ {WORLD_ONBOARD_SECURITY_REMINDER}</div>
          {parsed.securityNotice &&
            !parsed.securityNotice.includes(WORLD_ONBOARD_SECURITY_REMINDER) && (
              <div className="text-fg-muted">{parsed.securityNotice}</div>
            )}
        </div>
      </Notice>
    </div>
  );
}

/**
 * Registers `WorldOnboardCard` as the chat-inline renderer for `world_onboard` tool calls.
 * Safe to call multiple times (idempotent); returns the unregister callback.
 */
export function registerWorldOnboardInlineCard(): () => void {
  return registerToolInlineCard("world_onboard", ({ output }) => {
    const parsed = parseWorldOnboardResult(output);
    return parsed ? <WorldOnboardCard card={parsed} /> : null;
  });
}
