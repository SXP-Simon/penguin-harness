/**
 * Unified 3-step Beginner-Friendly Bot Setup Wizard ("添加机器人"):
 * Driven by `overview.setupGuides?.[platform]` with rich plain-Chinese fallbacks.
 * Step 1: 选聊天软件 + 直达开放平台获取密钥
 * Step 2: 填机器人信息（含密钥，仅存本机）+ 先测试连接（实时分阶段诊断）
 * Step 3: 群聊自动出现说明（免手填群 ID）+ 简单开关 + 可折叠高级离线测试群 + 常见排查
 */
import { useState } from "react";
import type { MessagingBindingInfo } from "@prismshadow/penguin-library-messaging/vocabulary";
import {
  Badge,
  Button,
  Checkbox,
  FieldLabel,
  Input,
  Notice,
  Segmented,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldDiagnosticResult,
  WorldGroupJoinPolicy,
  WorldOverviewResponse,
  WorldPlatform,
  WorldPlatformSetupGuide,
  WorldSessionGranularity,
} from "../../world-vocabulary";
import { QQScanConnect } from "../qq-scan-connect";
import { WeChatScanConnect } from "../wechat-scan-connect";
import {
  friendlyWorldError,
  testWorldAccountConnection,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type WorldAccountCredentialsInput,
} from "./world-api";
import { WorldDiagnosticCard } from "./world-diagnostic-card";

type WizardPlatform = WorldPlatform;
type QQAuthMode = "qr" | "manual";

const FALLBACK_GUIDES: Readonly<Record<WizardPlatform, WorldPlatformSetupGuide>> = {
  qq: {
    displayName: "QQ",
    tagline: "支持 QQ 群里被 @ 回复与私聊，最适合日常中文群聊协同",
    helpUrl: "https://q.qq.com/",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: true,
    quickstartSteps: [
      "打开 QQ 开放平台创建一个机器人，复制 App ID 和 App Secret",
      "把 App ID 和 App Secret 填在下面，点「先测试连接」确认没填错",
      "保存后把机器人拉进 QQ 群并 @ 它说句话，群就会自动出现在列表里",
    ],
    fields: [
      {
        key: "appId",
        label: "QQ 机器人 App ID",
        placeholder: "例如：102030405",
        hint: "一串数字，在 QQ 开放平台 → 开发设置中复制",
        required: true,
      },
      {
        key: "appSecret",
        label: "QQ 机器人 App Secret（密钥）",
        placeholder: "粘贴 App Secret",
        hint: "仅保存在本机，用于让你的电脑登录机器人",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "qq-app",
        title: "已拿到 QQ 机器人的 App ID 与 App Secret",
        detail: "在 QQ 开放平台 → 开发设置页面即可查看。",
      },
      {
        id: "qq-group",
        title: "已把机器人加进测试群或沙箱环境",
        detail: "加群后在群里 @ 机器人发一句“你好”即可自动发现该群。",
      },
    ],
    troubleshooting: [
      {
        symptom: "群里 @ 机器人没有反应",
        cause: "机器人还未加入沙箱群，或 App Secret 填写有误。",
        fix: "点「先测试连接」确认密钥通过，再检查 QQ 开放平台是否已配置测试群。",
      },
      {
        symptom: "提示「回复已过期」",
        cause: "AI 思考时间超过了 QQ 被动回复的有效时间窗口。",
        fix: "这是平台规则限制，重新 @ 机器人问一次即可，系统不会乱发消息。",
      },
    ],
    friendlyHint: "QQ 群里只有被 @ 时才会唤醒 AI，平时不会乱插嘴，非常省心。",
    capabilitiesSummary: ["群内被 @ 回复", "支持语音参考转写", "自动防乱发"],
  },
  feishu: {
    displayName: "飞书",
    tagline: "长连接免公网服务器，支持群聊全员阅读与漂亮排版回复",
    helpUrl: "https://open.feishu.cn/app",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在飞书开放平台新建自建应用，添加「机器人」能力，复制 App ID 和 App Secret",
      "事件接收方式选「使用长连接接收事件」，勾选接收消息事件并发布应用版本",
      "填好下面信息并测试连接，把机器人拉进飞书群发一句话即可自动出现",
    ],
    fields: [
      {
        key: "appId",
        label: "飞书应用 App ID",
        placeholder: "例如：cli_a1b2c3d4e5",
        hint: "以 cli_ 开头，在「凭证与基础信息」中复制",
        required: true,
      },
      {
        key: "appSecret",
        label: "飞书应用 App Secret（密钥）",
        placeholder: "粘贴 App Secret",
        hint: "仅保存在本机，用于建立飞书长连接",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "fs-bot",
        title: "已为应用开启「机器人」能力",
        detail: "应用能力 → 添加机器人。",
      },
      {
        id: "fs-event",
        title: "已选「长连接接收事件」并订阅接收消息事件",
        detail: "事件与回调中勾选 im.message.receive_v1，不需要公网域名。",
      },
      {
        id: "fs-perm",
        title: "已开通收发群消息权限并发布了应用版本",
        detail: "改完权限记得点一次「创建版本并发布」才会生效。",
      },
    ],
    troubleshooting: [
      {
        symptom: "连接正常但群里说话没反应",
        cause: "修改权限或事件订阅后忘记发布新版本。",
        fix: "回到飞书开放平台 → 版本管理与发布，发布一个新版本即可。",
      },
    ],
    friendlyHint: "飞书使用长连接收消息，不需要买云服务器，在自己电脑上就能直接用。",
    capabilitiesSummary: ["免公网长连接", "可主动发消息", "漂亮卡片排版"],
  },
  telegram: {
    displayName: "Telegram",
    tagline: "支持私聊、群组以及论坛话题（Topics）分话题聊天",
    helpUrl: "https://t.me/BotFather",
    helpLabel: "前往 @BotFather 获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Telegram 里找 @BotFather 发 /newbot，拿到一串 Bot Token",
      "把 Bot Token 粘贴到下面（会自动识别机器人 ID），点「先测试连接」",
      "保存后把机器人拉进群聊发一句话，群聊或话题就会自动出现",
    ],
    fields: [
      {
        key: "botToken",
        label: "Telegram Bot Token（密钥）",
        placeholder: "例如：7412345678:AAHxxxxxxx",
        hint: "冒号前面的数字就是 Bot ID，填完会自动提取，仅保存在本机",
        required: true,
        secret: true,
      },
      {
        key: "botId",
        label: "Bot ID（可留空，自动从 Token 提取）",
        placeholder: "例如：7412345678",
        hint: "如果你暂时不填 Token，也可以只填 Bot ID 先保存配置",
        required: false,
      },
    ],
    checklist: [
      {
        id: "tg-father",
        title: "已通过 @BotFather 创建机器人并拿到 Bot Token",
        detail: "格式为「一串数字:一串字母」。",
      },
      {
        id: "tg-privacy",
        title: "想让机器人看群里所有消息？在 @BotFather 关掉隐私模式",
        detail: "发 /setprivacy 选择 Disable；不关也完全能用 @ 机器人。",
      },
    ],
    troubleshooting: [
      {
        symptom: "群里不 @ 时机器人看不到消息",
        cause: "Telegram 默认开启了群组隐私模式。",
        fix: "给 @BotFather 发送 /setprivacy 并选 Disable，再把机器人重新拉进群。",
      },
    ],
    friendlyHint: "支持 Telegram 论坛群按话题分别配不同 AI 对话，讨论互不串台。",
    capabilitiesSummary: ["支持论坛话题", "可主动发消息", "Token 自动识别 ID"],
  },
  discord: {
    displayName: "Discord",
    tagline: "支持服务器频道与子线程（Thread），适合社区和研发小组",
    helpUrl: "https://discord.com/developers/applications",
    helpLabel: "前往开放平台获取密钥 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Discord Developer Portal 新建应用，进入 Bot 页面复制 Token 和 Application ID",
      "务必打开 Message Content Intent 开关，让机器人能读懂群消息文字",
      "填好下面信息测试连接，邀请进服务器后在频道发句话就会自动出现",
    ],
    fields: [
      {
        key: "appId",
        label: "Discord Application ID",
        placeholder: "例如：123456789012345678",
        hint: "在 General Information 页面复制 Application ID",
        required: true,
      },
      {
        key: "botToken",
        label: "Discord Bot Token（密钥）",
        placeholder: "粘贴 Bot Token",
        hint: "在 Bot 页面点 Reset Token 获取，仅保存在本机",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "dc-intent",
        title: "已打开 Message Content Intent 开关",
        detail: "Bot → Privileged Gateway Intents → 勾选 Message Content Intent。",
      },
      {
        id: "dc-perm",
        title: "邀请机器人时勾选了查看频道、发送消息和读取历史权限",
        detail: "如果在子线程里聊天，也记得勾选 Send Messages in Threads。",
      },
    ],
    troubleshooting: [
      {
        symptom: "机器人在线但收到的消息内容是空的",
        cause: "忘记在 Discord 开发者后台打开 Message Content Intent。",
        fix: "打开 Bot → Privileged Gateway Intents → Message Content Intent 并保存。",
      },
    ],
    friendlyHint: "一定要记得勾选 Message Content Intent，否则 Discord 不会把群消息文字发给机器人。",
    capabilitiesSummary: ["支持频道与子线程", "可主动发消息", "支持全员阅读"],
  },
  wechat: {
    displayName: "微信",
    tagline: "手机微信扫码一键接入，免去申请开发者密钥的繁琐步骤",
    supportsQrScan: true,
    quickstartSteps: [
      "在下方选好负责回复的 AI 助手，点击「扫码连接」生成二维码",
      "打开手机微信扫一扫并按提示确认（如弹出配对数字，在界面输入即可）",
      "扫码成功后系统会自动保存机器人配置，发消息就能直接开始聊天",
    ],
    fields: [],
    checklist: [
      {
        id: "wx-phone",
        title: "手机微信在身边，可以随时扫一扫确认",
        detail: "扫码授权凭证仅保存在你的本机电脑中。",
      },
      {
        id: "wx-agent",
        title: "已确认下方负责回复的 AI 助手（Agent）",
        detail: "扫码完成后会自动把该微信账号交给所选 AI 助手托管。",
      },
    ],
    troubleshooting: [
      {
        symptom: "二维码过期了或扫码没反应",
        cause: "二维码超过有效时间，或网络暂时波动。",
        fix: "点一下取消后重新生成二维码，再用手机微信扫一扫即可。",
      },
      {
        symptom: "扫码后提示输入配对验证码",
        cause: "微信安全校验需要核对本机设备。",
        fix: "把手机屏幕上显示的短数字直接填进二维码旁边的输入框提交即可。",
      },
    ],
    friendlyHint: "微信机器人直接通过手机扫码完成授权，不需要自己申请任何 App ID 或密钥。",
    capabilitiesSummary: ["手机扫码一键接入", "凭据仅存本机", "免填密钥"],
  },
  github: {
    displayName: "GitHub",
    tagline: "连接 GitHub App，监听代码仓的 Issue 与 PR 讨论并自动回复协作（非 IM 外部系统）",
    helpUrl: "https://github.com/settings/apps",
    helpLabel: "前往 GitHub Apps 获取配置 ↗",
    supportsQrScan: false,
    quickstartSteps: [
      "在 GitHub Settings → Developer settings → GitHub Apps 创建应用，复制 App ID 并下载 .pem 私钥到本机",
      "把该 App 安装到目标仓库，从安装页面网址末尾复制 Installation ID，并填写要监听的 owner/repo",
      "填好下方信息点「先测试连接」验证私钥与仓库权限，通过后点「立即保存并启用机器人」",
    ],
    fields: [
      {
        key: "appId",
        label: "GitHub App ID",
        placeholder: "例如 6296498",
        hint: "一串数字，在 GitHub App 的 General 设置页顶部查看",
        required: true,
      },
      {
        key: "installationId",
        label: "安装编号 Installation ID",
        placeholder: "例如 194791610",
        hint: "安装 App 到仓库后，页面网址末尾 /installations/ 后面的数字",
        required: true,
      },
      {
        key: "repos",
        label: "要监听的仓库（逗号分隔）",
        placeholder: "例如 SXP-Simon/world-sandbox-test",
        hint: "格式为 owner/repo，多个仓库可用逗号或空格分隔",
        required: true,
      },
      {
        key: "privateKeyPath",
        label: "本机私钥文件路径 (.pem)",
        placeholder: "例如 C:\\Users\\...\\your-app.private-key.pem",
        hint: "填写下载到本地的 .pem 文件路径，仅本机读取绝不上传",
        required: true,
      },
      {
        key: "privateKeyPem",
        label: "或直接粘贴私钥内容（选填）",
        placeholder: "-----BEGIN RSA PRIVATE KEY----- ...",
        hint: "如已填上方文件路径则留空",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "gh-app",
        title: "已创建 GitHub App 并下载本机 .pem 私钥文件",
        detail: "私钥仅在本机用于签发临时访问令牌，不会上传到任何第三方服务。",
      },
      {
        id: "gh-install",
        title: "已将 App 安装到目标仓库并授予 Issues / Pull requests 读写权限",
        detail: "记下安装页网址末尾的 Installation ID 填在下方即可。",
      },
    ],
    troubleshooting: [
      {
        symptom: "测试连接提示私钥读取失败或签名无效",
        cause: "本机 .pem 路径填写有误，或文件没有读取权限。",
        fix: "核对 .pem 文件完整路径（Windows 支持反斜杠），或把私钥内容粘贴到下方选填框中重试。",
      },
      {
        symptom: "连接正常但收不到仓库 Issue 评论",
        cause: "仓库名格式不是 owner/repo，或 App 未安装到该仓库。",
        fix: "确认仓库名写成 owner/repo（如 SXP-Simon/world-sandbox-test），并在 GitHub App Installation 中勾选该仓库。",
      },
    ],
    friendlyHint:
      "GitHub 是非 IM 外部系统：每个仓库下的 Issue / PR 会像独立话题一样自动出现，方便 AI 直接跟进代码讨论。",
    capabilitiesSummary: ["非 IM 外部系统", "监听 Issue / PR", "本机私钥签名"],
  },
};

function parseRepoList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function extractScannedBotId(platform: "qq" | "wechat", binding: MessagingBindingInfo): string {
  const rec = binding as unknown as Record<string, unknown>;
  if (platform === "qq" && typeof rec.appId === "string" && rec.appId.trim()) {
    return rec.appId.trim();
  }
  if (typeof rec.botId === "string" && rec.botId.trim()) {
    return rec.botId.trim();
  }
  return platform === "qq" ? "qq-qr" : "wechat-qr";
}

function decodeDiscordBotIdFromToken(rawToken: string): string {
  const trimmed = rawToken.trim().replace(/^Bot\s+/i, "");
  const firstDot = trimmed.indexOf(".");
  if (firstDot <= 0) return "";
  const seg = trimmed.slice(0, firstDot).replace(/-/g, "+").replace(/_/g, "/");
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const decoded =
      typeof atob === "function"
        ? atob(padded)
        : typeof Buffer !== "undefined"
          ? Buffer.from(padded, "base64").toString("utf8")
          : "";
    const clean = decoded.trim();
    return /^\d{15,22}$/.test(clean) ? clean : "";
  } catch {
    return "";
  }
}

function extractBotId(
  platform: WizardPlatform,
  values: Record<string, string>,
  probedBotId = "",
): string {
  if (platform === "github") {
    return (values.appId || values.botId || "").trim();
  }
  const explicit = (values.botId || values.appId || "").trim();
  if (explicit) return explicit;
  if (platform === "telegram") {
    const tok = (values.botToken || values.token || "").trim();
    const colon = tok.indexOf(":");
    if (colon > 0) return tok.slice(0, colon).trim();
  }
  if (platform === "discord") {
    const fromToken = decodeDiscordBotIdFromToken(values.botToken || values.token || "");
    if (fromToken) return fromToken;
    if (probedBotId.trim()) return probedBotId.trim();
  }
  return "";
}

function extractIdFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const m = /\((\d{6,22})\)\s*$/.exec(identityLabel.trim());
  return m?.[1] ?? "";
}

function extractDisplayNameFromIdentityLabel(identityLabel?: string): string {
  if (!identityLabel) return "";
  const clean = identityLabel.replace(/\s*\(\d{6,22}\)\s*$/, "").trim();
  if (!clean || /^Discord Bot$/i.test(clean)) return "";
  return clean;
}

function buildCredentials(
  platform: WizardPlatform,
  values: Record<string, string>,
): WorldAccountCredentialsInput | undefined {
  const creds: WorldAccountCredentialsInput = {};
  const appId = (values.appId || "").trim();
  const appSecret = (values.appSecret || "").trim();
  const botToken = (values.botToken || values.token || "").trim();
  if (appId) creds.appId = appId;
  if (appSecret) creds.appSecret = appSecret;
  if (botToken) {
    if (platform === "telegram" || platform === "discord") {
      creds.botToken = botToken;
      creds.token = botToken;
    } else {
      creds.token = botToken;
    }
  }
  if (platform === "github") {
    const installationId = (values.installationId || "").trim();
    const privateKeyPath = (values.privateKeyPath || "").trim();
    const privateKeyPem = (values.privateKeyPem || "").trim();
    const repos = parseRepoList(values.repos);
    if (installationId) creds.installationId = installationId;
    if (privateKeyPath) creds.privateKeyPath = privateKeyPath;
    if (privateKeyPem) creds.privateKeyPem = privateKeyPem;
    if (repos.length > 0) creds.repos = repos;
  }
  return Object.keys(creds).length > 0 ? creds : undefined;
}

export function WorldSetupWizard({
  overview,
  sessionId,
  agents,
  defaultAgentId,
  busy,
  onCreateAccount,
  onCreateInitialBinding,
  onSwitchToLegacyChannels: _onSwitchToLegacyChannels,
  onDone,
}: {
  overview?: WorldOverviewResponse;
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCreateInitialBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onSwitchToLegacyChannels?: () => void;
  onDone: () => void;
}) {
  const [platform, setPlatform] = useState<WizardPlatform>("qq");
  const [qqAuthMode, setQqAuthMode] = useState<QQAuthMode>("qr");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [botLabel, setBotLabel] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [autoSession, setAutoSession] = useState(false);
  const [groupJoinPolicy, setGroupJoinPolicy] = useState<WorldGroupJoinPolicy>("discover_only");
  const [sessionGranularity, setSessionGranularity] =
    useState<WorldSessionGranularity>("per_channel");
  const [retainHistory, setRetainHistory] = useState(false);
  const [liveTransport, setLiveTransport] = useState(true);
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [initialChatLabel, setInitialChatLabel] = useState("");
  const [initialTopicLabel, setInitialTopicLabel] = useState("");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [diagnostic, setDiagnostic] = useState<WorldDiagnosticResult | null>(null);
  const [probedBotId, setProbedBotId] = useState("");

  const serverGuide = overview?.setupGuides?.[platform];
  const fallbackGuide = FALLBACK_GUIDES[platform];
  const guide: WorldPlatformSetupGuide = {
    ...fallbackGuide,
    ...(serverGuide ?? {}),
    fields:
      serverGuide?.fields && serverGuide.fields.length > 0
        ? serverGuide.fields
        : fallbackGuide.fields,
    checklist:
      serverGuide?.checklist && serverGuide.checklist.length > 0
        ? serverGuide.checklist
        : fallbackGuide.checklist,
    troubleshooting:
      serverGuide?.troubleshooting && serverGuide.troubleshooting.length > 0
        ? serverGuide.troubleshooting
        : fallbackGuide.troubleshooting,
    quickstartSteps:
      serverGuide?.quickstartSteps && serverGuide.quickstartSteps.length > 0
        ? serverGuide.quickstartSteps
        : fallbackGuide.quickstartSteps,
    capabilitiesSummary:
      serverGuide?.capabilitiesSummary && serverGuide.capabilitiesSummary.length > 0
        ? serverGuide.capabilitiesSummary
        : fallbackGuide.capabilitiesSummary,
  };

  const resolvedBotId = extractBotId(platform, fieldValues, probedBotId);
  const hasTokenCredential = Boolean((fieldValues.botToken || fieldValues.token || "").trim());
  const checkedCount = guide.checklist.filter((item) => checked[item.id]).length;
  const allChecked = checkedCount === guide.checklist.length;
  const isQrOnlyStep = platform === "wechat" || (platform === "qq" && qqAuthMode === "qr");
  const hasWechatAccount = (overview?.accounts ?? []).some((a) => a.platform === "wechat");
  const canSubmit =
    !isQrOnlyStep &&
    (resolvedBotId !== "" || (platform === "discord" && hasTokenCredential)) &&
    agentId.trim() !== "" &&
    !busy;

  const handlePlatformChange = (next: WizardPlatform) => {
    setPlatform(next);
    setDiagnostic(null);
    setProbedBotId("");
  };

  const handleQrBound = async (boundPlatform: "qq" | "wechat", binding: MessagingBindingInfo) => {
    const cleanBotId = extractScannedBotId(boundPlatform, binding);
    const displayName = boundPlatform === "qq" ? "QQ" : "微信";
    const cleanLabel = botLabel.trim() || `${displayName} 扫码机器人 (${cleanBotId})`;
    await onCreateAccount({
      platform: boundPlatform,
      botId: cleanBotId,
      botLabel: cleanLabel,
      agentId: agentId.trim() || defaultAgentId || "default_agent",
      autoSession,
      sessionGranularity,
      groupJoinPolicy,
      defaultOn: "mention",
      defaultBack: boundPlatform === "qq" ? "reply" : "send",
      retainHistory,
      enabled: true,
      sessionId,
      config: {
        checklistCompleted: allChecked,
        viaQrScan: true,
        liveTransport: true,
        sessionGranularity,
        groupJoinPolicy,
      },
    });
    toastSuccess(`${displayName} 扫码接入完成，已自动注册到「我的机器人与群」`);
    setBotLabel("");
    onDone();
  };

  const handleTestConnection = async () => {
    const credentials = buildCredentials(platform, fieldValues);
    const effectiveBotId = resolvedBotId;
    if (!effectiveBotId && !(platform === "discord" && credentials?.botToken)) {
      toastError("请先填写机器人 ID 或密钥，再点击测试连接。");
      return;
    }
    setTesting(true);
    try {
      const cleanApiBaseUrl = apiBaseUrl.trim();
      const cleanGatewayUrl = gatewayUrl.trim();
      const res = await testWorldAccountConnection({
        platform,
        botId: effectiveBotId,
        botLabel: botLabel.trim() || `${guide.displayName} 机器人`,
        agentId: agentId.trim(),
        ...(credentials ? { credentials, liveProbe: true } : {}),
        ...(cleanApiBaseUrl ? { apiBaseUrl: cleanApiBaseUrl } : {}),
        ...(cleanGatewayUrl ? { gatewayUrl: cleanGatewayUrl } : {}),
      });
      setDiagnostic(res);
      const detectedId =
        (res.botId && res.botId !== "discord-pending" ? res.botId.trim() : "") ||
        extractIdFromIdentityLabel(res.identityLabel);
      if (detectedId && !fieldValues.appId?.trim() && !fieldValues.botId?.trim()) {
        setProbedBotId(detectedId);
      }
      if (res.ok && !botLabel.trim()) {
        const autoName = extractDisplayNameFromIdentityLabel(res.identityLabel);
        if (autoName) setBotLabel(autoName);
      }
      if (res.ok) {
        toastSuccess("连接测试通过！请点击「保存并启用机器人」使其正式上线。");
      } else {
        toastError(res.fixHint || res.summary);
      }
    } catch (err) {
      toastError(friendlyWorldError(err, "连接测试失败，请检查填写内容后重试。"));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async () => {
    const cleanBotId = resolvedBotId;
    const cleanLabel =
      botLabel.trim() ||
      (cleanBotId ? `${guide.displayName} 机器人 (${cleanBotId})` : `${guide.displayName} 机器人`);
    const credentials = buildCredentials(platform, fieldValues);
    const cleanApiBaseUrl = apiBaseUrl.trim();
    const cleanGatewayUrl = gatewayUrl.trim();
    const githubInstallationId =
      platform === "github" ? (fieldValues.installationId || "").trim() : "";
    const githubRepos = platform === "github" ? parseRepoList(fieldValues.repos) : [];

    await onCreateAccount({
      platform,
      botId: cleanBotId,
      botLabel: cleanLabel,
      agentId: agentId.trim(),
      autoSession,
      sessionGranularity,
      groupJoinPolicy,
      defaultOn: "mention",
      defaultBack: platform === "qq" ? "reply" : "send",
      retainHistory,
      enabled: true,
      sessionId,
      ...(credentials ? { credentials } : {}),
      config: {
        checklistCompleted: allChecked,
        liveTransport,
        sessionGranularity,
        groupJoinPolicy,
        ...(githubInstallationId ? { installationId: githubInstallationId } : {}),
        ...(githubRepos.length > 0 ? { repos: githubRepos } : {}),
        ...(cleanApiBaseUrl ? { apiBaseUrl: cleanApiBaseUrl } : {}),
        ...(cleanGatewayUrl ? { gatewayUrl: cleanGatewayUrl } : {}),
      },
    });

    if (initialChatLabel.trim() !== "") {
      const chatSlug = initialChatLabel.trim().replace(/\s+/g, "-");
      const topic = initialTopicLabel.trim();
      const scopeKey = topic
        ? `${platform}/${cleanBotId}/group/${chatSlug}/topic/${topic.replace(/\s+/g, "-")}`
        : `${platform}/${cleanBotId}/group/${chatSlug}`;
      await onCreateInitialBinding({
        scopeKey,
        sessionId,
        botId: cleanBotId,
        platform,
        chatKind: "group",
        chatLabel: initialChatLabel.trim(),
        ...(topic ? { topicLabel: topic } : {}),
        on: "mention",
        observe: false,
        back: platform === "qq" ? "reply" : "send",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory,
      });
    }

    setFieldValues({});
    setBotLabel("");
    setApiBaseUrl("");
    setGatewayUrl("");
    setInitialChatLabel("");
    setInitialTopicLabel("");
    setDiagnostic(null);
    onDone();
  };

  return (
    <div className="space-y-3">
      {/* Step 1: Choose platform */}
      <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="text-xs font-semibold text-fg">第 1 步：选聊天软件或外部系统</div>
          <span className="text-[11px] text-fg-muted">支持 5 款 IM 与 GitHub 非 IM 代码仓</span>
        </div>
        <div
          role="group"
          aria-label="选择要接入的平台"
          className="grid grid-cols-2 gap-1 rounded-control bg-control-well p-1 sm:grid-cols-3"
        >
          {(
            [
              { value: "qq", label: "QQ" },
              { value: "feishu", label: "飞书" },
              { value: "telegram", label: "Telegram" },
              { value: "discord", label: "Discord" },
              { value: "wechat", label: "微信" },
              {
                value: "github",
                label: "GitHub（代码仓）",
                ariaLabel: "GitHub",
                tag: "非 IM 外部系统",
              },
            ] as ReadonlyArray<{
              value: WizardPlatform;
              label: string;
              ariaLabel?: string;
              tag?: string;
            }>
          ).map((opt) => {
            const active = platform === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-label={opt.ariaLabel}
                aria-pressed={active}
                onClick={() => handlePlatformChange(opt.value)}
                className={`flex items-center justify-center gap-1 rounded-[max(0px,calc(var(--ui-radius-control)_-_var(--ui-space-unit)))] px-2 py-1.5 text-xs transition-colors duration-150 ${
                  active
                    ? "bg-control-choice font-medium text-fg shadow-sm"
                    : "text-fg-muted hover:bg-control-hover hover:text-fg"
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {opt.tag && (
                  <span className="hidden shrink-0 rounded bg-surface-subtle px-1 py-0.5 text-[10px] font-normal text-fg-muted sm:inline">
                    {opt.tag}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/50 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-fg">{guide.displayName} 接入说明</span>
              {platform === "github" && (
                <Badge tone="neutral" size="sm">
                  非 IM 外部系统
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {guide.helpUrl && (
                <a
                  href={guide.helpUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center rounded-control border border-line bg-surface px-2 py-1 text-[11px] font-medium text-accent hover:bg-surface-subtle"
                >
                  {guide.helpLabel || "前往开放平台获取密钥 ↗"}
                </a>
              )}
            </div>
          </div>

          <p className="text-xs leading-relaxed text-fg-subtle">{guide.tagline}</p>

          <div className="flex flex-wrap gap-1">
            {guide.capabilitiesSummary.map((cap) => (
              <Badge key={cap} tone="neutral" size="sm">
                {cap}
              </Badge>
            ))}
          </div>

          <Notice tone="info">{guide.friendlyHint}</Notice>

          {/* Compact collapsible permission checklist */}
          <details className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs">
            <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-medium text-fg-subtle">
              <span>准备清单（勾选确认不踩坑）</span>
              <Badge tone={allChecked ? "success" : "attention"} size="sm">
                已完成 {checkedCount} / {guide.checklist.length}
              </Badge>
            </summary>
            <div className="mt-2 space-y-1.5">
              {guide.checklist.map((item) => (
                <label
                  key={item.id}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/60 bg-surface-subtle/40 px-2 py-1.5 text-xs hover:bg-surface-subtle"
                >
                  <Checkbox
                    checked={checked[item.id] === true}
                    onChange={(next) =>
                      setChecked((prev) => ({ ...prev, [item.id]: next }))
                    }
                  />
                  <div className="min-w-0">
                    <div className="font-medium text-fg">{item.title}</div>
                    <div className="mt-0.5 text-[11px] text-fg-muted">{item.detail}</div>
                  </div>
                </label>
              ))}
            </div>
          </details>
        </div>
      </div>

      {/* Step 2: Unified QR Scan or Credentials & Diagnostic */}
      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-fg">
            {isQrOnlyStep
              ? `第 2 步：扫码连接 ${guide.displayName} 机器人`
              : "第 2 步：填机器人信息并测一测"}
          </div>
          <span className="text-[11px] text-fg-muted">凭据只保存在本机电脑，安全不外泄</span>
        </div>

        {/* QQ 2-tab switch: QR Scan vs Manual Credentials */}
        {platform === "qq" && (
          <div className="min-w-0 overflow-x-auto">
            <Segmented<QQAuthMode>
              cols={2}
              value={qqAuthMode}
              onChange={(mode) => {
                setQqAuthMode(mode);
                setDiagnostic(null);
              }}
              options={[
                { value: "qr", label: "📱 手机扫码一键接入（推荐）", shortLabel: "📱 手机扫码接入" },
                { value: "manual", label: "🔑 手动填 App ID 与密钥", shortLabel: "🔑 手动填密钥" },
              ]}
            />
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <FieldLabel>给机器人起个好记的名字</FieldLabel>
            <Input
              value={botLabel}
              onChange={(e) => setBotLabel(e.target.value)}
              placeholder={`例如：我的 ${guide.displayName} 助手`}
            />
          </div>

          <div className="space-y-1">
            <FieldLabel required>由哪个 AI 助手（Agent）来回复</FieldLabel>
            {agents.length > 0 ? (
              <select
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2.5 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                {agents.map((a) => (
                  <option key={a.agentId} value={a.agentId}>
                    {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                placeholder="例如：default_agent"
              />
            )}
          </div>
        </div>

        {platform === "qq" && qqAuthMode === "qr" ? (
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="text-xs leading-relaxed text-fg-subtle">
              点击下方按钮生成二维码，用手机 QQ 扫一扫即可完成授权，无需手抄 App ID 与 App Secret。扫码成功后会自动注册到「我的机器人与群」。
            </div>
            <QQScanConnect
              sessionId={sessionId}
              enabled={false}
              onBound={(binding) => void handleQrBound("qq", binding)}
            />
          </div>
        ) : platform === "wechat" ? (
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="text-xs leading-relaxed text-fg-subtle">
              点击下方按钮生成微信扫码二维码，用手机微信扫一扫确认授权即可自动接入，无需切换旧版通道。
            </div>
            <WeChatScanConnect
              sessionId={sessionId}
              enabled={false}
              bound={hasWechatAccount}
              onBound={(binding) => void handleQrBound("wechat", binding)}
            />
          </div>
        ) : (
          <>
            {guide.fields.map((field) => (
              <div key={field.key} className="space-y-1">
                <FieldLabel required={field.required}>{field.label}</FieldLabel>
                <Input
                  type={field.secret ? "password" : "text"}
                  value={fieldValues[field.key] ?? ""}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setFieldValues((prev) => ({ ...prev, [field.key]: nextVal }));
                    if (field.key === "botToken" || field.key === "token" || field.key === "appId") {
                      setProbedBotId("");
                    }
                  }}
                  placeholder={field.placeholder}
                />
                {field.hint && <div className="text-[11px] text-fg-muted">{field.hint}</div>}
              </div>
            ))}

            {/* Collapsed by default so beginners never see endpoint jargon */}
            <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-2 text-xs">
              <summary className="cursor-pointer select-none font-medium text-fg-subtle">
                高级：实时连接与自定义接口地址（选填）
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-fg">保存后自动建立长连接</div>
                    <div className="text-[11px] text-fg-muted">
                      开启后保存凭据即自动在线收发消息；关闭则仅作本地演示。
                    </div>
                  </div>
                  <Switch checked={liveTransport} onChange={setLiveTransport} />
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1">
                    <FieldLabel>自定义 API 地址（选填）</FieldLabel>
                    <Input
                      aria-label="自定义 API 地址"
                      value={apiBaseUrl}
                      onChange={(e) => setApiBaseUrl(e.target.value)}
                      placeholder="留空使用官方默认接口"
                    />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <FieldLabel>自定义网关地址（选填）</FieldLabel>
                    <Input
                      aria-label="自定义网关地址"
                      value={gatewayUrl}
                      onChange={(e) => setGatewayUrl(e.target.value)}
                      placeholder="留空使用官方默认网关"
                    />
                  </div>
                </div>
              </div>
            </details>

            {/* Inline Staged Diagnostic Test */}
            <WorldDiagnosticCard
              botLabel={botLabel.trim() || `${guide.displayName} 新机器人`}
              diagnostic={diagnostic}
              testing={testing}
              testButtonLabel="先测试连接"
              onRunTest={() => void handleTestConnection()}
            />

            {diagnostic?.ok && !isQrOnlyStep && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ok/35 bg-ok/10 px-2.5 py-2 text-xs">
                <div className="min-w-0 text-ok">
                  ✅ <strong>连接测试已通过！</strong>
                  <span className="ml-1 text-fg-subtle">
                    还未保存生效，点右侧按钮立即上线
                    {resolvedBotId ? `（已识别机器人 ID：${resolvedBotId}）` : ""}。
                  </span>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!canSubmit}
                  onClick={() => void handleSubmit()}
                >
                  {busy ? "正在保存…" : "立即保存并启用机器人"}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Step 3: Auto-discover groups + simple switches */}
      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <div className="text-xs font-semibold text-fg">第 3 步：群聊怎么自动出现？</div>

        <Notice tone="info">
          <strong>不用手填复杂的群 ID！</strong>
          保存后把机器人拉进群发一句话，那个群就会自动出现在「我的机器人与群」里（默认不会乱插嘴，等你绑定对话后才会开始回复）。
        </Notice>

        {/* First-Time Group Join Policy Toggle (1F Zero-Spam Default) */}
        <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-xs font-medium text-fg">新拉进陌生群时的行为</span>
            <Badge
              tone={groupJoinPolicy === "discover_only" ? "success" : "attention"}
              size="sm"
            >
              {groupJoinPolicy === "discover_only" ? "先静默发现（防社死）" : "自动建对话回复"}
            </Badge>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              aria-pressed={groupJoinPolicy === "discover_only"}
              aria-label="先静默发现再通知我（防社死推荐）"
              onClick={() => setGroupJoinPolicy("discover_only")}
              className={`rounded-lg border p-2.5 text-left transition-colors ${
                groupJoinPolicy === "discover_only"
                  ? "border-accent bg-accent/10"
                  : "border-line/70 bg-surface hover:bg-surface-subtle/70"
              }`}
            >
              <div className="text-xs font-medium text-fg">
                先静默发现再通知我（防社死推荐）
              </div>
              <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
                陌生群首次发消息时仅静默登记并提醒你确认，绝不在陌生大群突然插话。
              </div>
            </button>
            <button
              type="button"
              aria-pressed={groupJoinPolicy === "auto_session"}
              aria-label="自动建对话并按规则回复"
              onClick={() => setGroupJoinPolicy("auto_session")}
              className={`rounded-lg border p-2.5 text-left transition-colors ${
                groupJoinPolicy === "auto_session"
                  ? "border-accent bg-accent/10"
                  : "border-line/70 bg-surface hover:bg-surface-subtle/70"
              }`}
            >
              <div className="text-xs font-medium text-fg">自动建对话并按规则回复</div>
              <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
                收到新群消息后立即自动分配 AI 对话并按默认规则开始响应。
              </div>
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">新群 / 新话题自动开启对话</div>
            <div className="text-[11px] text-fg-muted">
              关闭时更安全（新群先等你确认再回复）；开启后收到消息会自动分配 AI 对话。
            </div>
          </div>
          <Switch
            aria-label="新群自动开独立对话"
            checked={autoSession}
            onChange={setAutoSession}
          />
        </div>

        {autoSession && (
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/35 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-medium text-fg">对话隔离粒度</span>
              <Badge
                tone={sessionGranularity === "per_account" ? "info" : "neutral"}
                size="sm"
              >
                {sessionGranularity === "per_account"
                  ? "🧭 整号单会话 · 原路回发"
                  : "🔒 按群独立会话"}
              </Badge>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                aria-pressed={sessionGranularity === "per_channel"}
                aria-label="每个群 / 话题独立对话（默认推荐）"
                onClick={() => setSessionGranularity("per_channel")}
                className={`rounded-lg border p-2.5 text-left transition-colors ${
                  sessionGranularity === "per_channel"
                    ? "border-accent bg-accent/10"
                    : "border-line/70 bg-surface hover:bg-surface-subtle/70"
                }`}
              >
                <div className="text-xs font-medium text-fg">
                  🔒 每个群 / 话题独立对话（默认推荐）
                </div>
                <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
                  不同群聊、子帖或 Issue 各自独立记忆，互不串话。
                </div>
              </button>
              <button
                type="button"
                aria-pressed={sessionGranularity === "per_account"}
                aria-label="整号共用一个对话（自动原路回发）"
                onClick={() => setSessionGranularity("per_account")}
                className={`rounded-lg border p-2.5 text-left transition-colors ${
                  sessionGranularity === "per_account"
                    ? "border-accent bg-accent/10"
                    : "border-line/70 bg-surface hover:bg-surface-subtle/70"
                }`}
              >
                <div className="text-xs font-medium text-fg">
                  🧭 整号共用一个对话（自动原路回发）
                </div>
                <div className="mt-1 text-[11px] leading-relaxed text-fg-muted">
                  这个机器人收到的所有聊天汇总到同一个 AI 对话里，但回复时依然严格发回发消息的那个群或话题。
                </div>
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">默认保存本机聊天记录</div>
            <div className="text-[11px] text-fg-muted">
              默认关闭以保护隐私；打开后会在本机电脑保存最近聊天记录方便回看。
            </div>
          </div>
          <Switch checked={retainHistory} onChange={setRetainHistory} />
        </div>

        {/* Collapsible offline test group creation (manual mode) */}
        {!isQrOnlyStep && (
          <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-2 text-xs">
            <summary className="cursor-pointer select-none font-medium text-fg-subtle">
              高级：先提前建一个测试群（离线体验用）
            </summary>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <FieldLabel>测试群名称（可选）</FieldLabel>
                <Input
                  value={initialChatLabel}
                  onChange={(e) => setInitialChatLabel(e.target.value)}
                  placeholder="例如：产品讨论群"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel>话题 / 子线程（可选）</FieldLabel>
                <Input
                  value={initialTopicLabel}
                  onChange={(e) => setInitialTopicLabel(e.target.value)}
                  placeholder="例如：发布讨论"
                />
              </div>
            </div>
          </details>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {isQrOnlyStep ? (
            <span className="text-[11px] text-fg-muted">
              在上方完成扫码确认后，机器人会自动保存并启用，无需再点保存。
            </span>
          ) : (
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {busy ? "正在保存…" : "保存并启用机器人"}
            </Button>
          )}
        </div>
      </div>

      {/* Collapsible Troubleshooting */}
      {guide.troubleshooting.length > 0 && (
        <details className="rounded-xl border border-line/80 bg-surface-subtle/40 px-3 py-2 text-xs">
          <summary className="cursor-pointer select-none font-medium text-fg-subtle">
            常见卡壳问题排查（{guide.troubleshooting.length} 条）
          </summary>
          <div className="mt-2 space-y-2">
            {guide.troubleshooting.map((item, idx) => (
              <div
                key={`${item.symptom}-${idx}`}
                className="space-y-0.5 rounded-lg border border-line/60 bg-surface p-2 text-[11px]"
              >
                <div className="font-medium text-fg">❓ {item.symptom}</div>
                <div className="text-fg-muted">原因：{item.cause}</div>
                <div className="text-fg-subtle">解决办法：{item.fix}</div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
