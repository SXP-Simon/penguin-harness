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
  WorldCapabilityCatalogItem,
  WorldChatKind,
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
  WorldPromptExample,
  WorldScopeCapabilities,
  WorldScopeCapabilityItem,
  WorldScopeIsolationInfo,
  WorldScopeIsolationPeer,
  WorldScopeNode,
} from "./world-vocabulary.js";

export interface WorldImCapabilitiesHooks {
  manifests?: Record<string, WorldPlatformManifest>;
  getManifest?: (platform: string) => WorldPlatformManifest | null | undefined;
  getCapabilityCatalog?: (platform: string) => WorldCapabilityCatalogItem[] | null | undefined;
  getPromptExamples?: (platform: string) => WorldPromptExample[] | null | undefined;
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
  "github",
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
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收群聊 @ 与私聊消息",
        category: "core",
        description: "在 QQ 群里 @ 机器人或直接私聊它时，消息会实时送入已关联的 AI 对话。",
        unlockSteps: "在 QQ 开放平台勾选群聊 @ 与私聊消息事件，并在本机为该群关联一个 AI 对话。",
      },
      {
        key: "reply",
        label: "原处快捷回复",
        category: "core",
        description: "AI 回复后会在原消息有效窗口内直接回复到 QQ 群或私聊，过期绝不静默群发。",
        unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动推送消息",
        category: "optional",
        description: "无需先收到消息即可向 QQ 群主动发送总结或提醒（受 QQ 平台主动消息额度与权限限制）。",
        unlockSteps: "在 QQ 开放平台确认已开通主动消息权限，并在「回复规则」中切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按群自愿开启，只保存在你自己的电脑里，方便让 AI 回顾群里刚才聊了什么。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "media.read",
        label: "读取图片与语音附件",
        category: "optional",
        description: "在原消息有效期内读取群友发来的图片、语音转写与文件附件。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "qq.group.state",
        label: "QQ 群能力状态核验",
        category: "platform",
        description: "自动核验 QQ 群的接收范围与主动消息开关，提前提示哪些能力尚未开通。",
        unlockSteps: "保持 QQ 机器人在线并关联目标群后自动生效。",
      },
    ],
    promptExamples: [
      {
        id: "qq-history",
        title: "查群里刚才聊了什么",
        subtitle: "快速汇总本机记录中的近期群聊要点",
        prompt: "帮我查一下这个群刚才聊了什么，用 3 条要点总结一下。",
        category: "history",
      },
      {
        id: "qq-reopen",
        title: "帮这个群重开新对话",
        subtitle: "切换全新独立记忆，旧记录完整保留",
        prompt: "帮这个群重开一个全新的独立对话，以前的记录保留着别删。",
        category: "reopen",
      },
      {
        id: "qq-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "盘点当前哪些能力已可用、哪些待开通",
        prompt: "帮我看看这个群现在能用哪些能力，还有哪些权限没开通？",
        category: "capabilities",
      },
      {
        id: "qq-share",
        title: "申请把两个群合并共享对话",
        subtitle: "发起本机审批，让两个群共享上下文记忆",
        prompt: "我想申请把这个群和另一个测试群合并共享同一个 AI 对话，请先帮我发起本机审批。",
        category: "share",
      },
      {
        id: "qq-send",
        title: "整理今日进展准备发到群里",
        subtitle: "先在对话里起草要点，确认后再发往 QQ 群",
        prompt: "请帮我把今天的工作进展整理成一段简洁的 QQ 群公告，先给我看一下再发送。",
        category: "send",
      },
    ],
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
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收飞书群聊与话题消息",
        category: "core",
        description: "通过长连接免公网直接接收飞书私聊、群聊以及群内独立话题串消息。",
        unlockSteps: "在飞书后台选择长连接接收事件并订阅 im.message.receive_v1，然后发布应用版本。",
      },
      {
        key: "reply",
        label: "原处与话题内回复",
        category: "core",
        description: "将 AI 回复精准发回原群或对应话题串，支持 Markdown 清晰排版。",
        unlockSteps: "确认应用已开通发送消息权限（im:message:send_as_bot）并发布版本。",
      },
      {
        key: "send",
        label: "主动发消息到群",
        category: "optional",
        description: "允许 AI 主动向飞书根群聊发送日报、提醒或会议纪要（话题子串请使用原处回复）。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按群或按话题单独开启，只在本地保留近期聊天记录，便于 AI 随时回顾。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "topic",
        label: "群内话题串（Thread）隔离",
        category: "optional",
        description: "把同一个飞书群里的不同话题串分别绑定到不同 AI 对话，互不干扰。",
        unlockSteps: "在飞书群话题内 @ 机器人即可自动识别为独立话题空间。",
      },
      {
        key: "reaction.add",
        label: "飞书表情回应",
        category: "platform",
        description: "对收到的群消息贴上表情回应（如已收到、处理完成），沟通更自然。",
        unlockSteps: "在飞书权限管理开启消息表情回应权限并关联对话即可使用。",
      },
      {
        key: "feishu.card.update",
        label: "飞书交互卡片与审批",
        category: "platform",
        description: "支持发送结构化 Markdown 卡片并接收按钮审批回调。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
    ],
    promptExamples: [
      {
        id: "feishu-history",
        title: "查飞书群刚才聊了什么",
        subtitle: "提取本机记录里的关键讨论与待办",
        prompt: "帮我查一下这个群刚才聊了什么，列出关键结论和待办事项。",
        category: "history",
      },
      {
        id: "feishu-reopen",
        title: "帮这个群重开新对话",
        subtitle: "开启新会话，旧讨论记录留在原会话",
        prompt: "帮这个群重开一个新对话，我们开始聊下一个需求评审。",
        category: "reopen",
      },
      {
        id: "feishu-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "检查话题隔离、表情回应和主动发消息状态",
        prompt: "看看这个群现在开通了哪些飞书能力，表情回应和本机记录都开了吗？",
        category: "capabilities",
      },
      {
        id: "feishu-share",
        title: "申请把两个飞书群共享对话",
        subtitle: "走本机审批，安全同步两个项目群的上下文",
        prompt: "帮我申请把这个群和另一个研发群合并共享上下文，请先走本机审批。",
        category: "share",
      },
      {
        id: "feishu-send",
        title: "生成飞书群日报并发送",
        subtitle: "整理今日进展为清晰的分点播报",
        prompt: "把今天完成的事情整理成一份飞书群播报卡片内容，发到这个群里。",
        category: "send",
      },
    ],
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
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收私聊、群聊与话题消息",
        category: "core",
        description: "自动识别 @ 提及、引用回复与 Forum 话题消息。",
        unlockSteps: "粘贴 @BotFather 给的 Bot Token 并为该聊天关联对话；若要看全群消息需关闭隐私模式。",
      },
      {
        key: "reply",
        label: "原处回复",
        category: "core",
        description: "AI 回复会准确落回对应的群聊或 Forum 话题内。",
        unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动发消息",
        category: "optional",
        description: "支持随时向私聊、群聊或指定 Forum 话题主动发送提醒与汇总。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "自愿开启后在本地缓存近期消息，方便 AI 快速回看群聊上下文。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "topic",
        label: "Forum 话题独立隔离",
        category: "optional",
        description: "把 Telegram 超级群中的每个话题分别绑定到独立 AI 对话，彻底不串题。",
        unlockSteps: "在目标话题里发一句 @机器人，系统会自动识别该话题。",
      },
      {
        key: "reaction.add",
        label: "表情回应",
        category: "platform",
        description: "给群友消息贴上轻量表情，提示机器人已收到。",
        unlockSteps: "关联 AI 对话后即可使用。",
      },
      {
        key: "telegram.callback.answer",
        label: "内联按钮回调应答",
        category: "platform",
        description: "响应群内审批或快捷操作按钮，及时反馈结果。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "telegram.chat.info",
        label: "查询群聊与权限信息",
        category: "platform",
        description: "实时查询当前 Telegram 群名称、是否开启 Forum 话题模式以及机器人管理权限。",
        unlockSteps: "接入机器人并关联对话后即可随时查询。",
      },
      {
        key: "telegram.topic.create",
        label: "主动创建 Forum 话题",
        category: "platform",
        description: "在开启话题模式的 Telegram 超级群内新建独立话题并返回三层空间路径。",
        unlockSteps: "将机器人设为超级群管理员并勾选 Manage Topics 权限。",
      },
      {
        key: "telegram.message.edit",
        label: "编辑已发消息",
        category: "platform",
        description: "原地更新机器人发出的状态通知或回复内容，避免刷屏。",
        unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
      },
      {
        key: "telegram.message.delete",
        label: "撤回消息",
        category: "platform",
        description: "删除机器人自己发出的消息（拥有删消息管理权限时也可清理指定消息）。",
        unlockSteps: "关联 AI 对话后即可调用。",
      },
    ],
    promptExamples: [
      {
        id: "tg-history",
        title: "查群里刚才聊了什么",
        subtitle: "总结本机记录里的近期群聊重点",
        prompt: "帮我查一下这个群刚才聊了什么，挑出最重要的 3 件事告诉我。",
        category: "history",
      },
      {
        id: "tg-reopen",
        title: "帮这个群重开新对话",
        subtitle: "开启干净的新上下文，保留旧记忆",
        prompt: "帮这个群重开一个新对话，之前的聊天记录留着以后查。",
        category: "reopen",
      },
      {
        id: "tg-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "检查隐私模式、话题隔离与主动发送状态",
        prompt: "帮我检查一下这个群现在能用哪些能力，哪些还没打开？",
        category: "capabilities",
      },
      {
        id: "tg-share",
        title: "申请把两个群合并共享对话",
        subtitle: "发起本机审批，让两个群共享 AI 记忆",
        prompt: "申请把这个群和另一个群合并共享同一个 AI 对话，请帮我提交本机审批。",
        category: "share",
      },
      {
        id: "tg-send",
        title: "主动发一条总结到群里",
        subtitle: "草拟简洁公告并按规则发往当前群/话题",
        prompt: "请帮我写一段简短的版本更新说明，发到这个群里通知大家。",
        category: "send",
      },
    ],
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
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收频道与子区消息",
        category: "core",
        description: "接收服务器文字频道与子区（Thread）中的 @ 提及或全量消息。",
        unlockSteps: "在 Discord 开发者后台开启 Message Content Intent，并在本机为频道关联对话。",
      },
      {
        key: "reply",
        label: "原处频道回复",
        category: "core",
        description: "将 AI 回答直接发回原频道或子区，超长内容可自动分段避免 2000 字截断。",
        unlockSteps: "确保回复规则中发回方式为「回复原处」，需要时可勾选长消息分段。",
      },
      {
        key: "send",
        label: "主动推送到频道",
        category: "optional",
        description: "支持 AI 主动在频道播报构建结果、提醒或总结。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按频道自愿开启本地记录，帮助 AI 快速回顾最近讨论。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "interaction.created",
        label: "原生按钮交互审批",
        category: "optional",
        description: "支持在 Discord 频道直接点击按钮批准或拒绝敏感操作，自带防重复点击保护。",
        unlockSteps: "关联 AI 对话后自动支持。",
      },
      {
        key: "discord.defer",
        label: "3 秒交互延迟确认 (Defer)",
        category: "platform",
        description: "当 AI 思考较慢时自动向 Discord 发送延迟确认，防止按钮点击超时失败。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "reaction.add",
        label: "频道表情回应",
        category: "platform",
        description: "支持对频道消息添加表情回应，直观提示处理状态。",
        unlockSteps: "确认机器人在频道有 Add Reactions 权限并关联对话。",
      },
      {
        key: "discord.channel.info",
        label: "查询频道与子区状态",
        category: "platform",
        description: "实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。",
        unlockSteps: "接入机器人并关联对话后即可随时查询。",
      },
      {
        key: "discord.thread.create",
        label: "主动创建子线程 (Thread)",
        category: "platform",
        description: "在当前服务器频道或指定消息下新建独立子帖，自动分配三层空间路径。",
        unlockSteps: "确认机器人在频道具备 Create Public/Private Threads 权限。",
      },
      {
        key: "discord.message.edit",
        label: "编辑已发消息",
        category: "platform",
        description: "原地更新机器人发出的回复或长任务进度，不额外刷屏。",
        unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
      },
      {
        key: "discord.message.delete",
        label: "撤回频道消息",
        category: "platform",
        description: "撤回机器人已发出的消息（拥有 Manage Messages 时也可按需清理）。",
        unlockSteps: "关联 AI 对话后即可调用。",
      },
      {
        key: "discord.commands.sync",
        label: "同步 Discord 原生斜杠命令",
        category: "platform",
        description: "将机器人支持的斜杠命令（Slash Commands）同步到服务器或全局，成员输入 / 即可呼出提示与快捷操作。",
        unlockSteps: "确认机器人在服务器拥有 applications.commands 权限并关联 AI 对话即可同步。",
      },
    ],
    promptExamples: [
      {
        id: "dc-history",
        title: "查频道里刚才聊了什么",
        subtitle: "快速梳理本机记录中的频道讨论要点",
        prompt: "帮我查一下这个群刚才聊了什么，把大家的结论和待处理问题整理一下。",
        category: "history",
      },
      {
        id: "dc-reopen",
        title: "帮这个频道重开新对话",
        subtitle: "切到全新独立记忆，旧对话完整保留",
        prompt: "帮这个群重开一个新对话，准备开始新一轮讨论。",
        category: "reopen",
      },
      {
        id: "dc-capabilities",
        title: "看看这个频道能用哪些能力",
        subtitle: "查看按钮交互、延迟确认与主动推送状态",
        prompt: "看看这个群现在能用哪些 Discord 能力，还有哪些开关没开？",
        category: "capabilities",
      },
      {
        id: "dc-share",
        title: "申请两个频道共享对话",
        subtitle: "发起本机审批，让两个频道共享上下文",
        prompt: "我想申请把这个群和另一个频道合并共享对话，请帮我发起本机审批。",
        category: "share",
      },
      {
        id: "dc-send",
        title: "发一条频道播报",
        subtitle: "整理要点并按 2000 字分段安全发送",
        prompt: "请把这次发布的变更摘要整理清楚，发到这个群里同步给大家。",
        category: "send",
      },
    ],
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
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收微信消息",
        category: "core",
        description: "扫码登录后自动接收微信私聊或群聊消息，新聊天默认进入安全白名单。",
        unlockSteps: "在「添加机器人」里扫码完成微信登录，再为聊天关联 AI 对话。",
      },
      {
        key: "reply",
        label: "互动窗口内原处回复",
        category: "core",
        description: "收到消息后在微信互动有效窗口内及时回复原处，符合平台规范。",
        unlockSteps: "保持回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动发消息（受窗口限制）",
        category: "optional",
        description: "微信对非互动窗口内的主动推送有严格限制，默认关闭以防触发拦截。",
        unlockSteps: "建议在收到消息后的互动窗口内通过「回复原处」及时回应。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按聊天单独开启本地缓存，方便回顾近期对话要点。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "wechat.window",
        label: "微信互动窗口保护",
        category: "platform",
        description: "自动识别互动窗口状态，避免在窗口过期后盲目重试造成风控。",
        unlockSteps: "扫码登录并关联对话后自动生效。",
      },
    ],
    promptExamples: [
      {
        id: "wx-history",
        title: "查刚才聊了什么",
        subtitle: "整理本机记录里的近期对话要点",
        prompt: "帮我查一下这个群刚才聊了什么，整理成简短要点。",
        category: "history",
      },
      {
        id: "wx-reopen",
        title: "帮这个聊天重开新对话",
        subtitle: "切换到干净的新上下文，保留旧记录",
        prompt: "帮这个群重开一个新对话，以前的记录保留好。",
        category: "reopen",
      },
      {
        id: "wx-capabilities",
        title: "看看现在能用哪些能力",
        subtitle: "了解微信窗口限制与当前已开启的能力",
        prompt: "帮我看看这个群现在能用哪些能力，哪些受微信限制不能用？",
        category: "capabilities",
      },
      {
        id: "wx-share",
        title: "申请两个群共享对话",
        subtitle: "发起本机审批，安全合并两个群的上下文",
        prompt: "我想申请把这个群和另一个微信群合并共享对话，请帮我发起本机审批。",
        category: "share",
      },
    ],
  },
  github: {
    displayName: "GitHub 机器人",
    tagline: "填入 GitHub App ID、Installation ID 和 .pem 私钥路径，变身全能仓库协作者与维护者（Issue / PR 代码行评 / Discussions）",
    helpUrl: "https://github.com/settings/apps",
    helpLabel: "打开 GitHub Apps 设置页",
    supportsQrScan: false,
    quickstartSteps: [
      "打开 GitHub Settings → Developer settings → GitHub Apps 创建一个应用，记下顶部的 App ID，并点击「Generate a private key」下载 .pem 私钥文件到本地安全目录。",
      "在 Permissions & events 中将 Issues、Pull requests 设为 Read and write（如需合并 PR 请开启 Contents: Read and write；如需协作 Discussions 请开启 Discussions: Read and write），然后安装到目标仓库，地址栏末尾 .../installations/数字 就是 Installation ID。",
      "在下方填入 App ID、Installation ID、监听仓库（格式 owner/repo）和 .pem 私钥文件路径，先点「测试连接」验证，再点击保存。",
      "去目标仓库的任意 Issue、PR（包括代码行评）或 Discussion 下发表评论（例如 @机器人名 帮我审查这个 PR），该空间会自动出现在「我的机器人与群」里，独立隔离上下文。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID（应用编号）",
        placeholder: "例如 123456",
        hint: "在 GitHub App 设置页顶部 General → About 中可以看到这串数字编号。",
        required: true,
        secret: false,
      },
      {
        key: "installationId",
        label: "Installation ID（安装编号）",
        placeholder: "例如 98765432",
        hint: "把 App 安装到账号或组织后，查看安装页网址末尾 /installations/<数字> 即可找到。",
        required: true,
        secret: false,
      },
      {
        key: "repos",
        label: "监听仓库（owner/repo）",
        placeholder: "例如 octocat/hello-world（多个可用逗号分隔，留空自动发现已授权仓库）",
        hint: "格式为「用户名或组织名/仓库名」，只监听你指定的仓库，省配额更安全。",
        required: false,
        secret: false,
      },
      {
        key: "privateKeyPath",
        label: "私钥文件路径（.pem）",
        placeholder: "例如 C:\\keys\\penguin-world-bot.private-key.pem",
        hint: "填本机 .pem 私钥文件绝对路径，系统只在本机做 RS256 签名，绝不上传或明文回显私钥。",
        required: true,
        secret: false,
      },
      {
        key: "privateKeyPem",
        label: "或直接粘贴 PEM 私钥内容（可选）",
        placeholder: "-----BEGIN RSA PRIVATE KEY-----（与 .pem 路径二选一）",
        hint: "若不方便填路径，也可直接粘贴完整 PEM 内容，仅保存在本机 0600 隔离凭据库。",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "gh-perms",
        title: "已开通 Issues、Pull requests 与可选维护者权限",
        detail: "在 GitHub App → Permissions & events 中，将 Issues 和 Pull requests 设为 Read and write；如需审批后合并 PR 请同时开启 Contents: Read and write，如需 Discussions 协作请开启 Discussions: Read and write。",
      },
      {
        id: "gh-install",
        title: "已把 App 安装到目标仓库",
        detail: "在 Install App 页面把应用安装到包含目标仓库的账号/组织，并勾选需要监听的仓库。",
      },
      {
        id: "gh-pem-safe",
        title: "已妥善保管 .pem 私钥文件（绝不提交到 Git）",
        detail: "确保 .pem 文件位于仓库外或已被 .gitignore 忽略，系统会自动在所有日志与状态中脱敏私钥和令牌。",
      },
    ],
    troubleshooting: [
      {
        symptom: "测试连接提示 GET /app 401 或签名失败",
        cause: "App ID 与 .pem 私钥不匹配、文件路径不存在，或本机系统时间偏差超过 1 分钟。",
        fix: "核对 App ID 与私钥是否来自同一个 GitHub App，确认 .pem 文件可读，并校准电脑系统时间。",
      },
      {
        symptom: "提示 Installation Token 换取失败或仓库 404/403",
        cause: "Installation ID 填错，或者该 GitHub App 还没有被授权访问指定的 owner/repo 仓库。",
        fix: "打开 GitHub Settings → Applications → Installed GitHub Apps 检查安装编号，并在 Repository access 中勾选目标仓库。",
      },
      {
        symptom: "在 Issue / PR 下评论后机器人没有反应",
        cause: "机器人刚启动时不会重放历史旧评论；或该空间尚未关联对话且默认规则为仅 @ 唤醒。",
        fix: "在 Issue / PR / Discussion 下发一条包含 @机器人slug 或 @penguin 的新评论，再到「我的机器人与群」确认已关联 AI 对话。",
      },
    ],
    friendlyHint: "使用 ETag 增量轮询（无新评论时 304 零配额消耗），支持 Issue、PR 代码行评与 Discussions 三类资源，并自动过滤机器人自回声！",
    capabilitiesSummary: [
      "监听 Issue、PR 评论、PR 代码行评与 Discussions",
      "支持读取 PR Diff、CI 检查与提交代码审查评审",
      "支持仓库维护治理：建单、开关状态、增删标签、指派与审批后合并 PR",
    ],
    capabilityCatalog: [
      {
        key: "receive",
        label: "监听 Issue / PR 代码行评 / Discussions",
        category: "core",
        description: "通过 ETag（304）增量轮询实时感知仓库 Issue、PR 评论、PR 代码行内评审以及 Discussions 新发言，自动过滤机器人自回声。",
        unlockSteps: "填好 GitHub App 凭据并配置监听仓库（owner/repo），再为目标空间关联 AI 对话。",
      },
      {
        key: "reply",
        label: "原处回复（含 PR 代码行内回复与 Discussion 回复）",
        category: "core",
        description: "AI 生成回复后精准发回原 Issue / PR 评论区、对应 PR 代码行评子串或 Discussion 讨论串，支持完整 Markdown。",
        unlockSteps: "确保 GitHub App 拥有对应读写权限，且回复规则为「回复原处」。",
      },
      {
        key: "send",
        label: "主动向指定 Issue / PR / Discussion 发送进展播报",
        category: "optional",
        description: "支持 AI 按你的指令主动发表排查总结、发布清单或代码评审进度。",
        unlockSteps: "在「回复规则」中开启允许 AI 按指令主动发送。",
      },
      {
        key: "history",
        label: "拉取远端完整讨论历史（含 PR 行评与 Discussions）",
        category: "optional",
        description: "直接从 GitHub REST/GraphQL API 按时间顺序读取主楼、评论、PR 代码行评或 Discussion 全量上下文。",
        unlockSteps: "接入 GitHub App 后自动支持，无需额外开启。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按 Issue / PR / Discussion 自愿开启本机缓存，便于快速回溯讨论上下文。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "github.issue.info",
        label: "查询 Issue / PR 详情与状态（只读）",
        category: "platform",
        description: "实时查询目标 Issue / PR 的标题、开关状态、是否 PR、标签列表、负责人与评论数。",
        unlockSteps: "关联 AI 对话后即可随时查询。",
      },
      {
        key: "github.pr.files",
        label: "读取 PR 代码改动与 Diff 补丁（只读）",
        category: "platform",
        description: "拉取 PR 改动文件清单、增删行数统计与安全截断后的 Diff 补丁，辅助深度代码审查。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read 权限并关联对话即可调用。",
      },
      {
        key: "github.pr.checks",
        label: "查看 PR CI 检查与状态汇总（只读）",
        category: "platform",
        description: "汇总当前 PR 最新提交的 Check Runs 与 Commit Status，快速判断通过/失败/等待中的检查项。",
        unlockSteps: "确保 GitHub App 具备 Checks: Read 与 Commit statuses: Read 权限并关联对话。",
      },
      {
        key: "github.issue.create",
        label: "创建仓库新 Issue",
        category: "platform",
        description: "在目标仓库直接新建 Issue，支持指定标题、正文、初始标签与负责人，并返回标准空间路径。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.issue.state",
        label: "打开或关闭 Issue / PR",
        category: "platform",
        description: "修改 Issue 或 PR 的开关状态（open / closed），关闭 Issue 时支持标注 completed 或 not_planned。",
        unlockSteps: "确保 GitHub App 具备 Issues / Pull requests: Read and write 权限。",
      },
      {
        key: "github.label.add",
        label: "为 Issue / PR 添加标签",
        category: "platform",
        description: "自动给 Issue / PR 贴上分类标签（如 bug、enhancement、world-triaged），辅助团队分诊。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.label.remove",
        label: "移除 Issue / PR 标签",
        category: "platform",
        description: "按名称批量或单个移除过时标签，标签不存在时自动平滑跳过不报错。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.assignees.set",
        label: "设置或清空 Issue / PR 负责人",
        category: "platform",
        description: "为 Issue / PR 指派一位或多位仓库负责人，传空列表即可清空当前指派。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.pr.review",
        label: "提交 PR 代码审查评审",
        category: "platform",
        description: "以 COMMENT、APPROVE 或 REQUEST_CHANGES 正式提交 PR 代码评审意见，并支持附带行级评审建议。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
      },
      {
        key: "github.pr.reviewers.request",
        label: "邀请 PR 代码审查人",
        category: "platform",
        description: "为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
      },
      {
        key: "github.pr.merge",
        label: "合并 Pull Request（需审批 + Contents 写权限）",
        category: "platform",
        description: "支持以 squash / merge / rebase 方式合并 PR；属于高风险写操作，必须经过本机或 IM 审批确认，且自动识别权限缺失与分支冲突。",
        unlockSteps: "需先通过本机审批面板或 IM /confirm 确认，且 GitHub App 必须开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      },
      {
        key: "github.discussion.answer",
        label: "标记 Discussion 最佳答案",
        category: "platform",
        description: "在支持 Q&A 的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。",
        unlockSteps: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。",
      },
      {
        key: "reaction.add",
        label: "GitHub 评论与 Issue 表情回应",
        category: "platform",
        description: "对普通评论、PR 代码行评或主楼贴上 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。",
        unlockSteps: "关联 AI 对话后即可自动或按指令贴表情回应。",
      },
    ],
    promptExamples: [
      {
        id: "gh-pr-review",
        title: "审查这个 PR 的代码改动并给出建议",
        subtitle: "读取 PR Diff 与 CI 检查状态，提出结构化评审意见",
        prompt: "帮我审查这个 PR 的代码改动并给出建议，顺便查一下 CI 检查项有没有失败。",
        category: "action",
      },
      {
        id: "gh-maintainer-governance",
        title: "仓库维护分诊与治理操作",
        subtitle: "新建/关闭 Issue、增删标签、指派负责人或申请审批合并 PR",
        prompt: "帮我处理这个仓库的维护分诊：给当前 Issue 移除待确认标签、指派负责人；如果 PR 检查全部通过，帮我发起本机审批准备合并。",
        category: "action",
      },
      {
        id: "gh-history",
        title: "总结这个 Issue / PR 的全部讨论",
        subtitle: "拉取远端主楼、评论与 PR 代码行评并提炼结论",
        prompt: "帮我拉取并总结这个群对应的 GitHub Issue/PR 到目前为止的所有讨论要点和待办项。",
        category: "history",
      },
      {
        id: "gh-info",
        title: "查看当前 Issue / PR 状态与标签",
        subtitle: "查询标题、负责人、是否 PR 以及现有标签",
        prompt: "帮我查一下这个群对应的 Issue/PR 详情，看看目前是什么状态、打了哪些标签、有没有负责人。",
        category: "capabilities",
      },
      {
        id: "gh-label",
        title: "给 Issue 贴标签并点个赞",
        subtitle: "添加分类标签并给评论贴上 👍(+1) 表情回应",
        prompt: "请给这个 Issue 加上 world-triaged 标签，并对最新评论点一个 👍 表情回应。",
        category: "send",
      },
      {
        id: "gh-reopen",
        title: "为这个空间重开新对话",
        subtitle: "切到全新独立上下文，保留历史记录",
        prompt: "帮这个群重开一个新的独立 AI 对话，之前的讨论记录留着别删。",
        category: "reopen",
      },
    ],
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
    platformSpecificActions: [
      "reaction.add",
      "telegram.callback.answer",
      "telegram.chat.info",
      "telegram.topic.create",
      "telegram.message.edit",
      "telegram.message.delete",
    ],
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
    platformSpecificActions: [
      "reaction.add",
      "discord.defer",
      "discord.channel.info",
      "discord.thread.create",
      "discord.message.edit",
      "discord.message.delete",
      "discord.commands.sync",
    ],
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
  github: {
    platform: "github",
    adapter: "github-app-poller",
    readOnly: false,
    supportedResources: [
      { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history"],
    platformSpecificActions: [
      "github.issue.info",
      "github.pr.files",
      "github.pr.checks",
      "github.issue.create",
      "github.issue.state",
      "github.label.add",
      "github.label.remove",
      "github.assignees.set",
      "github.pr.review",
      "github.pr.reviewers.request",
      "github.pr.merge",
      "github.discussion.answer",
      "reaction.add",
    ],
    dynamicConditions: {
      reply: "支持 Issue / PR 评论、PR 代码行内回复与 Discussions GraphQL 评论，已内置防机器人自回声保护",
      send: "支持向目标 Issue / PR / Discussion 主动发表评论，并采用 ETag（304）增量轮询节省 API 配额",
      "github.pr.merge": "合并 PR 需经过本机或 IM 审批确认，且 GitHub App 须开通 Contents: Read and write + Pull requests: Read and write 权限",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.github,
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
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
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
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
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

function isValidCapabilityCatalog(raw: unknown): raw is WorldCapabilityCatalogItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).key === "string" &&
      typeof (item as Record<string, unknown>).label === "string" &&
      typeof (item as Record<string, unknown>).description === "string" &&
      ((item as Record<string, unknown>).category === "core" ||
        (item as Record<string, unknown>).category === "optional" ||
        (item as Record<string, unknown>).category === "platform"),
  );
}

function isValidPromptExamples(raw: unknown): raw is WorldPromptExample[] {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).id === "string" &&
      typeof (item as Record<string, unknown>).title === "string" &&
      typeof (item as Record<string, unknown>).subtitle === "string" &&
      typeof (item as Record<string, unknown>).prompt === "string" &&
      ((item as Record<string, unknown>).category === "history" ||
        (item as Record<string, unknown>).category === "reopen" ||
        (item as Record<string, unknown>).category === "share" ||
        (item as Record<string, unknown>).category === "capabilities" ||
        (item as Record<string, unknown>).category === "send" ||
        (item as Record<string, unknown>).category === "binding" ||
        (item as Record<string, unknown>).category === "action"),
  );
}

/**
 * Returns plain-Chinese setup guides for all 5 platforms, preferring loaded `world-im`
 * manifest `setupGuide` entries (including `capabilityCatalog` & `promptExamples`) when available
 * and falling back to built-in guides cleanly.
 */
export function getSetupGuides(
  worldMod?: WorldImCapabilitiesHooks | null,
): Record<WorldPlatform, WorldPlatformSetupGuide> {
  const result = {} as Record<WorldPlatform, WorldPlatformSetupGuide>;
  for (const platform of WORLD_PLATFORMS) {
    let fromManifest: WorldPlatformSetupGuide | undefined;
    let externalCatalog: WorldCapabilityCatalogItem[] | undefined;
    let externalPrompts: WorldPromptExample[] | undefined;
    try {
      const candidate =
        worldMod?.getManifest?.(platform)?.setupGuide ??
        worldMod?.manifests?.[platform]?.setupGuide;
      if (isValidSetupGuide(candidate)) {
        fromManifest = candidate;
      }
      const rawCat = candidate?.capabilityCatalog ?? worldMod?.getCapabilityCatalog?.(platform);
      if (isValidCapabilityCatalog(rawCat)) {
        externalCatalog = rawCat;
      }
      const rawPrompts = candidate?.promptExamples ?? worldMod?.getPromptExamples?.(platform);
      if (isValidPromptExamples(rawPrompts)) {
        externalPrompts = rawPrompts;
      }
    } catch {
      // Fall back to built-in setup guide.
    }
    const fallback = PLATFORM_SETUP_GUIDES[platform];
    const capabilityCatalog = externalCatalog ?? fallback.capabilityCatalog;
    const promptExamples = externalPrompts ?? fallback.promptExamples;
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
          ...(capabilityCatalog ? { capabilityCatalog } : {}),
          ...(promptExamples ? { promptExamples } : {}),
        }
      : {
          ...fallback,
          ...(capabilityCatalog ? { capabilityCatalog } : {}),
          ...(promptExamples ? { promptExamples } : {}),
        };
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
  } else if (req.platform === "github") {
    const ghAppId = creds.appId?.trim() || (/^\d+$/.test(req.botId.trim()) ? req.botId.trim() : "");
    const ghInstallationId = creds.installationId?.trim() || "";
    const ghPrivateKeyPath = creds.privateKeyPath?.trim() || "";
    const ghPrivateKeyPem = creds.privateKeyPem?.trim() || "";
    const hasKeyOrToken = Boolean(ghPrivateKeyPath || ghPrivateKeyPem || rawToken);

    if (saved && !ghAppId && !ghInstallationId && !hasKeyOrToken) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: "已检测到已保存的 GitHub App 凭据（私钥与令牌已安全隔离）。",
      };
    } else if (rawToken && !ghAppId && !ghInstallationId && !ghPrivateKeyPath && !ghPrivateKeyPem) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: "已检测到 GitHub 访问令牌（PAT 兼容模式，密钥已安全脱敏）。",
      };
    } else if (!ghAppId) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 GitHub App ID，无法签发应用身份令牌。",
        fixHint: "请在 GitHub App 设置页顶部复制 App ID 后填入。",
      };
    } else if (!ghInstallationId && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 GitHub App 的 Installation ID。",
        fixHint: "请打开已安装的 GitHub App 页面，从网址 .../installations/<数字ID> 复制 Installation ID。",
      };
    } else if (!hasKeyOrToken && !saved) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "还没有填写 GitHub App 的 .pem 私钥路径、PEM 私钥内容或访问令牌（Token）。",
        fixHint: "请填写本机 .pem 私钥文件绝对路径，或粘贴 PEM 私钥内容后再试。",
      };
    } else if (ghPrivateKeyPem && !ghPrivateKeyPem.includes("PRIVATE KEY")) {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "failed",
        detail: "GitHub App PEM 私钥内容格式不完整（缺少 PRIVATE KEY 标记）。",
        fixHint: "请确认已完整复制包含 BEGIN/END PRIVATE KEY 的私钥内容，或直接填写 .pem 文件路径。",
      };
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: hasKeyOrToken
          ? "GitHub App ID、Installation ID 与私钥/令牌格式校验通过（敏感凭据已脱敏）。"
          : "已检测到已保存的 GitHub App 凭据。",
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
                  : req.platform === "github"
                    ? "基础权限检查通过（提示：请确认 GitHub App 已开通 Issues 与 Pull requests 的 Read and write 权限并安装到目标仓库）。"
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
    if (seg === "board" || seg === "video" || seg === "post" || seg === "resource" || seg === "repo") {
      return seg;
    }
    if (seg === "private" || seg === "dm") return "private";
    if (seg === "group") return "group";
  }
  if (input.platform === "board") return "board";
  if (input.platform === "github") return "repo";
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
      (input.scopeKey &&
        (input.scopeKey.includes("/topic/") ||
          input.scopeKey.includes("/thread/") ||
          input.scopeKey.includes("/issue/") ||
          input.scopeKey.includes("/pr/") ||
          input.scopeKey.includes("/discussion/"))),
  );
  const segments: string[] | null = (() => {
    if (!hasTopic) return null;
    const issuePrMatch = /\/(issue|pr|discussion)\/([^/]+)(?:\/|$)/.exec(input.scopeKey ?? "");
    if (issuePrMatch) {
      return [issuePrMatch[1]!, issuePrMatch[2]!];
    }
    const scopeParts = input.scopeKey?.split("/") ?? [];
    const segKind =
      scopeParts[4] === "thread" || scopeParts[4] === "topic"
        ? scopeParts[4]
        : input.platform === "telegram"
          ? "topic"
          : input.platform === "github"
            ? "issue"
            : "thread";
    const segId = scopeParts[5] || "1";
    // Use platform-declared segment kind when available (e.g. discord/feishu use 'thread', telegram uses 'topic', github uses 'issue').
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

const CAPABILITY_STATUS_LABELS: Readonly<Record<WorldScopeCapabilityItem["status"], string>> = {
  allowed: "可用",
  locked: "未开通",
  unsupported: "平台不支持",
};

const PLATFORM_DISPLAY_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export interface BuildScopeCapabilityMatrixInput {
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  topicLabel?: string;
  capabilities: WorldScopeCapabilities;
  binding?: WorldBindingRecord;
  /** Optional live platform-reported permissions (e.g. QQ `bot_state` or `GROUP_MESSAGE_CREATE` full-message proof). */
  platformPermissions?: {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  };
  worldMod?: WorldImCapabilitiesHooks | null;
}

function makeCapabilityItem(
  item: Omit<WorldScopeCapabilityItem, "statusLabel"> & { statusLabel?: string },
): WorldScopeCapabilityItem {
  return {
    ...item,
    statusLabel: item.statusLabel ?? CAPABILITY_STATUS_LABELS[item.status],
  };
}

/**
 * Computes a live per-scope Capability Discovery matrix showing exactly what this scope
 * can do right now (`allowed` / `locked` / `unsupported`), why, how to unlock it, and any TTL window.
 */
export function buildScopeCapabilityMatrix(
  input: BuildScopeCapabilityMatrixInput,
): WorldScopeCapabilityItem[] {
  const { platform, chatKind, topicLabel, capabilities, binding, platformPermissions, worldMod } = input;
  const manifest = getPlatformManifest(platform, worldMod);
  const isBound = Boolean(binding && binding.enabled);
  const isGroup = chatKind === "group";
  const observeAll = capabilities.observeAll || binding?.on === "all" || binding?.observe === true;
  const localHistoryEnabled = capabilities.localHistoryEnabled || binding?.retainHistory === true;
  const replyTtlMs =
    platform === "qq" ? 5 * 60_000 : platform === "wechat" ? 10 * 60_000 : 60 * 60_000;

  const items: WorldScopeCapabilityItem[] = [];

  // 1. Core: Inbound Receive
  if (!binding) {
    items.push(
      makeCapabilityItem({
        key: "receive",
        label: "接收消息",
        category: "core",
        status: "locked",
        reason: "当前聊天处于安全白名单状态，尚未关联 AI 对话，默认不会自动触发回复。",
        unlockHint: "在「关联对话」中为这个聊天选一个或新建 AI 对话即可开始接收处理。",
      }),
    );
  } else if (!binding.enabled || binding.on === "off") {
    items.push(
      makeCapabilityItem({
        key: "receive",
        label: "接收消息",
        category: "core",
        status: "locked",
        reason: !binding.enabled
          ? "当前挂载规则已暂停，机器人暂时不会处理入站消息。"
          : binding.observe
            ? "当前为「仅观察不回复」模式，不会主动唤醒 AI。"
            : "当前规则已关闭入站接收（on=off）。",
        unlockHint: "在「回复规则」中将触发方式改为「被 @ 时」或「全部消息」并启用规则。",
      }),
    );
  } else {
    items.push(
      makeCapabilityItem({
        key: "receive",
        label: "接收消息",
        category: "core",
        status: "allowed",
        reason: isGroup
          ? observeAll
            ? "群聊已开启全量消息接收，所有群成员发言都会送入处理。"
            : "群聊已开启被 @ 唤醒模式，在群里 @ 机器人即可触发对话。"
          : "私聊消息会直接送达已关联的专属 AI 对话。",
      }),
    );
  }

  // 2. Core: In-Place Reply
  if (!binding) {
    items.push(
      makeCapabilityItem({
        key: "reply",
        label: "原处回复",
        category: "core",
        status: "locked",
        reason: "尚未关联 AI 对话，机器人默认不会向聊天窗口发送任何消息。",
        unlockHint: "点击「一键关联对话」或新建独立对话即可启用原处回复。",
        ttlMs: replyTtlMs,
      }),
    );
  } else if (!binding.enabled || binding.back === "off") {
    items.push(
      makeCapabilityItem({
        key: "reply",
        label: "原处回复",
        category: "core",
        status: "locked",
        reason: "当前规则设为「不自动发（back=off）」，AI 仅在本机思考，不会回发到平台。",
        unlockHint: "在「回复规则」中将发回方式切换为「回复原处」即可自动回发。",
        ttlMs: replyTtlMs,
      }),
    );
  } else {
    items.push(
      makeCapabilityItem({
        key: "reply",
        label: "原处回复",
        category: "core",
        status: "allowed",
        reason:
          platform === "qq"
            ? "可在原消息 5 分钟/60 秒快捷回复窗口内直接回复（超时绝不静默改为群发）。"
            : platform === "wechat"
              ? "可在微信互动有效窗口内直接原处回复。"
              : "AI 生成回复后会自动精准回发到当前聊天原处。",
        ttlMs: replyTtlMs,
      }),
    );
  }

  // 3. Optional: Proactive Send
  if (platform === "wechat") {
    items.push(
      makeCapabilityItem({
        key: "send",
        label: "主动发消息",
        category: "optional",
        status: "locked",
        reason: "微信受平台互动时间窗口限制，非互动期的主动推送容易被拦截。",
        unlockHint: "建议保持「回复原处」模式，在收到消息后的互动窗口内及时回复。",
        ttlMs: 10 * 60_000,
      }),
    );
  } else if (platform === "feishu" && Boolean(topicLabel)) {
    items.push(
      makeCapabilityItem({
        key: "send",
        label: "主动发消息",
        category: "optional",
        status: "unsupported",
        reason: "飞书话题子串（Thread）不支持独立主动发送，请使用「回复原处」在话题内响应。",
      }),
    );
  } else if (platform === "qq") {
    const qqPlatformProactiveConfirmed = platformPermissions?.proactiveSend === true;
    const qqPlatformProactiveDenied = platformPermissions?.proactiveSend === false;
    const toolAllowed = binding ? binding.allowProactiveTool !== false : true;
    const qqProactiveAvailable =
      !qqPlatformProactiveDenied &&
      toolAllowed &&
      (qqPlatformProactiveConfirmed ||
        (binding ? binding.enabled && binding.back === "send" : capabilities.proactiveSend));
    if (qqProactiveAvailable) {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "allowed",
          reason: qqPlatformProactiveConfirmed
            ? "QQ 平台已开通主动发消息（allow_proactive_msg = true），且已允许 AI 按你的明确指令主动发群消息（平时电脑端聊天不会自动发进群）。"
            : "已开启 QQ 主动发送能力（投递前仍会核验平台主动消息权限与目标指纹）。",
        }),
      );
    } else if (qqPlatformProactiveConfirmed && !toolAllowed) {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "locked",
          statusLabel: "本机已关闭",
          reason: "QQ 平台已开通主动发消息（allow_proactive_msg = true），但你在本机规则关闭了「允许 AI 按指令主动发群消息」。",
          unlockHint: "在「回复规则」中打开「允许 AI 按指令主动发群消息」开关即可启用，不会把电脑私聊同步进群。",
        }),
      );
    } else if (qqPlatformProactiveDenied) {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "locked",
          statusLabel: "平台未开通",
          reason: "QQ 平台当前未对该群开放主动消息权限（allow_proactive_msg = false）。",
          unlockHint: "请在手机 QQ 群资料 → 群机器人设置中开启允许主动发消息。",
        }),
      );
    } else {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "locked",
          reason: "QQ 群聊受平台主动推送额度与权限限制，默认等待平台实网权限确认或手动开启主动发送。",
          unlockHint: "确认 QQ 开放平台已开通主动消息权限后，在「回复规则」确认打开「允许 AI 按指令主动发群消息」。",
        }),
      );
    }
  } else {
    const toolAllowed = binding
      ? binding.enabled && binding.allowProactiveTool !== false
      : capabilities.proactiveSend;
    if (toolAllowed) {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "allowed",
          reason:
            "平台支持主动发消息，且已允许 AI 按你的明确指令向本聊天发送提醒或总结（平时电脑端聊天不会自动同步进群）。",
        }),
      );
    } else {
      items.push(
        makeCapabilityItem({
          key: "send",
          label: "主动发消息",
          category: "optional",
          status: "locked",
          statusLabel: binding ? "本机已关闭" : "未开通",
          reason: binding
            ? "平台支持主动发送，但你在本机规则关闭了「允许 AI 按指令主动发群消息」。"
            : "平台支持主动发送，请先关联对话并按需开启。",
          unlockHint: "在「回复规则」中打开「允许 AI 按你的指令主动发群消息」开关即可启用。",
        }),
      );
    }
  }

  // 4. Optional: Observe All Group Messages (Platform Capability — decoupled from local @ wakeup rule!)
  if (isGroup) {
    const qqPlatformObserveConfirmed = platform === "qq" && platformPermissions?.observeAll === true;
    if (qqPlatformObserveConfirmed) {
      const localWakeupDesc =
        binding?.on === "all"
          ? "本机触发规矩已设为「每句都回」"
          : binding?.on === "off" || binding?.observe
            ? "本机触发规矩当前为「仅旁听（不插嘴）」"
            : "本机触发规矩当前为「被 @ 才回复」（开启本机记录后普通消息仍会静默留存）";
      items.push(
        makeCapabilityItem({
          key: "observe_all",
          label: "全量看群消息",
          category: "optional",
          status: "allowed",
          statusLabel: "平台已开通",
          reason: `QQ 平台已开通全量群消息权限（recv_msg_setting = ${platformPermissions?.receiveScope ?? "all"}）；${localWakeupDesc}。`,
        }),
      );
    } else if (observeAll) {
      items.push(
        makeCapabilityItem({
          key: "observe_all",
          label: "全量看群消息",
          category: "optional",
          status: "allowed",
          reason:
            platform === "telegram"
              ? "已开启全量看群消息（请确保已在 @BotFather 执行 /setprivacy → Disable）。"
              : platform === "discord"
                ? "已开启全量看频道消息（请确保已在开发者后台开启 Message Content Intent）。"
                : "已开启全量群消息观察，不 @ 机器人也能同步上下文。",
        }),
      );
    } else {
      items.push(
        makeCapabilityItem({
          key: "observe_all",
          label: "全量看群消息",
          category: "optional",
          status: "locked",
          reason: "当前默认仅在被 @ 时响应，不会读取群里与机器人无关的普通闲聊。",
          unlockHint:
            platform === "telegram"
              ? "先给 @BotFather 发送 /setprivacy 设为 Disable，再在「回复规则」开启「每句都回」或「仅旁听」。"
              : platform === "discord"
                ? "在 Discord 开发者后台开启 Message Content Intent，再在「回复规则」开启「每句都回」或「仅旁听」。"
                : platform === "qq"
                  ? "确认 QQ 开放平台已开通全量群消息权限后，在「回复规则」切换为「每句都回」或「仅旁听」。"
                  : "在「回复规则」中将触发方式切换为「每句都回」或「仅旁听」。",
        }),
      );
    }
  }

  // Optional QQ live group admin permissions discovered via qq.group.state
  if (platform === "qq" && isGroup && platformPermissions?.adminPermissions) {
    const perms = platformPermissions.adminPermissions;
    if (typeof perms.at_all_members === "boolean") {
      items.push(
        makeCapabilityItem({
          key: "qq.at_all_members",
          label: "群内 @全体成员",
          category: "platform",
          status: perms.at_all_members ? "allowed" : "locked",
          statusLabel: perms.at_all_members ? "平台已授权" : "平台未授权",
          reason: perms.at_all_members
            ? "QQ 平台已授予本机器人在该群 @全体成员 的权限。"
            : "QQ 平台暂未授予本机器人在该群 @全体成员 的权限。",
        }),
      );
    }
    if (typeof perms.recall_others_message === "boolean") {
      items.push(
        makeCapabilityItem({
          key: "qq.recall_others_message",
          label: "撤回他人群消息",
          category: "platform",
          status: perms.recall_others_message ? "allowed" : "locked",
          statusLabel: perms.recall_others_message ? "平台已授权" : "平台未授权",
          reason: perms.recall_others_message
            ? "QQ 平台已授予本机器人在该群撤回他人消息的权限。"
            : "QQ 平台暂未授予本机器人在该群撤回他人消息的权限。",
        }),
      );
    }
  }

  // 5. Optional: Opt-in Local History
  if (localHistoryEnabled) {
    items.push(
      makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "allowed",
        reason: `已开启本机记录（当前缓存 ${capabilities.localHistoryCount} 条），AI 可安全回顾本机保存的近期群聊上下文。`,
      }),
    );
  } else {
    items.push(
      makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "locked",
        reason: "出于隐私保护，本机记录默认关闭；关闭期间不会保存任何聊天内容。",
        unlockHint: "在「本机记录」打开开关即可记录",
      }),
    );
  }

  // 6. Optional: Media Read
  items.push(
    makeCapabilityItem({
      key: "media.read",
      label: "读取图片与语音附件",
      category: "optional",
      status: isBound ? "allowed" : "locked",
      reason: isBound
        ? "支持读取对方发来的图片、语音转写与文件附件信息。"
        : "关联 AI 对话后即可自动读取聊天中的图片与语音附件。",
      ...(isBound ? {} : { unlockHint: "先为该聊天关联一个 AI 对话即可自动启用。" }),
      ...(platform === "qq" ? { ttlMs: 60_000 } : {}),
    }),
  );

  // 7. Optional: Topic / Thread Isolation
  const supportsTopics =
    platform === "telegram" ||
    platform === "feishu" ||
    platform === "discord" ||
    platform === "github" ||
    manifest.supportedResources.some(
      (r) => (r.kind === "group" || r.kind === "repo") && r.maxDepth >= 2,
    );
  if (supportsTopics) {
    items.push(
      makeCapabilityItem({
        key: "topic",
        label: platform === "github" ? "Issue / PR / Discussion 独立上下文隔离" : "话题 / 子区隔离",
        category: "optional",
        status: "allowed",
        reason: topicLabel
          ? `当前已定位到独立子话题「${topicLabel}」，上下文与主群天然隔离。`
          : platform === "github"
            ? "支持将同一仓库下的不同 Issue、PR 与 Discussion 分别绑定到独立 AI 对话，互不串题。"
            : platform === "telegram"
              ? "支持将 Telegram 超级群中的不同 Forum 话题分别绑定到独立 AI 对话。"
              : platform === "feishu"
                ? "支持将飞书群内的不同话题串（Thread）分别绑定到独立 AI 对话。"
                : "支持将 Discord 频道与子区（Thread）分别绑定到独立 AI 对话。",
      }),
    );
  } else {
    items.push(
      makeCapabilityItem({
        key: "topic",
        label: "话题 / 子区隔离",
        category: "optional",
        status: "unsupported",
        reason:
          platform === "qq"
            ? "QQ 群聊为扁平结构，平台本身不支持按子话题拆分独立会话。"
            : "微信聊天为扁平结构，平台不支持按子话题拆分独立会话。",
      }),
    );
  }

  // 8. Optional: Interactive Card / Button Approvals
  const supportsInteractions =
    platform === "discord" ||
    platform === "feishu" ||
    platform === "telegram" ||
    manifest.supportedEvents.some((e) => e.type === "interaction.created");
  if (supportsInteractions) {
    items.push(
      makeCapabilityItem({
        key: "interaction.created",
        label: "卡片按钮交互审批",
        category: "optional",
        status: "allowed",
        reason:
          platform === "discord"
            ? "支持在 Discord 频道内点击原生审批按钮直接批准或拒绝（自带防重复点击与版本冲突保护）。"
            : platform === "feishu"
              ? "支持飞书交互卡片审批回调，并兼容 /confirm 文本指令与本机审批弹窗。"
              : "支持 Telegram 按钮回调与命令审批，并兼容本机审批弹窗。",
        ttlMs: platform === "discord" ? 15 * 60_000 : 5 * 60_000,
      }),
    );
  } else {
    items.push(
      makeCapabilityItem({
        key: "interaction.created",
        label: "卡片按钮交互审批",
        category: "optional",
        status: "unsupported",
        reason:
          platform === "qq"
            ? "QQ 平台暂不支持原生卡片审批按钮，敏感操作会自动走本机审批弹窗或 /confirm 文本指令。"
            : platform === "github"
              ? "GitHub Issue / PR 评论区暂不支持原生按钮回调，敏感操作会自动走本机审批弹窗或 /confirm 文本指令。"
              : "微信通道暂不支持原生卡片审批按钮，敏感操作会走本机审批面板或 /confirm 指令。",
      }),
    );
  }

  // 9. Platform-specific capabilities
  if (platform === "qq") {
    items.push(
      makeCapabilityItem({
        key: "qq.group.state",
        label: "QQ 群能力状态核验",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可随运行态核验 QQ 群的消息接收范围与主动消息开关，防止静默失败。"
          : "为该 QQ 群关联对话后即可自动启用群能力状态核验。",
        ...(isBound ? {} : { unlockHint: "先在「关联对话」中绑定该群并保持 QQ 机器人在线。" }),
      }),
    );
  } else if (platform === "feishu") {
    items.push(
      makeCapabilityItem({
        key: "reaction.add",
        label: "飞书表情回应",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持对群友发来的原消息贴表情回应（如已收到、处理完成）。"
          : "关联对话后可对收到的飞书消息自动贴表情回应。",
        ...(isBound ? {} : { unlockHint: "先为该飞书群关联 AI 对话即可启用。" }),
        ttlMs: 60_000,
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "feishu.card.update",
        label: "飞书 Markdown 卡片排版",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持使用飞书 Markdown 卡片清晰呈现汇报摘要与代码清单。"
          : "关联对话后自动启用飞书 Markdown 卡片排版。",
        ...(isBound ? {} : { unlockHint: "先为该飞书群关联 AI 对话即可启用。" }),
      }),
    );
  } else if (platform === "telegram") {
    items.push(
      makeCapabilityItem({
        key: "reaction.add",
        label: "Telegram 表情回应",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持对原消息添加轻量表情回应以提示机器人已收到。"
          : "关联对话后可启用消息表情回应。",
        ...(isBound ? {} : { unlockHint: "先为该聊天关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "telegram.callback.answer",
        label: "Telegram 按钮回调应答",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持即时应答内联按钮点击，避免客户端按钮一直转圈。"
          : "关联对话后自动启用按钮回调应答。",
        ...(isBound ? {} : { unlockHint: "先为该聊天关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "telegram.chat.info",
        label: "查询 Telegram 群与权限状态",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可实时查询群名、Forum 话题模式开关与机器人在群内的管理权限。"
          : "关联对话后可随时核验 Telegram 群权限状态。",
        ...(isBound ? {} : { unlockHint: "先为该聊天关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "telegram.topic.create",
        label: "主动创建 Forum 话题",
        category: "platform",
        status:
          input.chatKind !== "group"
            ? "unsupported"
            : isBound
              ? "allowed"
              : "locked",
        reason:
          input.chatKind !== "group"
            ? "仅 Telegram 超级群聊（Forum）支持创建独立话题。"
            : isBound
              ? "可在群内主动创建新 Forum 话题并返回对应三层空间路径。"
              : "关联对话后可启用主动创建 Forum 话题能力。",
        ...(input.chatKind === "group" && !isBound
          ? { unlockHint: "先为该群关联 AI 对话并授予机器人 Manage Topics 权限。" }
          : {}),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "telegram.message.edit",
        label: "编辑已发消息",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持原地修改机器人发出的消息内容。"
          : "关联对话后可编辑机器人发出的消息。",
        ...(isBound ? {} : { unlockHint: "先为该聊天关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "telegram.message.delete",
        label: "撤回消息",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持撤回机器人发出的指定消息。"
          : "关联对话后可撤回机器人发出的消息。",
        ...(isBound ? {} : { unlockHint: "先为该聊天关联 AI 对话即可启用。" }),
      }),
    );
  } else if (platform === "discord") {
    items.push(
      makeCapabilityItem({
        key: "discord.defer",
        label: "Discord 交互延迟确认 (Defer)",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "AI 思考超过 3 秒时会自动发送延迟确认，避免按钮交互超时报错。"
          : "关联对话后自动启用 Discord 3 秒延迟确认保护。",
        ...(isBound ? {} : { unlockHint: "先为该频道关联 AI 对话即可启用。" }),
        ttlMs: 3_000,
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "reaction.add",
        label: "Discord 表情回应",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持对频道消息贴表情回应，直观提示处理进度。"
          : "关联对话后可启用频道表情回应。",
        ...(isBound ? {} : { unlockHint: "先为该频道关联 AI 对话即可启用。" }),
        ttlMs: 60_000,
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "discord.channel.info",
        label: "查询 Discord 频道与子区信息",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。"
          : "关联对话后可随时查询频道实时状态。",
        ...(isBound ? {} : { unlockHint: "先为该频道关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "discord.thread.create",
        label: "主动创建 Discord 子线程 (Thread)",
        category: "platform",
        status:
          input.chatKind !== "group"
            ? "unsupported"
            : isBound
              ? "allowed"
              : "locked",
        reason:
          input.chatKind !== "group"
            ? "仅 Discord 服务器频道支持创建子线程（Thread）。"
            : isBound
              ? "可在频道或指定消息下主动新建独立子帖，并返回三层空间路径。"
              : "关联对话后可启用主动创建子线程能力。",
        ...(input.chatKind === "group" && !isBound
          ? { unlockHint: "先为该频道关联 AI 对话并确认机器人有建帖权限。" }
          : {}),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "discord.message.edit",
        label: "编辑已发消息",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持原地修改机器人发出的频道消息内容。"
          : "关联对话后可编辑机器人发出的消息。",
        ...(isBound ? {} : { unlockHint: "先为该频道关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "discord.message.delete",
        label: "撤回频道消息",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持撤回机器人发出的指定消息。"
          : "关联对话后可撤回机器人发出的消息。",
        ...(isBound ? {} : { unlockHint: "先为该频道关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "discord.commands.sync",
        label: "同步 Discord 原生斜杠命令",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可将机器人支持的斜杠命令（Slash Commands）同步注册到服务器或全局，成员输入 / 即可呼出提示。"
          : "关联对话后可同步注册 Discord 原生斜杠命令。",
        ...(isBound ? {} : { unlockHint: "确认机器人具备 applications.commands 权限并关联 AI 对话。" }),
      }),
    );
  } else if (platform === "wechat") {
    items.push(
      makeCapabilityItem({
        key: "wechat.window",
        label: "微信互动窗口保护",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "自动监测微信互动窗口，仅在有效窗口内原处回复，防止触发风控拦截。"
          : "关联对话后自动启用微信互动窗口保护机制。",
        ...(isBound ? {} : { unlockHint: "完成微信扫码登录并为该聊天关联 AI 对话。" }),
        ttlMs: 10 * 60_000,
      }),
    );
  } else if (platform === "github") {
    items.push(
      makeCapabilityItem({
        key: "github.issue.info",
        label: "查询 GitHub Issue / PR 详情",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可实时查询当前 Issue / PR 的标题、状态、标签、负责人与评论统计。"
          : "关联对话后可随时查询 Issue / PR 实时状态。",
        ...(isBound ? {} : { unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.pr.files",
        label: "读取 PR 代码改动与 Diff 补丁",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可只读拉取 PR 改动文件清单、增删统计与安全截断后的 Diff 补丁，辅助代码审查。"
          : "关联对话后可拉取 PR 改动文件与 Diff 补丁。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Pull requests: Read 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.pr.checks",
        label: "查看 PR CI 检查与状态汇总",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "可汇总 PR 最新提交的 Check Runs 与 Commit Status，快速定位失败或等待中的检查。"
          : "关联对话后可实时查看 PR 的 CI 检查结果。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Checks: Read 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.issue.create",
        label: "创建仓库新 Issue",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持在目标仓库直接创建新 Issue（含标题、正文、标签与负责人）并返回新空间路径。"
          : "关联对话后可按指令在仓库中创建新 Issue。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.issue.state",
        label: "打开或关闭 Issue / PR",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持修改当前 Issue / PR 的 open / closed 状态（可选 completed / not_planned / reopened 原因）。"
          : "关联对话后可按指令打开或关闭 Issue / PR。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Issues / Pull requests: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.label.add",
        label: "为 Issue / PR 添加标签",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持自动或按指令为当前 Issue / PR 添加分类标签（如 world-triaged、bug）。"
          : "关联对话后可调用标签能力辅助自动分诊。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.label.remove",
        label: "移除 Issue / PR 标签",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持单个或批量移除当前 Issue / PR 上已过时的标签。"
          : "关联对话后可按指令移除标签。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.assignees.set",
        label: "设置或清空 Issue / PR 负责人",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持为当前 Issue / PR 指派或清空仓库负责人（assignees）。"
          : "关联对话后可按指令指派负责人。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.pr.review",
        label: "提交 PR 代码审查评审",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持提交 COMMENT / APPROVE / REQUEST_CHANGES 正式 PR 代码评审并附带行级建议。"
          : "关联对话后可提交 PR 代码评审。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.pr.reviewers.request",
        label: "邀请 PR 代码审查人",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。"
          : "关联对话后可按指令邀请 PR 审查人。",
        ...(isBound ? {} : { unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.pr.merge",
        label: "合并 Pull Request（需审批 + Contents 写权限）",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持 squash / merge / rebase 合并 PR；执行前必须经过本机或 IM 审批确认，且要求 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。"
          : "关联对话并经过本机/IM 审批且开通 Contents: Read and write 权限后方可合并 PR。",
        unlockHint: "执行合并前需先通过本机审批面板或 IM /confirm 确认，并确保 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "github.discussion.answer",
        label: "标记 Discussion 最佳答案",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持在 Q&A 类型的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。"
          : "关联对话后可标记 Discussion 最佳答案。",
        ...(isBound ? {} : { unlockHint: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。" }),
      }),
    );
    items.push(
      makeCapabilityItem({
        key: "reaction.add",
        label: "GitHub 表情回应",
        category: "platform",
        status: isBound ? "allowed" : "locked",
        reason: isBound
          ? "支持对普通评论、PR 代码行评或主楼添加 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。"
          : "关联对话后可对 Issue / PR 评论添加表情回应。",
        ...(isBound ? {} : { unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。" }),
      }),
    );
  }

  return items;
}

/**
 * Computes explicit context isolation state for a scope:
 * - `"unbound"`: no active enabled binding
 * - `"independent"`: bound to its own session(s), sharing with ZERO other scopes
 * - `"shared"`: shares at least one sessionId with one or more peer enabled scopes
 */
export function computeScopeIsolation(
  scopeKey: string,
  allBindings: readonly WorldBindingRecord[],
  allScopes: readonly Pick<
    WorldScopeNode,
    "scopeKey" | "chatLabel" | "topicLabel" | "platformLabel" | "chatKind"
  >[] = [],
): WorldScopeIsolationInfo {
  const scopeBindings = allBindings.filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    return {
      mode: "unbound",
      label: "暂未绑定对话",
      summary: "当前聊天尚未关联 AI 对话，不会与其他群共享任何上下文。",
      sharedWith: [],
    };
  }

  const scopeByKey = new Map(allScopes.map((s) => [s.scopeKey, s]));
  const sessionIds = new Set(scopeBindings.map((b) => b.sessionId));
  const peerMap = new Map<string, WorldScopeIsolationPeer>();

  for (const b of allBindings) {
    if (!b.enabled || b.scopeKey === scopeKey) continue;
    if (!sessionIds.has(b.sessionId)) continue;
    if (peerMap.has(b.scopeKey)) continue;
    const scopeMeta = scopeByKey.get(b.scopeKey);
    peerMap.set(b.scopeKey, {
      scopeKey: b.scopeKey,
      chatLabel: scopeMeta?.chatLabel ?? b.chatLabel,
      ...((scopeMeta?.topicLabel ?? b.topicLabel)
        ? { topicLabel: scopeMeta?.topicLabel ?? b.topicLabel }
        : {}),
      platformLabel: scopeMeta?.platformLabel ?? PLATFORM_DISPLAY_LABELS[b.platform],
    });
  }

  const sharedWith = [...peerMap.values()];
  const selfKind = scopeByKey.get(scopeKey)?.chatKind ?? scopeBindings[0]!.chatKind;

  if (sharedWith.length === 0) {
    return {
      mode: "independent",
      label: "独立对话（不串群）",
      summary:
        selfKind === "private"
          ? "当前私聊拥有专属独立对话，记忆严格隔离，绝不会串到任何群聊。"
          : "当前群拥有专属独立对话，发言不会串到其他群。",
      sharedWith: [],
    };
  }

  const peerNames = sharedWith
    .map((p) => `「${p.chatLabel}${p.topicLabel ? ` / ${p.topicLabel}` : ""}」`)
    .join("、");

  return {
    mode: "shared",
    label: `与 ${sharedWith.length} 个群共享上下文`,
    summary: `当前群与${peerNames}共用同一个 AI 对话，两边互相能看到对方聊过的内容。`,
    sharedWith,
  };
}

/**
 * Returns 4–5 natural-language prompt examples tailored to the platform and optional chatLabel.
 * Prefers loaded `world-im` manifest examples when available.
 */
export function getScopePromptExamples(
  platform: WorldPlatform,
  chatLabel?: string,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldPromptExample[] {
  const guide = getSetupGuides(worldMod)[platform];
  const base = guide.promptExamples ?? PLATFORM_SETUP_GUIDES[platform].promptExamples ?? [];
  const trimmed = chatLabel?.trim();
  const shouldPersonalize =
    Boolean(trimmed) &&
    trimmed !== "群聊" &&
    trimmed !== "私聊" &&
    trimmed !== "这个群";

  return base.map((item) => ({
    ...item,
    prompt: shouldPersonalize
      ? item.prompt.replace(/这个群/g, `「${trimmed}」`)
      : item.prompt,
  }));
}
