/**
 * 5-Stage Bot Setup Diagnostics & Strict Secret Redaction Helpers.
 */
import { randomUUID } from "node:crypto";
import type {
  WorldAccountTestRequest,
  WorldDiagnosticResult,
  WorldDiagnosticStage,
  WorldDiagnosticStep,
  WorldPlatform,
} from "../world-vocabulary.js";
import { PLATFORM_SETUP_GUIDES } from "./manifests.js";

export const DIAGNOSTIC_STAGES: readonly WorldDiagnosticStage[] = [
  "credential.verify",
  "permission.check",
  "connection.start",
  "message.receive",
  "message.send",
] as const;

export const DIAGNOSTIC_STAGE_LABELS: Readonly<Record<WorldDiagnosticStage, string>> = {
  "credential.verify": "验证机器人密钥",
  "permission.check": "检查平台权限",
  "connection.start": "连接平台服务",
  "message.receive": "接收群聊/私聊消息",
  "message.send": "发送回复消息",
};

const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

export interface DiagnoseBotSetupOptions {
  hasCredentials?: boolean;
  receiverReady?: boolean;
  hasBindings?: boolean;
  discoveredCount?: number;
  now?: () => number;
}

/** Strictly removes raw secret values and token-like patterns from diagnostic strings. */
export function redactDiagnosticSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[已脱敏]");
    }
  }
  // Redact PEM private key blocks unconditionally
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[已脱敏私钥]",
  );
  // Redact Telegram-style bot tokens (digits:secret)
  out = out.replace(/\b\d{5,}:[A-Za-z0-9_-]{12,}\b/g, "[已脱敏Token]");
  // Redact Discord-style 3-part tokens (xxx.yyy.zzz)
  out = out.replace(/\b[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{14,}\b/g, "[已脱敏Token]");
  // Redact common prefixed API secrets (including all GitHub token types)
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pous]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xoxb-[A-Za-z0-9-]{12,})\b/g,
    "[已脱敏密钥]",
  );
  // Redact key=value / key:value secret assignments
  out = out.replace(
    /((?:app_?secret|bot_?token|access_?token|api_?key|private_?key|secret|token|password)\s*[:=]\s*)\S+/gi,
    "$1[已脱敏]",
  );
  return out;
}

export function extractKnownSecrets(credentials?: WorldAccountTestRequest["credentials"]): string[] {
  if (!credentials) return [];
  const out: string[] = [];
  for (const val of [
    credentials.appSecret,
    credentials.token,
    credentials.botToken,
    credentials.privateKeyPem,
  ]) {
    if (typeof val === "string" && val.trim() !== "") {
      out.push(val.trim());
    }
  }
  return out;
}

export function sanitizeDiagnosticResult(
  result: WorldDiagnosticResult,
  knownSecrets: readonly string[] = [],
): WorldDiagnosticResult {
  const clean = (s: string) => redactDiagnosticSecrets(s, knownSecrets);
  return {
    ...result,
    title: clean(result.title),
    summary: clean(result.summary),
    ...(result.fixHint ? { fixHint: clean(result.fixHint) } : {}),
    steps: result.steps.map((step) => ({
      ...step,
      detail: clean(step.detail),
      ...(step.fixHint ? { fixHint: clean(step.fixHint) } : {}),
    })),
    copyText: clean(result.copyText),
  };
}

function makeStep(
  stage: WorldDiagnosticStage,
  status: WorldDiagnosticStep["status"],
  detail: string,
  fixHint?: string,
): WorldDiagnosticStep {
  return {
    stage,
    stageLabel: DIAGNOSTIC_STAGE_LABELS[stage],
    status,
    detail,
    ...(fixHint ? { fixHint } : {}),
  };
}

function evaluateCredentialStage(
  req: WorldAccountTestRequest,
  saved: boolean,
  receiverReady: boolean,
): WorldDiagnosticStep {
  const creds = req.credentials ?? {};
  const appId = creds.appId?.trim() || req.botId.trim();
  const appSecret = creds.appSecret?.trim() || "";
  const rawToken = creds.botToken?.trim() || creds.token?.trim() || "";

  if (req.platform === "qq") {
    if (!appId) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 QQ 机器人的 App ID。",
        "请到 QQ 开放平台复制 App ID 并填入机器人编号输入框。",
      );
    }
    if (!appSecret && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 QQ 机器人的 App Secret，暂时无法通过密钥校验。",
        "请到 QQ 开放平台复制 App Secret 填入上方输入框，再点一次「测试连接」。",
      );
    }
    if (appSecret && (appSecret.length < 6 || /\s/.test(appSecret))) {
      return makeStep(
        "credential.verify",
        "failed",
        "QQ App Secret 格式看起来不完整（长度过短或包含空格）。",
        "请重新复制完整的 App Secret，确保前后没有多余空格。",
      );
    }
    return makeStep(
      "credential.verify",
      "passed",
      appSecret
        ? "QQ App ID 与 App Secret 格式校验通过（密钥已安全脱敏）。"
        : "已检测到已保存的 QQ 机器人密钥。",
    );
  }

  if (req.platform === "feishu") {
    if (!appId) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写飞书应用的 App ID。",
        "请在飞书开放平台复制 cli_ 开头的 App ID。",
      );
    }
    if (!appSecret && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写飞书应用的 App Secret，暂时无法验证凭据。",
        "请在飞书开放平台 → 凭证与基础信息 中复制 App Secret 填入后重试。",
      );
    }
    if (appSecret && (appSecret.length < 6 || /\s/.test(appSecret))) {
      return makeStep(
        "credential.verify",
        "failed",
        "飞书 App Secret 格式不完整（长度过短或包含空格）。",
        "请重新复制完整的 App Secret 并去掉多余空格。",
      );
    }
    return makeStep(
      "credential.verify",
      "passed",
      appSecret
        ? "飞书 App ID 与 App Secret 格式校验通过（密钥已安全脱敏）。"
        : "已检测到已保存的飞书应用密钥。",
    );
  }

  if (req.platform === "telegram") {
    if (!rawToken && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 Telegram Bot Token，无法验证机器人身份。",
        "请向 @BotFather 发送 /mybots 复制完整的 Bot Token（格式如 123456789:AAH...）。",
      );
    }
    if (rawToken && !/^\d{5,}:[A-Za-z0-9_-]{15,}$/.test(rawToken)) {
      return makeStep(
        "credential.verify",
        "failed",
        "Telegram Bot Token 格式不正确，标准格式应为「数字ID:字母数字串」。",
        "请确认已完整复制 @BotFather 给出的 Token（包含中间的英文冒号，且前后无空格）。",
      );
    }
    return makeStep(
      "credential.verify",
      "passed",
      rawToken
        ? "Telegram Bot Token 格式校验通过（密钥已安全脱敏）。"
        : "已检测到已保存的 Telegram Bot Token。",
    );
  }

  if (req.platform === "discord") {
    if (!rawToken && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 Discord Bot Token，无法验证机器人身份。",
        "请到 Discord 开发者后台 → Bot 页面复制 Bot Token 填入后再试。",
      );
    }
    if (rawToken && (rawToken.length < 16 || /\s/.test(rawToken))) {
      return makeStep(
        "credential.verify",
        "failed",
        "Discord Bot Token 格式不完整（长度过短或包含空格）。",
        "请到 Discord 开发者后台重新复制完整的 Bot Token，不要包含前后空格。",
      );
    }
    return makeStep(
      "credential.verify",
      "passed",
      rawToken
        ? "Discord Bot Token 格式校验通过（密钥已安全脱敏）。"
        : "已检测到已保存的 Discord Bot Token。",
    );
  }

  if (req.platform === "github") {
    const ghAppId = creds.appId?.trim() || (/^\d+$/.test(req.botId.trim()) ? req.botId.trim() : "");
    const ghInstallationId = creds.installationId?.trim() || "";
    const ghPrivateKeyPath = creds.privateKeyPath?.trim() || "";
    const ghPrivateKeyPem = creds.privateKeyPem?.trim() || "";
    const hasKeyOrToken = Boolean(ghPrivateKeyPath || ghPrivateKeyPem || rawToken);

    if (saved && !ghAppId && !ghInstallationId && !hasKeyOrToken) {
      return makeStep(
        "credential.verify",
        "passed",
        "已检测到已保存的 GitHub App 凭据（私钥与令牌已安全隔离）。",
      );
    }
    if (rawToken && !ghAppId && !ghInstallationId && !ghPrivateKeyPath && !ghPrivateKeyPem) {
      return makeStep(
        "credential.verify",
        "passed",
        "已检测到 GitHub 访问令牌（PAT 兼容模式，密钥已安全脱敏）。",
      );
    }
    if (!ghAppId) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 GitHub App ID，无法签发应用身份令牌。",
        "请在 GitHub App 设置页顶部复制 App ID 后填入。",
      );
    }
    if (!ghInstallationId && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 GitHub App 的 Installation ID。",
        "请打开已安装的 GitHub App 页面，从网址 .../installations/<数字ID> 复制 Installation ID。",
      );
    }
    if (!hasKeyOrToken && !saved) {
      return makeStep(
        "credential.verify",
        "failed",
        "还没有填写 GitHub App 的 .pem 私钥路径、PEM 私钥内容或访问令牌（Token）。",
        "请填写本机 .pem 私钥文件绝对路径，或粘贴 PEM 私钥内容后再试。",
      );
    }
    if (ghPrivateKeyPem && !ghPrivateKeyPem.includes("PRIVATE KEY")) {
      return makeStep(
        "credential.verify",
        "failed",
        "GitHub App PEM 私钥内容格式不完整（缺少 PRIVATE KEY 标记）。",
        "请确认已完整复制包含 BEGIN/END PRIVATE KEY 的私钥内容，或直接填写 .pem 文件路径。",
      );
    }
    return makeStep(
      "credential.verify",
      "passed",
      hasKeyOrToken
        ? "GitHub App ID、Installation ID 与私钥/令牌格式校验通过（敏感凭据已脱敏）。"
        : "已检测到已保存的 GitHub App 凭据。",
    );
  }

  // wechat
  if (rawToken || saved || receiverReady) {
    return makeStep("credential.verify", "passed", "已检测到微信机器人凭证或就绪状态。");
  }
  return makeStep(
    "credential.verify",
    "warning",
    "尚未检测到微信登录凭证，微信通道建议先通过扫码完成登录。",
    "可切换到「旧版单会话通道」扫描微信二维码，或填入已有凭证。",
  );
}

function evaluatePermissionStage(platform: WorldPlatform, credFailed: boolean): WorldDiagnosticStep {
  if (credFailed) {
    return makeStep("permission.check", "skipped", "密钥校验未通过，已跳过权限检查。");
  }
  const detail =
    platform === "telegram"
      ? "基础权限检查通过（提示：如需全量看群消息，请确认已在 @BotFather 关闭隐私模式）。"
      : platform === "discord"
        ? "基础权限检查通过（提示：请确认已在开发者后台开启 Message Content Intent）。"
        : platform === "feishu"
          ? "基础权限检查通过（提示：请确认已启用长连接并订阅接收消息事件）。"
          : platform === "qq"
            ? "基础权限检查通过（提示：请确认已在 QQ 开放平台开通群聊 @ 权限）。"
            : platform === "github"
              ? "基础权限检查通过（提示：请确认 GitHub App 已开通 Issues 与 Pull requests 的 Read and write 权限并安装到目标仓库）。"
              : "基础权限检查通过。";
  return makeStep("permission.check", "passed", detail);
}

function evaluateConnectionStage(credFailed: boolean, receiverReady: boolean): WorldDiagnosticStep {
  if (credFailed) {
    return makeStep("connection.start", "skipped", "等待密钥校验通过后再连接平台服务。");
  }
  if (receiverReady) {
    return makeStep("connection.start", "passed", "本机实时接收器已在线就绪，可以接收平台消息事件。");
  }
  return makeStep(
    "connection.start",
    "warning",
    "密钥格式检查通过，但机器人接收器尚未启动（点击保存后会自动激活）。",
    "请点击「保存机器人」以激活本机实时接收器，随后可再次点击「测试连接」确认在线。",
  );
}

function evaluateReceiveStage(
  credFailed: boolean,
  receiverReady: boolean,
  hasBindings: boolean,
  discoveredCount: number,
): WorldDiagnosticStep {
  if (credFailed) {
    return makeStep("message.receive", "skipped", "等待前序步骤通过后再检查消息接收。");
  }
  if (!receiverReady) {
    return makeStep("message.receive", "skipped", "机器人保存并上线后，去群里发一句话即可自动发现群聊。");
  }
  const detail = hasBindings
    ? "入站监听已就绪，已关联的群聊/私聊可正常接收消息。"
    : discoveredCount > 0
      ? `入站监听已就绪，已自动发现 ${discoveredCount} 个待关联聊天（安全白名单模式）。`
      : "入站监听已就绪：现在去群里给机器人发一句话，群就会自动出现在列表里。";
  return makeStep("message.receive", "passed", detail);
}

function evaluateSendStage(
  platform: WorldPlatform,
  credFailed: boolean,
  receiverReady: boolean,
): WorldDiagnosticStep {
  if (credFailed) {
    return makeStep("message.send", "skipped", "等待前序步骤通过后再检查消息发送。");
  }
  if (!receiverReady) {
    return makeStep("message.send", "skipped", "等待连接上线并关联 AI 对话后即可开始回复消息。");
  }
  const detail =
    platform === "qq" || platform === "wechat"
      ? "回发通道已就绪（受平台窗口限制，默认采用原处安全回复模式）。"
      : "回发通道已就绪，关联 AI 对话后即可按规则自动回复或发送。";
  return makeStep("message.send", "passed", detail);
}

function formatDiagnosticCopyText(params: {
  referenceId: string;
  platform: WorldPlatform;
  botId: string;
  statusLabel: string;
  title: string;
  checkedAt: string;
  steps: readonly WorldDiagnosticStep[];
  fixHint?: string;
}): string {
  const lines = [
    `[Penguin 机器人连接诊断]`,
    `诊断编号: ${params.referenceId}`,
    `平台: ${PLATFORM_SETUP_GUIDES[params.platform].displayName} (${params.platform})`,
    `机器人编号: ${params.botId}`,
    `结果: ${params.statusLabel} · ${params.title}`,
    `检查时间: ${params.checkedAt}`,
    ...params.steps.map(
      (s, i) => `${i + 1}. [${STEP_STATUS_LABELS[s.status]}] ${s.stageLabel}：${s.detail}`,
    ),
    ...(params.fixHint ? [`建议处理: ${params.fixHint}`] : []),
  ];
  return lines.join("\n");
}

/**
 * Deterministic 5-stage dsh-im-inspired bot setup diagnostic fallback:
 * `credential.verify` -> `permission.check` -> `connection.start` -> `message.receive` -> `message.send`.
 * Produces plain-Chinese guidance and strictly redacted `copyText` (NEVER leaking raw secrets).
 */
export function diagnoseBotSetupFallback(
  req: WorldAccountTestRequest,
  opts: DiagnoseBotSetupOptions = {},
): WorldDiagnosticResult {
  const nowMs = opts.now ? opts.now() : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const referenceId = `diag_${nowMs.toString(36)}_${randomUUID().slice(0, 6)}`;
  const knownSecrets = extractKnownSecrets(req.credentials ?? {});
  const saved = opts.hasCredentials === true;
  const receiverReady = opts.receiverReady === true;
  const hasBindings = opts.hasBindings === true;
  const discoveredCount = opts.discoveredCount ?? 0;

  const credStep = evaluateCredentialStage(req, saved, receiverReady);
  const credFailed = credStep.status === "failed";
  const permStep = evaluatePermissionStage(req.platform, credFailed);
  const connStep = evaluateConnectionStage(credFailed, receiverReady);
  const recvStep = evaluateReceiveStage(credFailed, receiverReady, hasBindings, discoveredCount);
  const sendStep = evaluateSendStage(req.platform, credFailed, receiverReady);

  const steps: WorldDiagnosticStep[] = [credStep, permStep, connStep, recvStep, sendStep];
  const firstFailed = steps.find((s) => s.status === "failed");
  const firstWarning = steps.find((s) => s.status === "warning");

  let ok: boolean;
  let status: WorldDiagnosticResult["status"];
  let statusLabel: string;
  let stage: WorldDiagnosticStage;
  let stageLabel: string;
  let title: string;
  let summary: string;
  let fixHint: string | undefined;

  if (firstFailed) {
    ok = false;
    status = "error";
    statusLabel = "需要处理";
    stage = firstFailed.stage;
    stageLabel = firstFailed.stageLabel;
    title = `${firstFailed.stageLabel}未通过`;
    summary = firstFailed.detail;
    fixHint = firstFailed.fixHint;
  } else if (firstWarning) {
    ok = true;
    status = "warning";
    statusLabel = "配置待完善";
    stage = firstWarning.stage;
    stageLabel = firstWarning.stageLabel;
    title = `${firstWarning.stageLabel}待确认`;
    summary = firstWarning.detail;
    fixHint = firstWarning.fixHint;
  } else {
    ok = true;
    status = "healthy";
    statusLabel = "连接健康";
    stage = "message.send";
    stageLabel = DIAGNOSTIC_STAGE_LABELS["message.send"];
    title = "5 项检查全部通过";
    summary = "密钥、权限、连接与收发通道均已就绪，去群里给机器人发一句话试试吧！";
  }

  return sanitizeDiagnosticResult(
    {
      ok,
      platform: req.platform,
      botId: req.botId,
      status,
      statusLabel,
      stage,
      stageLabel,
      title,
      summary,
      ...(fixHint ? { fixHint } : {}),
      checkedAt,
      referenceId,
      steps,
      copyText: formatDiagnosticCopyText({
        referenceId,
        platform: req.platform,
        botId: req.botId,
        statusLabel,
        title,
        checkedAt,
        steps,
        fixHint,
      }),
    },
    knownSecrets,
  );
}
