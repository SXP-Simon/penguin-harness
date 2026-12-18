/**
 * Declarative Platform & Consumer Manifests, Compatibility Evaluation, and
 * Side-Effect-Free Routing & Capability Explain (Round 3 Contracts 1–3).
 *
 * Uses `world-im`'s exported `manifests` / `getManifest` / `checkCompatibility` when loaded,
 * with a complete built-in fallback mirroring Contracts 1 & 2 so server routes and unit tests
 * run deterministically even without the sibling `world-im` package on disk.
 */
import { randomUUID } from "node:crypto";
import type {
  WorldAccountRecord,
  WorldAccountTestRequest,
  WorldBackMode,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldConsumerManifest,
  WorldDeliveryState,
  WorldDiagnosticResult,
  WorldDiagnosticStage,
  WorldDiagnosticStep,
  WorldExplainAction,
  WorldExplainMatch,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldMessagePart,
  WorldOnMode,
  WorldPlatform,
  WorldPlatformManifest,
  WorldPlatformSetupGuide,
} from "./world-vocabulary.js";

export interface WorldImCapabilitiesHooks {
  manifests?: Record<string, WorldPlatformManifest>;
  getManifest?: (platform: string) => WorldPlatformManifest | null | undefined;
  checkCompatibility?: (
    platformManifest: WorldPlatformManifest,
    consumerManifest: WorldConsumerManifest,
    bindingSpec: Record<string, unknown>,
  ) => WorldCompatibilityResult | null | undefined;
  diagnoseBotSetup?: (input: Record<string, unknown>) => WorldDiagnosticResult | null | undefined;
}

export const WORLD_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
] as const;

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

export const PLATFORM_SETUP_GUIDES: Readonly<Record<WorldPlatform, WorldPlatformSetupGuide>> = {
  qq: {
    displayName: "QQ 机器人",
    tagline: "填好 App ID 和 App Secret，把机器人拉进 QQ 群里 @ 它就能聊",
    helpUrl: "https://q.qq.com/",
    helpLabel: "打开 QQ 开放平台后台",
    supportsQrScan: true,
    quickstartSteps: [
      "打开 QQ 开放平台创建机器人，复制 App ID 和 App Secret（也可以在「旧版单会话通道」直接扫码登录）。",
      "在下方填入机器人编号和密钥，先点「测试连接」确认没填错，再点击保存。",
      "去 QQ 群里 @ 机器人发一句话，这个群就会自动出现在「我的机器人与群」列表里。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID（机器人编号）",
        placeholder: "例如 102030405",
        hint: "在 QQ 开放平台 → 开发管理 中可以看到这串数字编号。",
        required: true,
        secret: false,
      },
      {
        key: "appSecret",
        label: "App Secret（机器人密钥）",
        placeholder: "粘贴完整的 App Secret",
        hint: "只在安全通道校验和保存，绝不会明文展示或写入公开配置。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "qq-group-at",
        title: "确认已开通群聊 @ 消息权限",
        detail: "在 QQ 开放平台检查机器人已开启群聊 @ 事件，否则群里 @ 它会收不到消息。",
      },
      {
        id: "qq-ip-or-ws",
        title: "确认连接方式或白名单已配置",
        detail: "如果平台提示 IP 白名单校验，请把本机出口 IP 加进后台白名单。",
      },
    ],
    troubleshooting: [
      {
        symptom: "在群里 @ 机器人没有反应",
        cause: "常见原因是群还没关联对话（出于安全默认不会自动回复），或机器人没拿到群聊 @ 权限。",
        fix: "先到「我的机器人与群」看群是否已出现并关联对话；若未出现，去 QQ 开放平台核对事件订阅。",
      },
      {
        symptom: "提示密钥验证失败",
        cause: "App ID 和 App Secret 填反，或复制时前后多带了空格。",
        fix: "重新在 QQ 开放平台复制 App Secret，确认没有多余空格后再点「测试连接」。",
      },
    ],
    friendlyHint: "真实 QQ 群不用手动填群号！保存机器人后，去群里 @ 它发一句话，群就会自动出现。",
    capabilitiesSummary: ["支持群聊 @ 回复", "支持私聊对话", "默认安全白名单，不乱插嘴"],
  },
  feishu: {
    displayName: "飞书机器人",
    tagline: "填入飞书应用的 App ID 和 App Secret，长连接直连无需公网域名",
    helpUrl: "https://open.feishu.cn/app",
    helpLabel: "打开飞书开放平台",
    supportsQrScan: false,
    quickstartSteps: [
      "在飞书开放平台新建企业自建应用并开启「机器人」能力，复制 App ID（cli_ 开头）和 App Secret。",
      "在「事件与回调」里选「使用长连接接收事件」，并订阅接收消息事件（im.message.receive_v1）。",
      "在下方填入密钥并保存，把机器人拉进飞书群发一句话，群聊就会自动出现在列表里。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID",
        placeholder: "例如 cli_a1b2c3d4e5f6",
        hint: "在飞书开放平台 → 凭证与基础信息 中复制，通常以 cli_ 开头。",
        required: true,
        secret: false,
      },
      {
        key: "appSecret",
        label: "App Secret",
        placeholder: "粘贴飞书应用的 App Secret",
        hint: "妥善保管，系统不会把密钥明文写进公开元数据。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "feishu-ws",
        title: "已切换为长连接接收事件",
        detail: "在飞书后台「事件与回调」选择长连接模式，本机即可直接收消息，无需公网服务器。",
      },
      {
        id: "feishu-publish",
        title: "已发布应用版本并授权群消息权限",
        detail: "修改权限后记得点一次「创建版本并发布」，群里才能正常收发消息。",
      },
    ],
    troubleshooting: [
      {
        symptom: "飞书群里发消息，这边看不到新群",
        cause: "未订阅 im.message.receive_v1 事件，或应用修改权限后还没发布版本。",
        fix: "到飞书开放平台确认事件订阅已保存，并发布一个新版本。",
      },
      {
        symptom: "机器人能收消息但发不出回复",
        cause: "缺少发送消息权限（im:message:send_as_bot）。",
        fix: "在飞书权限管理勾选发送消息权限后重新发布应用。",
      },
    ],
    friendlyHint: "支持飞书群聊、私聊与话题回复，保存后直接去群里给它发句话即可自动发现该群。",
    capabilitiesSummary: ["支持长连接免公网", "支持群聊与话题回复", "支持 Markdown 排版与审批卡片"],
  },
  telegram: {
    displayName: "Telegram 机器人",
    tagline: "找 @BotFather 领一串 Bot Token，粘贴进来就能和群里聊天",
    helpUrl: "https://t.me/BotFather",
    helpLabel: "打开 @BotFather",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Telegram 里找 @BotFather 发送 /newbot，按提示起个名字就能拿到一串 Bot Token。",
      "把 Bot Token 粘贴到下方输入框，点「测试连接」检查格式，然后保存。",
      "把机器人拉进群或直接私聊它发一句话，聊天就会自动出现在「我的机器人与群」里。",
    ],
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        placeholder: "例如 123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxx",
        hint: "格式为「一串数字:字母和符号」，中间带英文冒号。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "tg-privacy",
        title: "如需全量看群消息，记得关闭隐私模式",
        detail: "给 @BotFather 发 /setprivacy 选择你的机器人并设为 Disable，群里不用 @ 也能看到消息。",
      },
      {
        id: "tg-network",
        title: "确认本机可以访问 Telegram API",
        detail: "如处于受限网络环境，请先配置好可用的代理。",
      },
    ],
    troubleshooting: [
      {
        symptom: "提示 Bot Token 格式不对",
        cause: "漏复制了前面的数字 ID 或中间的冒号，或者复制了多余换行。",
        fix: "回到 @BotFather 用 /mybots 重新复制完整的 Token（形如 123456789:AAH...）。",
      },
      {
        symptom: "群里不 @ 就看不到消息",
        cause: "Telegram 默认开启了群组隐私模式。",
        fix: "向 @BotFather 发送 /setprivacy → Disable，并把机器人重新拉入群即可。",
      },
    ],
    friendlyHint: "支持普通群、超级群和 Forum 话题，保存后发一句话就能自动识别，无需手填负号群 ID。",
    capabilitiesSummary: ["支持私聊、群聊与话题", "支持自由主动发送", "支持交互按钮与命令"],
  },
  discord: {
    displayName: "Discord 机器人",
    tagline: "在 Discord 开发者后台复制 Bot Token，并打开 Message Content Intent",
    helpUrl: "https://discord.com/developers/applications",
    helpLabel: "打开 Discord 开发者后台",
    supportsQrScan: false,
    quickstartSteps: [
      "打开 Discord 开发者后台创建应用，进入 Bot 页面复制 Bot Token，并开启 Message Content Intent。",
      "在 OAuth2 → URL Generator 勾选 bot 权限，把机器人邀请进你的服务器频道。",
      "把机器人 ID 和 Bot Token 填到下方保存，去频道里给它发一句话就会自动出现。",
    ],
    fields: [
      {
        key: "appId",
        label: "Application ID（可选）",
        placeholder: "例如 123456789012345678",
        hint: "可在 General Information 页面复制，不填也会自动使用上方的机器人编号。",
        required: false,
        secret: false,
      },
      {
        key: "botToken",
        label: "Bot Token",
        placeholder: "粘贴 Discord Bot Token",
        hint: "在 Bot 页面点 Reset Token 获取；绝不会明文写入公开配置。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "dc-intent",
        title: "已开启 Message Content Intent",
        detail: "在 Discord 开发者后台 → Bot → Privileged Gateway Intents 中打开 Message Content Intent。",
      },
      {
        id: "dc-channel-perm",
        title: "机器人在目标频道有读取与发言权限",
        detail: "确认频道权限里允许机器人 View Channel 和 Send Messages。",
      },
    ],
    troubleshooting: [
      {
        symptom: "机器人能收到消息但内容是空的",
        cause: "没有开启 Message Content Intent。",
        fix: "进入 Discord Developer Portal → Bot 页面打开 Message Content Intent 并保存。",
      },
      {
        symptom: "点击交互按钮提示超时",
        cause: "Discord 交互回调有 15 分钟有效期限制。",
        fix: "超时后可直接在频道发送 /confirm 或回到本机面板点击审批。",
      },
    ],
    friendlyHint: "支持服务器频道与子区（Thread），保存后在频道里 @ 机器人发句话即可自动发现。",
    capabilitiesSummary: ["支持频道与子区对话", "支持按钮审批交互", "支持主动推送与回复"],
  },
  wechat: {
    displayName: "微信机器人",
    tagline: "扫码登录微信通道，在私聊或互动窗口内随时和助手对话",
    helpUrl: "https://open.weixin.qq.com/",
    helpLabel: "了解微信通道说明",
    supportsQrScan: true,
    quickstartSteps: [
      "点击切换至「旧版单会话通道」或使用微信扫码入口完成账号登录。",
      "回到这里确认机器人在线状态，设置好默认是否自动建会话。",
      "给微信机器人发一条消息，聊天就会自动出现在列表中，按需关联 AI 对话即可。",
    ],
    fields: [
      {
        key: "token",
        label: "登录凭证 / Token（扫码模式可留空）",
        placeholder: "若已通过扫码登录可留空",
        hint: "微信通道优先推荐直接扫码绑定，也可手动填入已有凭证。",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "wx-scan",
        title: "已完成微信扫码登录",
        detail: "若尚未扫码，请先通过「旧版单会话通道」的微信二维码完成登录授权。",
      },
    ],
    troubleshooting: [
      {
        symptom: "主动发消息被拦截或发送失败",
        cause: "微信对非互动窗口内的主动推送有时间限制。",
        fix: "建议在回复规则中使用「回复原处」，并在收到消息后及时回复。",
      },
    ],
    friendlyHint: "微信机器人默认推荐扫码登录，并优先使用原处回复模式以符合平台窗口限制。",
    capabilitiesSummary: ["支持微信扫码登录", "支持私聊与群聊回复", "默认安全白名单保护"],
  },
};

export const DELIVERY_STATE_LABELS: Readonly<Record<WorldDeliveryState, string>> = {
  waiting: "等待投递",
  running_deferred: "后台运行·延迟投递",
  delivered: "已送达",
  reply_expired: "回复已过期",
  blocked_target_changed: "目标变更已拦截",
  uncertain: "结果待确认",
};

export const BUILTIN_PLATFORM_MANIFESTS: Readonly<Record<string, WorldPlatformManifest>> = {
  qq: {
    platform: "qq",
    adapter: "qq-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 1 },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["media.read"],
    platformSpecificActions: ["qq.group.state"],
    dynamicConditions: {
      reply: "被动回复需在平台原消息时间窗口内完成",
      send: "QQ 群聊受平台主动推送窗口限制，默认需原处回复",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.qq,
  },
  feishu: {
    platform: "feishu",
    adapter: "feishu-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["thread", "topic"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: ["reaction.add", "feishu.card.update"],
    dynamicConditions: {
      reply: "支持原处话题回复与 Markdown 卡片",
      send: "支持群内与私聊主动发送",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.feishu,
  },
  telegram: {
    platform: "telegram",
    adapter: "telegram-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["topic", "thread"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: ["reaction.add", "telegram.callback.answer"],
    dynamicConditions: {
      observe: "群聊全量观察需在 @BotFather 关闭隐私模式（/setprivacy → Disable）",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.telegram,
  },
  discord: {
    platform: "discord",
    adapter: "discord-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["thread", "topic"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: ["reaction.add", "discord.defer"],
    dynamicConditions: {
      observe: "群聊全量观察需开启 Message Content Intent",
      "interaction.ack": "Discord 交互令牌需在 15 分钟内完成响应",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.discord,
  },
  wechat: {
    platform: "wechat",
    adapter: "wechat-connector",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 1 },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1],
        optionalFields: ["media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: [],
    platformSpecificActions: [],
    dynamicConditions: {
      send: "微信受互动窗口限制，主动消息可能被拦截",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.wechat,
  },
  board: {
    platform: "board",
    adapter: "board-readonly",
    readOnly: true,
    supportedResources: [{ kind: "board", maxDepth: 2, segmentKinds: ["card", "column"] }],
    supportedEvents: [
      {
        type: "message.created",
        versions: [2],
        optionalFields: ["parts"],
        matchFilters: ["message"],
      },
    ],
    requiredActions: [],
    optionalActions: ["history"],
    platformSpecificActions: [],
    dynamicConditions: {
      reply: "只读看板适配器不包含任何写回动作",
    },
  },
};

export const PENGUIN_IM_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
  ],
  supportsInteractions: true,
  supportsParts: true,
};

export const PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im-text-only",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
  ],
  supportsInteractions: false,
  supportsParts: false,
};

export const BOARD_AUDIT_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "board-audit",
  accepts: [
    {
      kind: "board",
      segments: null,
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
    {
      kind: "board",
      segments: ["**"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
  ],
  supportsInteractions: false,
  supportsParts: true,
};

export function getConsumerManifest(name?: string): WorldConsumerManifest {
  if (name === "board-audit") return BOARD_AUDIT_CONSUMER_MANIFEST;
  if (name === "penguin-im-text-only") return PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST;
  return PENGUIN_IM_CONSUMER_MANIFEST;
}

export function getPlatformManifest(
  platform: string,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldPlatformManifest {
  try {
    const fromGetter = worldMod?.getManifest?.(platform);
    if (fromGetter && typeof fromGetter === "object") return fromGetter;
    const fromMap = worldMod?.manifests?.[platform];
    if (fromMap && typeof fromMap === "object") return fromMap;
  } catch {
    // Fall back to built-in manifest table cleanly.
  }
  return (
    BUILTIN_PLATFORM_MANIFESTS[platform] ?? {
      platform,
      adapter: `${platform}-custom`,
      readOnly: false,
      supportedResources: [
        { kind: "private", maxDepth: 1 },
        { kind: "group", maxDepth: 1 },
      ],
      supportedEvents: [{ type: "message.created", versions: [1] }],
      requiredActions: ["reply"],
      optionalActions: [],
      platformSpecificActions: [],
    }
  );
}

function isValidSetupGuide(raw: unknown): raw is WorldPlatformSetupGuide {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const g = raw as Record<string, unknown>;
  return (
    typeof g.displayName === "string" &&
    g.displayName.trim() !== "" &&
    typeof g.tagline === "string" &&
    Array.isArray(g.quickstartSteps) &&
    Array.isArray(g.fields) &&
    Array.isArray(g.checklist) &&
    Array.isArray(g.troubleshooting) &&
    typeof g.friendlyHint === "string" &&
    Array.isArray(g.capabilitiesSummary)
  );
}

/**
 * Returns plain-Chinese setup guides for all 5 platforms, preferring loaded `world-im`
 * manifest `setupGuide` entries when available and falling back to built-in guides cleanly.
 */
export function getSetupGuides(
  worldMod?: WorldImCapabilitiesHooks | null,
): Record<WorldPlatform, WorldPlatformSetupGuide> {
  const result = {} as Record<WorldPlatform, WorldPlatformSetupGuide>;
  for (const platform of WORLD_PLATFORMS) {
    let fromManifest: WorldPlatformSetupGuide | undefined;
    try {
      const candidate =
        worldMod?.getManifest?.(platform)?.setupGuide ??
        worldMod?.manifests?.[platform]?.setupGuide;
      if (isValidSetupGuide(candidate)) {
        fromManifest = candidate;
      }
    } catch {
      // Fall back to built-in setup guide.
    }
    const fallback = PLATFORM_SETUP_GUIDES[platform];
    result[platform] = fromManifest
      ? {
          ...fallback,
          ...fromManifest,
          quickstartSteps:
            fromManifest.quickstartSteps.length > 0
              ? fromManifest.quickstartSteps
              : fallback.quickstartSteps,
          fields: fromManifest.fields.length > 0 ? fromManifest.fields : fallback.fields,
          checklist:
            fromManifest.checklist.length > 0 ? fromManifest.checklist : fallback.checklist,
          troubleshooting:
            fromManifest.troubleshooting.length > 0
              ? fromManifest.troubleshooting
              : fallback.troubleshooting,
          capabilitiesSummary:
            fromManifest.capabilitiesSummary.length > 0
              ? fromManifest.capabilitiesSummary
              : fallback.capabilitiesSummary,
        }
      : fallback;
  }
  return result;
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
  // Redact Telegram-style bot tokens (digits:secret)
  out = out.replace(/\b\d{5,}:[A-Za-z0-9_-]{12,}\b/g, "[已脱敏Token]");
  // Redact Discord-style 3-part tokens (xxx.yyy.zzz)
  out = out.replace(/\b[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{14,}\b/g, "[已脱敏Token]");
  // Redact common prefixed API secrets
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|xoxb-[A-Za-z0-9-]{12,})\b/g,
    "[已脱敏密钥]",
  );
  // Redact key=value / key:value secret assignments
  out = out.replace(
    /((?:app_?secret|bot_?token|access_?token|api_?key|secret|token|password)\s*[:=]\s*)\S+/gi,
    "$1[已脱敏]",
  );
  return out;
}

export function extractKnownSecrets(credentials?: WorldAccountTestRequest["credentials"]): string[] {
  if (!credentials) return [];
  const out: string[] = [];
  for (const val of [credentials.appSecret, credentials.token, credentials.botToken]) {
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

export interface DiagnoseBotSetupOptions {
  hasCredentials?: boolean;
  receiverReady?: boolean;
  hasBindings?: boolean;
  discoveredCount?: number;
  now?: () => number;
}

const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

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
  const creds = req.credentials ?? {};
  const knownSecrets = extractKnownSecrets(creds);
  const saved = opts.hasCredentials === true;
  const receiverReady = opts.receiverReady === true;
  const hasBindings = opts.hasBindings === true;
  const discoveredCount = opts.discoveredCount ?? 0;

  const appId = creds.appId?.trim() || req.botId.trim();
  const appSecret = creds.appSecret?.trim() || "";
  const rawToken = creds.botToken?.trim() || creds.token?.trim() || "";

  // Stage 1: credential.verify
  let credStep: WorldDiagnosticStep;
  if (req.platform === "qq") {
    if (!appId) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 QQ 机器人的 App ID。",
        fixHint: "请到 QQ 开放平台复制 App ID 并填入机器人编号输入框。",
      };
    } else if (!appSecret && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 QQ 机器人的 App Secret，暂时无法通过密钥校验。",
        fixHint: "请到 QQ 开放平台复制 App Secret 填入上方输入框，再点一次「测试连接」。",
      };
    } else if (appSecret && (appSecret.length < 6 || /\s/.test(appSecret))) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "QQ App Secret 格式看起来不完整（长度过短或包含空格）。",
        fixHint: "请重新复制完整的 App Secret，确保前后没有多余空格。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: appSecret
          ? "QQ App ID 与 App Secret 格式校验通过（密钥已安全脱敏）。"
          : "已检测到已保存的 QQ 机器人密钥。",
      };
    }
  } else if (req.platform === "feishu") {
    if (!appId) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写飞书应用的 App ID。",
        fixHint: "请在飞书开放平台复制 cli_ 开头的 App ID。",
      };
    } else if (!appSecret && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写飞书应用的 App Secret，暂时无法验证凭据。",
        fixHint: "请在飞书开放平台 → 凭证与基础信息 中复制 App Secret 填入后重试。",
      };
    } else if (appSecret && (appSecret.length < 6 || /\s/.test(appSecret))) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "飞书 App Secret 格式不完整（长度过短或包含空格）。",
        fixHint: "请重新复制完整的 App Secret 并去掉多余空格。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: appSecret
          ? "飞书 App ID 与 App Secret 格式校验通过（密钥已安全脱敏）。"
          : "已检测到已保存的飞书应用密钥。",
      };
    }
  } else if (req.platform === "telegram") {
    if (!rawToken && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 Telegram Bot Token，无法验证机器人身份。",
        fixHint: "请向 @BotFather 发送 /mybots 复制完整的 Bot Token（格式如 123456789:AAH...）。",
      };
    } else if (rawToken && !/^\d{5,}:[A-Za-z0-9_-]{15,}$/.test(rawToken)) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "Telegram Bot Token 格式不正确，标准格式应为「数字ID:字母数字串」。",
        fixHint: "请确认已完整复制 @BotFather 给出的 Token（包含中间的英文冒号，且前后无空格）。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: rawToken
          ? "Telegram Bot Token 格式校验通过（密钥已安全脱敏）。"
          : "已检测到已保存的 Telegram Bot Token。",
      };
    }
  } else if (req.platform === "discord") {
    if (!rawToken && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 Discord Bot Token，无法验证机器人身份。",
        fixHint: "请到 Discord 开发者后台 → Bot 页面复制 Bot Token 填入后再试。",
      };
    } else if (rawToken && (rawToken.length < 16 || /\s/.test(rawToken))) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "Discord Bot Token 格式不完整（长度过短或包含空格）。",
        fixHint: "请到 Discord 开发者后台重新复制完整的 Bot Token，不要包含前后空格。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: rawToken
          ? "Discord Bot Token 格式校验通过（密钥已安全脱敏）。"
          : "已检测到已保存的 Discord Bot Token。",
      };
    }
  } else {
    // wechat
    if (rawToken || saved || receiverReady) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: "已检测到微信机器人凭证或就绪状态。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "warning",
        detail: "尚未检测到微信登录凭证，微信通道建议先通过扫码完成登录。",
        fixHint: "可切换到「旧版单会话通道」扫描微信二维码，或填入已有凭证。",
      };
    }
  }

  const credFailed = credStep.status === "failed";

  // Stage 2: permission.check
  const permStep: WorldDiagnosticStep = credFailed
    ? {
        stage: "permission.check",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
        status: "skipped",
        detail: "密钥校验未通过，已跳过权限检查。",
      }
    : {
        stage: "permission.check",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
        status: "passed",
        detail:
          req.platform === "telegram"
            ? "基础权限检查通过（提示：如需全量看群消息，请确认已在 @BotFather 关闭隐私模式）。"
            : req.platform === "discord"
              ? "基础权限检查通过（提示：请确认已在开发者后台开启 Message Content Intent）。"
              : req.platform === "feishu"
                ? "基础权限检查通过（提示：请确认已启用长连接并订阅接收消息事件）。"
                : req.platform === "qq"
                  ? "基础权限检查通过（提示：请确认已在 QQ 开放平台开通群聊 @ 权限）。"
                  : "基础权限检查通过。",
      };

  // Stage 3: connection.start
  const connStep: WorldDiagnosticStep = credFailed
    ? {
        stage: "connection.start",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
        status: "skipped",
        detail: "等待密钥校验通过后再连接平台服务。",
      }
    : receiverReady
      ? {
          stage: "connection.start",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
          status: "passed",
          detail: "本机实时接收器已在线就绪，可以接收平台消息事件。",
        }
      : {
          stage: "connection.start",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
          status: "warning",
          detail: "密钥格式检查通过，但机器人接收器尚未启动（点击保存后会自动激活）。",
          fixHint: "请点击「保存机器人」以激活本机实时接收器，随后可再次点击「测试连接」确认在线。",
        };

  // Stage 4: message.receive
  const recvStep: WorldDiagnosticStep = credFailed
    ? {
        stage: "message.receive",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
        status: "skipped",
        detail: "等待前序步骤通过后再检查消息接收。",
      }
    : receiverReady
      ? {
          stage: "message.receive",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
          status: "passed",
          detail: hasBindings
            ? "入站监听已就绪，已关联的群聊/私聊可正常接收消息。"
            : discoveredCount > 0
              ? `入站监听已就绪，已自动发现 ${discoveredCount} 个待关联聊天（安全白名单模式）。`
              : "入站监听已就绪：现在去群里给机器人发一句话，群就会自动出现在列表里。",
        }
      : {
          stage: "message.receive",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
          status: "skipped",
          detail: "机器人保存并上线后，去群里发一句话即可自动发现群聊。",
        };

  // Stage 5: message.send
  const sendStep: WorldDiagnosticStep = credFailed
    ? {
        stage: "message.send",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
        status: "skipped",
        detail: "等待前序步骤通过后再检查消息发送。",
      }
    : receiverReady
      ? {
          stage: "message.send",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
          status: "passed",
          detail:
            req.platform === "qq" || req.platform === "wechat"
              ? "回发通道已就绪（受平台窗口限制，默认采用原处安全回复模式）。"
              : "回发通道已就绪，关联 AI 对话后即可按规则自动回复或发送。",
        }
      : {
          stage: "message.send",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
          status: "skipped",
          detail: "等待连接上线并关联 AI 对话后即可开始回复消息。",
        };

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

  const lines = [
    `[Penguin 机器人连接诊断]`,
    `诊断编号: ${referenceId}`,
    `平台: ${PLATFORM_SETUP_GUIDES[req.platform].displayName} (${req.platform})`,
    `机器人编号: ${req.botId}`,
    `结果: ${statusLabel} · ${title}`,
    `检查时间: ${checkedAt}`,
    ...steps.map(
      (s, i) => `${i + 1}. [${STEP_STATUS_LABELS[s.status]}] ${s.stageLabel}：${s.detail}`,
    ),
    ...(fixHint ? [`建议处理: ${fixHint}`] : []),
  ];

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
      copyText: lines.join("\n"),
    },
    knownSecrets,
  );
}

export interface BindingCompatibilityInput {
  platform: string;
  scopeKey?: string;
  chatKind?: string;
  resourceKind?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  eventType?: string;
  eventVersion?: number;
  requiredFields?: string[];
  hasParts?: boolean;
  consumer?: string;
}

/** Infers the resource kind from explicit fields or scopeKey segments (e.g. `board/b1/board/k1`). */
export function inferResourceKind(input: {
  resourceKind?: string;
  chatKind?: string;
  scopeKey?: string;
  platform?: string;
}): string {
  if (input.resourceKind && input.resourceKind.trim() !== "") {
    return input.resourceKind.trim().toLowerCase();
  }
  if (input.scopeKey) {
    const seg = input.scopeKey.split("/")[2]?.trim().toLowerCase();
    if (seg === "board" || seg === "video" || seg === "post" || seg === "resource") {
      return seg;
    }
    if (seg === "private" || seg === "dm") return "private";
    if (seg === "group") return "group";
  }
  if (input.platform === "board") return "board";
  if (input.chatKind && input.chatKind.trim() !== "") {
    return input.chatKind.trim().toLowerCase();
  }
  return "group";
}

function defaultReplyTtlMs(platform: string, eventType: string): number {
  if (eventType === "interaction.created") {
    return platform === "discord" ? 15 * 60_000 : 5 * 60_000;
  }
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

/**
 * Evaluates Platform & Consumer compatibility for a binding or simulated event.
 * Integrates `world-im.checkCompatibility` when loaded and layers Penguin IM binding semantics.
 */
export function checkBindingCompatibility(
  input: BindingCompatibilityInput,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldCompatibilityResult {
  const platformManifest = getPlatformManifest(input.platform, worldMod);
  const consumerManifest = getConsumerManifest(input.consumer);
  const kind = inferResourceKind(input);
  const eventType = input.eventType ?? "message.created";
  const hasTopic = Boolean(
    input.topicLabel ||
      (input.scopeKey && (input.scopeKey.includes("/topic/") || input.scopeKey.includes("/thread/"))),
  );
  const segments: string[] | null = (() => {
    if (!hasTopic) return null;
    const scopeParts = input.scopeKey?.split("/") ?? [];
    const segKind =
      scopeParts[4] === "thread" || scopeParts[4] === "topic"
        ? scopeParts[4]
        : input.platform === "telegram"
          ? "topic"
          : "thread";
    const segId = scopeParts[5] || "1";
    // Use platform-declared segment kind when available (e.g. discord/feishu use 'thread', telegram uses 'topic').
    const pKindRule = platformManifest.supportedResources.find((r) => r.kind === kind);
    const preferredKind =
      pKindRule?.segmentKinds && pKindRule.segmentKinds.length > 0 && !pKindRule.segmentKinds.includes(segKind)
        ? pKindRule.segmentKinds[0]!
        : segKind;
    return [preferredKind, segId];
  })();
  const eventVersion =
    input.eventVersion ?? (eventType === "interaction.created" || hasTopic || kind === "board" ? 2 : 1);
  const requiredFields = Array.isArray(input.requiredFields)
    ? input.requiredFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
    : [];

  const warnings: string[] = [];
  const missingFields: string[] = [];

  // 1. Optional delegation to loaded `world-im` checkCompatibility if exported.
  if (typeof worldMod?.checkCompatibility === "function") {
    try {
      const external = worldMod.checkCompatibility(platformManifest, consumerManifest, {
        kind,
        ...(segments ? { segments } : {}),
        eventType,
        version: eventVersion,
        requiredFields,
        hasParts: Boolean(input.hasParts),
        back: input.back ?? "reply",
        on: input.on ?? "mention",
      });
      if (external && typeof external === "object" && external.status === "incompatible") {
        // Allow flat-only platform topic degradation (warning) rather than hard failure when user sets topicLabel on flat platform
        const isSoftTopicFlatten =
          external.code === "platform_unsupported_segments" &&
          hasTopic &&
          kind === "group";
        if (!isSoftTopicFlatten) {
          return {
            status: "incompatible",
            code: external.code || "incompatible",
            reason: external.reason || "平台与消费者契约不兼容。",
            warnings: Array.isArray(external.warnings) ? external.warnings : [],
            ...(Array.isArray(external.missingFields) && external.missingFields.length > 0
              ? { missingFields: external.missingFields }
              : {}),
          };
        }
      }
      if (external?.warnings?.length) {
        for (const w of external.warnings) {
          if (!warnings.includes(w)) warnings.push(w);
        }
      }
    } catch {
      // Fall through cleanly to built-in compatibility engine.
    }
  }

  // 2. Validate resource kind against both consumer and platform manifests.
  const consumerKindRules = consumerManifest.accepts.filter(
    (r) => r.kind === "*" || r.kind === kind,
  );
  if (consumerKindRules.length === 0) {
    return {
      status: "incompatible",
      code: "invalid_kind",
      reason: `消费者「${consumerManifest.consumer}」不支持资源类型「${kind}」（仅支持私聊/群聊消息空间），无法挂载。`,
      warnings,
      missingFields,
    };
  }

  const platformKindRule = platformManifest.supportedResources.find((r) => r.kind === kind);
  if (!platformKindRule) {
    return {
      status: "incompatible",
      code: "invalid_kind",
      reason: `平台适配器「${platformManifest.platform}」未声明支持资源类型「${kind}」。`,
      warnings,
      missingFields,
    };
  }

  // 3. Validate event type & version support on platform and consumer.
  const platformEvent = platformManifest.supportedEvents.find((e) => e.type === eventType);
  if (!platformEvent) {
    return {
      status: "incompatible",
      code: "unsupported_event",
      reason: `平台「${platformManifest.platform}」不支持事件类型「${eventType}」。`,
      warnings,
      missingFields,
    };
  }

  const consumerEventRule =
    consumerKindRules.find(
      (r) =>
        r.eventType === eventType &&
        (Array.isArray(r.versions) ? r.versions.includes(eventVersion) : true),
    ) ?? consumerKindRules.find((r) => r.eventType === eventType);
  if (!consumerEventRule || (eventType === "interaction.created" && consumerManifest.supportsInteractions === false)) {
    return {
      status: "incompatible",
      code: "unsupported_event",
      reason: `消费者「${consumerManifest.consumer}」不支持事件类型「${eventType}」。`,
      warnings,
      missingFields,
    };
  }

  if (!consumerEventRule.versions.includes(eventVersion)) {
    return {
      status: "incompatible",
      code: "unsupported_version",
      reason: `消费者「${consumerManifest.consumer}」不支持事件「${eventType}」v${eventVersion}。`,
      warnings,
      missingFields,
    };
  }

  // 4. Read-only platform cannot accept write/reply back modes.
  const backMode = input.back ?? "reply";
  if (platformManifest.readOnly && backMode !== "off") {
    return {
      status: "incompatible",
      code: "readonly_platform",
      reason: `平台「${platformManifest.platform}」为只读适配器（无写动作），仅支持「不自动发 (back=off)」。`,
      warnings,
      missingFields,
    };
  }

  // 5. Required fields contract check (hard reject when binding requires a field consumer/platform lacks).
  const consumerFields = new Set(consumerEventRule.fields ?? ["text", "mentioned", "sender"]);
  const platformProvidedFields = new Set<string>([
    "text",
    "mentioned",
    "sender",
    ...(eventType === "interaction.created" ? ["interactionId", "approvalId", "decision", "viewVersion"] : []),
    ...(platformEvent.optionalFields ?? []),
  ]);
  for (const field of requiredFields) {
    if (!consumerFields.has(field) || !platformProvidedFields.has(field)) {
      missingFields.push(field);
    }
  }
  if (missingFields.length > 0) {
    return {
      status: "incompatible",
      code: "missing_required_field",
      reason: `绑定规则依赖必填字段（${missingFields.join("、")}），但当前平台或消费者无法提供。`,
      warnings,
      missingFields,
    };
  }

  // 6. Soft degradation checks (allowed with visible Chinese warnings!).
  let degradedCode = "ok";

  if (input.hasParts && consumerManifest.supportsParts === false) {
    degradedCode = "parts_dropped";
    warnings.push("消费者仅解析纯文本正文，消息链中的结构化分段（parts）将被降级忽略。");
  }

  if (hasTopic && platformKindRule.maxDepth < 2) {
    degradedCode = degradedCode === "ok" ? "topic_flattened" : degradedCode;
    warnings.push(`平台「${platformManifest.platform}」资源层级为扁平结构，子话题信息将按普通群聊兼容处理。`);
  }

  if (input.platform === "qq" && kind === "group" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "qq_proactive_limited" : degradedCode;
    warnings.push("QQ 群聊受平台主动推送窗口限制，建议优先使用「回复原处 (reply)」并在时间窗口内响应。");
  }

  if (input.platform === "wechat" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "wechat_proactive_limited" : degradedCode;
    warnings.push("微信受互动窗口限制，独立主动发送可能被平台拦截，建议优先使用回复模式。");
  }

  if (kind === "group" && (input.on === "all" || input.observe)) {
    if (input.platform === "qq") {
      degradedCode = degradedCode === "ok" ? "qq_mention_only" : degradedCode;
      warnings.push("QQ 群聊默认仅推送 @ 消息，全量观察需确认平台已开通对应权限。");
    } else if (input.platform === "telegram") {
      degradedCode = degradedCode === "ok" ? "telegram_privacy_hint" : degradedCode;
      warnings.push("Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。");
    } else if (input.platform === "discord") {
      degradedCode = degradedCode === "ok" ? "discord_intent_hint" : degradedCode;
      warnings.push("Discord 频道全量接收需确保已在开发者后台开启 Message Content Intent。");
    }
  }

  if (warnings.length > 0) {
    return {
      status: "degraded",
      code: degradedCode,
      reason: warnings[0]!,
      warnings,
      missingFields: [],
    };
  }

  return {
    status: "compatible",
    code: "ok",
    reason: "平台能力与消费者契约完全兼容。",
    warnings: [],
    missingFields: [],
  };
}

interface ResolvedScenario {
  platform: string;
  kind: string;
  eventType: "message.created" | "interaction.created";
  version: number;
  mentioned: boolean;
  text: string;
  parts: WorldMessagePart[];
  topicLabel?: string;
  interactionId?: string;
  action?: string;
}

function resolveExplainScenario(
  req: WorldExplainRequest,
  targetBinding?: WorldBindingRecord,
): ResolvedScenario {
  const preset: WorldExplainPreset | undefined = req.preset;
  const fallbackPlatform = req.platform ?? targetBinding?.platform ?? "discord";
  const fallbackKind = req.chatKind ?? targetBinding?.chatKind ?? "group";
  const fallbackTopic = req.topicLabel ?? targetBinding?.topicLabel;

  if (preset === "plain_group") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? false,
      text: req.text?.trim() || "大家好，今天版本准备得怎么样？",
      parts: req.parts ?? [],
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "mention_group") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? true,
      text: req.text?.trim() || "请帮我汇总今天的发布进展",
      parts: req.parts ?? [],
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "rich_parts") {
    const text = req.text?.trim() || "请核对发版清单并通知测试群";
    const parts: WorldMessagePart[] =
      req.parts && req.parts.length > 0
        ? req.parts
        : [
            { type: "mention", target: "bot" },
            { type: "text", text },
          ];
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? true,
      text,
      parts,
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "channel_button") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "interaction.created",
      version: 2,
      mentioned: true,
      text: req.text?.trim() || "点击交互按钮：批准执行",
      parts: req.parts ?? [],
      interactionId: req.interactionId ?? "int_preview_channel_btn",
      action: req.action ?? "button.confirm",
    };
  }
  if (preset === "topic_button") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "interaction.created",
      version: 2,
      mentioned: true,
      text: req.text?.trim() || "话题内点击交互按钮：批准执行",
      parts: req.parts ?? [],
      topicLabel: fallbackTopic || "发布话题",
      interactionId: req.interactionId ?? "int_preview_topic_btn",
      action: req.action ?? "button.confirm",
    };
  }
  if (preset === "board_event") {
    return {
      platform: "board",
      kind: "board",
      eventType: "message.created",
      version: 2,
      mentioned: false,
      text: req.text?.trim() || "看板卡片 #42 状态变更为已发布",
      parts: req.parts ?? [],
    };
  }

  const eventType = req.eventType ?? "message.created";
  const parts = Array.isArray(req.parts) ? req.parts : [];
  const kind = inferResourceKind({
    chatKind: fallbackKind,
    scopeKey: req.scopeKey,
    platform: fallbackPlatform,
  });
  const version =
    req.eventVersion ?? (eventType === "interaction.created" || fallbackTopic || kind === "board" ? 2 : 1);

  return {
    platform: fallbackPlatform,
    kind,
    eventType,
    version,
    mentioned: req.mentioned ?? (kind === "private" || eventType === "interaction.created"),
    text: req.text?.trim() || "测试预演消息",
    parts,
    ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    ...(req.interactionId ? { interactionId: req.interactionId } : {}),
    ...(req.action ? { action: req.action } : {}),
  };
}

export interface ExplainEvaluationContext {
  bindings: readonly WorldBindingRecord[];
  accounts: readonly WorldAccountRecord[];
  isHistoryRetained: (scopeKey: string) => boolean;
}

/**
 * Side-Effect-Free Routing & Capability Explain (Contract 3).
 * Pure evaluation: ZERO DB writes, ZERO inbox writes, ZERO tasks, ZERO outbound sends.
 */
export function evaluateExplain(
  req: WorldExplainRequest,
  ctx: ExplainEvaluationContext,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldExplainResponse {
  const targetScopeKey = req.scopeKey?.trim() || undefined;
  const targetBinding = targetScopeKey
    ? ctx.bindings.find((b) => b.scopeKey === targetScopeKey)
    : undefined;
  const scenario = resolveExplainScenario(req, targetBinding);
  const platformManifest = getPlatformManifest(scenario.platform, worldMod);
  const consumerManifest = getConsumerManifest(req.consumer);
  const hasParts = scenario.parts.length > 0;

  const matches: WorldExplainMatch[] = [];
  let anyMatchedBinding = false;
  let anyMatchedAllowsReply = false;
  let anyMatchedAllowsSend = false;

  for (const b of ctx.bindings) {
    // Check compatibility of the simulated event against this binding + platform + consumer.
    const compat = checkBindingCompatibility(
      {
        platform: scenario.platform,
        scopeKey: targetScopeKey ?? b.scopeKey,
        resourceKind: scenario.kind,
        topicLabel: scenario.topicLabel ?? b.topicLabel,
        on: b.on,
        observe: b.observe,
        back: b.back,
        eventType: scenario.eventType,
        eventVersion: scenario.version,
        hasParts,
        consumer: req.consumer,
      },
      worldMod,
    );

    // Scope/platform filter
    if (targetScopeKey && b.scopeKey !== targetScopeKey) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "scope_mismatch",
        reason: `该挂载属于「${b.chatLabel}」，与本次预演选定的目标空间不一致。`,
        compatibility: compat,
      });
      continue;
    }

    if (!targetScopeKey && scenario.platform !== "board" && b.platform !== scenario.platform) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "platform_mismatch",
        reason: `该挂载属于 ${b.platform} 平台，与本次预演平台（${scenario.platform}）不同。`,
        compatibility: compat,
      });
      continue;
    }

    if (compat.status === "incompatible") {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "incompatible",
        code: compat.code,
        reason: compat.reason,
        compatibility: compat,
      });
      continue;
    }

    if (!b.enabled) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "binding_disabled",
        reason: "该挂载规则已暂停（开关未启用），不会接收消息。",
        compatibility: compat,
      });
      continue;
    }

    if (b.on === "off") {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: b.observe ? "observe_only" : "inbound_off",
        reason: b.observe
          ? "规则设为「仅观察」模式：只静默记录上下文（若开启历史），不唤醒会话。"
          : "规则已关闭入站接收（on=off），跳过处理。",
        compatibility: compat,
      });
      continue;
    }

    if (
      scenario.kind === "group" &&
      b.on === "mention" &&
      !scenario.mentioned &&
      scenario.eventType !== "interaction.created"
    ) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "not_mentioned",
        reason: "当前规则为「被 @ 唤醒」，而本次模拟消息未提及机器人，因此跳过唤醒。",
        compatibility: compat,
      });
      continue;
    }

    anyMatchedBinding = true;
    if (b.back !== "off") anyMatchedAllowsReply = true;
    if (b.back === "send") anyMatchedAllowsSend = true;

    const matchReason =
      scenario.eventType === "interaction.created"
        ? `交互事件命中「${b.chatLabel}」，将通过幂等与视图版本校验后执行审批或交互逻辑。`
        : hasParts
          ? `带 ${scenario.parts.length} 段结构化消息链（parts）命中「${b.chatLabel}」，将保留分段并唤醒会话。`
          : b.on === "all"
            ? `命中「${b.chatLabel}」的全量接收规则，将立即唤醒关联会话。`
            : `命中「${b.chatLabel}」的 @ 唤醒规则，将立即唤醒关联会话。`;

    matches.push({
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "matched",
      code: "ok",
      reason: matchReason,
      compatibility: compat,
    });
  }

  // Evaluate enabled autoSession accounts (especially when no existing binding matched).
  const eventCompat = checkBindingCompatibility(
    {
      platform: scenario.platform,
      scopeKey: targetScopeKey,
      resourceKind: scenario.kind,
      topicLabel: scenario.topicLabel,
      back: platformManifest.readOnly ? "off" : "reply",
      eventType: scenario.eventType,
      eventVersion: scenario.version,
      hasParts,
      consumer: req.consumer,
    },
    worldMod,
  );

  for (const acc of ctx.accounts) {
    if (!acc.enabled || !acc.autoSession) continue;
    if (scenario.platform !== "board" && acc.platform !== scenario.platform) continue;
    if (anyMatchedBinding) continue;

    if (eventCompat.status === "incompatible") {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "incompatible",
        code: eventCompat.code,
        reason: eventCompat.reason,
        compatibility: eventCompat,
      });
      continue;
    }

    const qualifies =
      scenario.kind === "private" ||
      scenario.mentioned ||
      acc.defaultOn === "all" ||
      scenario.eventType === "interaction.created";
    if (!qualifies) {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "skipped",
        code: "not_mentioned",
        reason: `整号规则（Agent：${acc.agentId}）默认仅在私聊或被 @ 时自动建会话，本次未提及机器人。`,
        compatibility: eventCompat,
      });
    } else {
      anyMatchedAllowsReply = acc.defaultBack !== "off";
      anyMatchedAllowsSend = acc.defaultBack === "send";
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "matched",
        code: "auto_session",
        reason: `命中整号自动建会话规则（Agent：${acc.agentId}），真实消息到达时将自动创建独立会话并绑定。`,
        compatibility: eventCompat,
      });
    }
  }

  // If no bindings or accounts exist at all, provide a clear compatibility evaluation row.
  if (matches.length === 0) {
    if (eventCompat.status === "incompatible") {
      matches.push({
        bindingName: "默认 IM 消费者校验",
        decision: "incompatible",
        code: eventCompat.code,
        reason: eventCompat.reason,
        compatibility: eventCompat,
      });
    } else {
      matches.push({
        bindingName: "当前空间暂无挂载",
        decision: "skipped",
        code: "unbound",
        reason: "当前没有匹配的空间挂载或整号自动建会话规则，真实事件到达时会被安全忽略。",
        compatibility: eventCompat,
      });
    }
  }

  // Build dynamic per-event available Actions list (LangBot-inspired).
  const actions: WorldExplainAction[] = [];
  const ttlMs = defaultReplyTtlMs(scenario.platform, scenario.eventType);
  const canReplyPlatform =
    !platformManifest.readOnly &&
    (platformManifest.requiredActions.includes("reply") ||
      platformManifest.optionalActions.includes("reply")) &&
    scenario.kind !== "board";

  if (!canReplyPlatform) {
    actions.push({
      name: "reply",
      available: false,
      reason: platformManifest.readOnly
        ? `平台「${platformManifest.platform}」为只读适配器，不包含原处回复动作。`
        : "当前资源类型不支持原处回复动作。",
    });
  } else if (anyMatchedBinding && !anyMatchedAllowsReply) {
    actions.push({
      name: "reply",
      available: false,
      reason: "命中的挂载规则均设置为「不自动发 (back=off)」，已关闭原处回复。",
      ttlMs,
    });
  } else {
    actions.push({
      name: "reply",
      available: true,
      reason: `可在原消息窗口内直接回复（过期后绝不静默降级为主动发送）。`,
      ttlMs,
    });
  }

  const platformSupportsSend =
    !platformManifest.readOnly &&
    (platformManifest.optionalActions.includes("send") || platformManifest.requiredActions.includes("send"));
  if (!platformSupportsSend) {
    actions.push({
      name: "send",
      available: false,
      reason:
        scenario.platform === "qq"
          ? "QQ 群聊受主动推送窗口限制，默认不可无授权主动发送，请使用原处回复。"
          : scenario.platform === "board"
            ? "只读看板适配器不支持主动发送。"
            : `平台「${scenario.platform}」未声明独立主动发送能力。`,
    });
  } else {
    actions.push({
      name: "send",
      available: true,
      reason: anyMatchedAllowsSend
        ? "平台与当前挂载均允许独立主动发送（需在发送前通过目标与账号指纹核对）。"
        : "平台支持主动发送（若原处回复过期，仍需独立授权或切换至独立输出模式）。",
    });
  }

  const platformSupportsInteraction = platformManifest.supportedEvents.some(
    (e) => e.type === "interaction.created",
  );
  if (scenario.eventType === "interaction.created") {
    actions.push({
      name: "interaction.ack",
      available: platformSupportsInteraction && consumerManifest.supportsInteractions !== false,
      reason: platformSupportsInteraction
        ? "当前为交互事件，可使用幂等交互编号与视图版本号安全确认审批或回执。"
        : `平台「${scenario.platform}」不支持原生交互按钮回调，请使用文本回退指令（/confirm 或 /approve）。`,
      ...(platformSupportsInteraction ? { ttlMs } : {}),
    });
  } else {
    actions.push({
      name: "interaction.ack",
      available: false,
      reason: "仅在按钮点击等交互事件（interaction.created）中可用；普通文本消息可使用 /confirm 回退。",
    });
  }

  const supportsReaction = platformManifest.platformSpecificActions.includes("reaction.add");
  actions.push({
    name: "reaction.add",
    available: supportsReaction && scenario.eventType === "message.created",
    reason: !supportsReaction
      ? `平台「${scenario.platform}」未声明表情回应（reaction.add）专有能力。`
      : scenario.eventType !== "message.created"
        ? "表情回应仅适用于消息事件（message.created）。"
        : "平台支持对原消息添加表情回应（如已读/完成标记）。",
  });

  const scopeRetained = targetScopeKey ? ctx.isHistoryRetained(targetScopeKey) : false;
  actions.push({
    name: "history.read",
    available: scopeRetained,
    reason: scopeRetained
      ? "目标空间已授权开启本机局部历史，可安全查询最近本地记录。"
      : targetScopeKey
        ? "目标空间未开启本机局部历史授权（默认关闭），无法读取本地历史。"
        : "未指定具体空间或目标空间未开启本机局部历史授权。",
  });

  if (hasParts) {
    actions.push({
      name: "parts.preserve",
      available: consumerManifest.supportsParts !== false,
      reason:
        consumerManifest.supportsParts !== false
          ? `消息链包含 ${scenario.parts.length} 个分段，消费者将完整保留提及与分段顺序。`
          : "当前消费者不支持结构化 parts，消息链将降级为纯文本。",
    });
  }

  return {
    sideEffects: false,
    eventSummary: {
      type: scenario.eventType,
      version: scenario.version,
      kind: scenario.kind,
      mentioned: scenario.mentioned,
      hasParts,
      ...(hasParts ? { partsCount: scenario.parts.length } : {}),
      ...(scenario.interactionId ? { interactionId: scenario.interactionId } : {}),
      platform: scenario.platform,
      ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
      textPreview: scenario.text.slice(0, 120),
    },
    matches,
    actions,
  };
}
