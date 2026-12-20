/**
 * Live Per-Scope Capability Discovery Matrix & Context Isolation Computation.
 *
 * `buildScopeCapabilityMatrix` is decomposed into clean category builders:
 * - Core Messaging (`receive`, `reply`, `send`, `observe_all`, QQ admin perms)
 * - History & Media (`local_history`, `media.read`)
 * - Interactive & Topic (`topic`, `interaction.created`)
 * - Platform-Specific Actions (per-platform builders)
 */
import type {
  WorldBindingRecord,
  WorldChatKind,
  WorldPlatform,
  WorldPlatformManifest,
  WorldScopeCapabilities,
  WorldScopeCapabilityItem,
  WorldScopeIsolationInfo,
  WorldScopeIsolationPeer,
  WorldScopeNode,
} from "../world-vocabulary.js";
import {
  getPlatformManifest,
  PLATFORM_DISPLAY_LABELS,
  type WorldImCapabilitiesHooks,
} from "./manifests.js";

const CAPABILITY_STATUS_LABELS: Readonly<Record<WorldScopeCapabilityItem["status"], string>> = {
  allowed: "可用",
  locked: "未开通",
  unsupported: "平台不支持",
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

interface MatrixBuildContext {
  input: BuildScopeCapabilityMatrixInput;
  manifest: WorldPlatformManifest;
  isBound: boolean;
  isGroup: boolean;
  observeAll: boolean;
  localHistoryEnabled: boolean;
  replyTtlMs: number;
}

function makeCapabilityItem(
  item: Omit<WorldScopeCapabilityItem, "statusLabel"> & { statusLabel?: string },
): WorldScopeCapabilityItem {
  return {
    ...item,
    statusLabel: item.statusLabel ?? CAPABILITY_STATUS_LABELS[item.status],
  };
}

function makeBoundPlatformCapability(params: {
  key: string;
  label: string;
  isBound: boolean;
  allowedReason: string;
  lockedReason: string;
  unlockHint: string;
  alwaysShowUnlockHint?: boolean;
  ttlMs?: number;
}): WorldScopeCapabilityItem {
  const { key, label, isBound, allowedReason, lockedReason, unlockHint, alwaysShowUnlockHint, ttlMs } = params;
  return makeCapabilityItem({
    key,
    label,
    category: "platform",
    status: isBound ? "allowed" : "locked",
    reason: isBound ? allowedReason : lockedReason,
    ...(alwaysShowUnlockHint || !isBound ? { unlockHint } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
}

function buildReceiveCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, isGroup, observeAll } = ctx;
  const { binding } = input;
  if (!binding) {
    return makeCapabilityItem({
      key: "receive",
      label: "接收消息",
      category: "core",
      status: "locked",
      reason: "当前聊天处于安全白名单状态，尚未关联 AI 对话，默认不会自动触发回复。",
      unlockHint: "在「关联对话」中为这个聊天选一个或新建 AI 对话即可开始接收处理。",
    });
  }
  if (!binding.enabled || binding.on === "off") {
    return makeCapabilityItem({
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
    });
  }
  return makeCapabilityItem({
    key: "receive",
    label: "接收消息",
    category: "core",
    status: "allowed",
    reason: isGroup
      ? observeAll
        ? "群聊已开启全量消息接收，所有群成员发言都会送入处理。"
        : "群聊已开启被 @ 唤醒模式，在群里 @ 机器人即可触发对话。"
      : "私聊消息会直接送达已关联的专属 AI 对话。",
  });
}

function buildReplyCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, replyTtlMs } = ctx;
  const { platform, binding } = input;
  if (!binding) {
    return makeCapabilityItem({
      key: "reply",
      label: "原处回复",
      category: "core",
      status: "locked",
      reason: "尚未关联 AI 对话，机器人默认不会向聊天窗口发送任何消息。",
      unlockHint: "点击「一键关联对话」或新建独立对话即可启用原处回复。",
      ttlMs: replyTtlMs,
    });
  }
  if (!binding.enabled || binding.back === "off") {
    return makeCapabilityItem({
      key: "reply",
      label: "原处回复",
      category: "core",
      status: "locked",
      reason: "当前规则设为「不自动发（back=off）」，AI 仅在本机思考，不会回发到平台。",
      unlockHint: "在「回复规则」中将发回方式切换为「回复原处」即可自动回发。",
      ttlMs: replyTtlMs,
    });
  }
  return makeCapabilityItem({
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
  });
}

function buildProactiveSendCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { platform, topicLabel, capabilities, binding, platformPermissions } = ctx.input;

  if (platform === "wechat") {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "locked",
      reason: "微信受平台互动时间窗口限制，非互动期的主动推送容易被拦截。",
      unlockHint: "建议保持「回复原处」模式，在收到消息后的互动窗口内及时回复。",
      ttlMs: 10 * 60_000,
    });
  }
  if (platform === "feishu" && Boolean(topicLabel)) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "unsupported",
      reason: "飞书话题子串（Thread）不支持独立主动发送，请使用「回复原处」在话题内响应。",
    });
  }
  if (platform === "qq") {
    const qqPlatformProactiveConfirmed = platformPermissions?.proactiveSend === true;
    const qqPlatformProactiveDenied = platformPermissions?.proactiveSend === false;
    const toolAllowed = binding ? binding.allowProactiveTool !== false : true;
    const qqProactiveAvailable =
      !qqPlatformProactiveDenied &&
      toolAllowed &&
      (qqPlatformProactiveConfirmed ||
        (binding ? binding.enabled && binding.back === "send" : capabilities.proactiveSend));
    if (qqProactiveAvailable) {
      return makeCapabilityItem({
        key: "send",
        label: "主动发消息",
        category: "optional",
        status: "allowed",
        reason: qqPlatformProactiveConfirmed
          ? "QQ 平台已开通主动发消息（allow_proactive_msg = true），且已允许 AI 按你的明确指令主动发群消息（平时电脑端聊天不会自动发进群）。"
          : "已开启 QQ 主动发送能力（投递前仍会核验平台主动消息权限与目标指纹）。",
      });
    }
    if (qqPlatformProactiveConfirmed && !toolAllowed) {
      return makeCapabilityItem({
        key: "send",
        label: "主动发消息",
        category: "optional",
        status: "locked",
        statusLabel: "本机已关闭",
        reason: "QQ 平台已开通主动发消息（allow_proactive_msg = true），但你在本机规则关闭了「允许 AI 按指令主动发群消息」。",
        unlockHint: "在「回复规则」中打开「允许 AI 按指令主动发群消息」开关即可启用，不会把电脑私聊同步进群。",
      });
    }
    if (qqPlatformProactiveDenied) {
      return makeCapabilityItem({
        key: "send",
        label: "主动发消息",
        category: "optional",
        status: "locked",
        statusLabel: "平台未开通",
        reason: "QQ 平台当前未对该群开放主动消息权限（allow_proactive_msg = false）。",
        unlockHint: "请在手机 QQ 群资料 → 群机器人设置中开启允许主动发消息。",
      });
    }
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "locked",
      reason: "QQ 群聊受平台主动推送额度与权限限制，默认等待平台实网权限确认或手动开启主动发送。",
      unlockHint: "确认 QQ 开放平台已开通主动消息权限后，在「回复规则」确认打开「允许 AI 按指令主动发群消息」。",
    });
  }

  const toolAllowed = binding
    ? binding.enabled && binding.allowProactiveTool !== false
    : capabilities.proactiveSend;
  if (toolAllowed) {
    return makeCapabilityItem({
      key: "send",
      label: "主动发消息",
      category: "optional",
      status: "allowed",
      reason:
        "平台支持主动发消息，且已允许 AI 按你的明确指令向本聊天发送提醒或总结（平时电脑端聊天不会自动同步进群）。",
    });
  }
  return makeCapabilityItem({
    key: "send",
    label: "主动发消息",
    category: "optional",
    status: "locked",
    statusLabel: binding ? "本机已关闭" : "未开通",
    reason: binding
      ? "平台支持主动发送，但你在本机规则关闭了「允许 AI 按指令主动发群消息」。"
      : "平台支持主动发送，请先关联对话并按需开启。",
    unlockHint: "在「回复规则」中打开「允许 AI 按你的指令主动发群消息」开关即可启用。",
  });
}

function buildObserveAllCapability(ctx: MatrixBuildContext): WorldScopeCapabilityItem {
  const { input, observeAll } = ctx;
  const { platform, binding, platformPermissions } = input;
  const qqPlatformObserveConfirmed = platform === "qq" && platformPermissions?.observeAll === true;

  if (qqPlatformObserveConfirmed) {
    const localWakeupDesc =
      binding?.on === "all"
        ? "本机触发规矩已设为「每句都回」"
        : binding?.on === "off" || binding?.observe
          ? "本机触发规矩当前为「仅旁听（不插嘴）」"
          : "本机触发规矩当前为「被 @ 才回复」（开启本机记录后普通消息仍会静默留存）";
    return makeCapabilityItem({
      key: "observe_all",
      label: "全量看群消息",
      category: "optional",
      status: "allowed",
      statusLabel: "平台已开通",
      reason: `QQ 平台已开通全量群消息权限（recv_msg_setting = ${platformPermissions?.receiveScope ?? "all"}）；${localWakeupDesc}。`,
    });
  }
  if (observeAll) {
    return makeCapabilityItem({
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
    });
  }
  return makeCapabilityItem({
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
  });
}

function buildQqAdminPermissionCapabilities(
  adminPermissions: Record<string, boolean>,
): WorldScopeCapabilityItem[] {
  const items: WorldScopeCapabilityItem[] = [];
  if (typeof adminPermissions.at_all_members === "boolean") {
    items.push(
      makeCapabilityItem({
        key: "qq.at_all_members",
        label: "群内 @全体成员",
        category: "platform",
        status: adminPermissions.at_all_members ? "allowed" : "locked",
        statusLabel: adminPermissions.at_all_members ? "平台已授权" : "平台未授权",
        reason: adminPermissions.at_all_members
          ? "QQ 平台已授予本机器人在该群 @全体成员 的权限。"
          : "QQ 平台暂未授予本机器人在该群 @全体成员 的权限。",
      }),
    );
  }
  if (typeof adminPermissions.recall_others_message === "boolean") {
    items.push(
      makeCapabilityItem({
        key: "qq.recall_others_message",
        label: "撤回他人群消息",
        category: "platform",
        status: adminPermissions.recall_others_message ? "allowed" : "locked",
        statusLabel: adminPermissions.recall_others_message ? "平台已授权" : "平台未授权",
        reason: adminPermissions.recall_others_message
          ? "QQ 平台已授予本机器人在该群撤回他人消息的权限。"
          : "QQ 平台暂未授予本机器人在该群撤回他人消息的权限。",
      }),
    );
  }
  return items;
}

/** Category 1: Core Messaging (`receive`, `reply`, `send`, `observe_all`, plus QQ live admin permissions). */
function buildCoreMessagingCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const items: WorldScopeCapabilityItem[] = [
    buildReceiveCapability(ctx),
    buildReplyCapability(ctx),
    buildProactiveSendCapability(ctx),
  ];

  if (ctx.isGroup) {
    items.push(buildObserveAllCapability(ctx));
  }

  if (ctx.input.platform === "qq" && ctx.isGroup && ctx.input.platformPermissions?.adminPermissions) {
    items.push(...buildQqAdminPermissionCapabilities(ctx.input.platformPermissions.adminPermissions));
  }

  return items;
}

/** Category 2: History & Media (`local_history`, `media.read`). */
function buildHistoryAndMediaCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const { input, isBound, localHistoryEnabled } = ctx;
  const { platform, capabilities } = input;

  const historyItem = localHistoryEnabled
    ? makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "allowed",
        reason: `已开启本机记录（当前缓存 ${capabilities.localHistoryCount} 条），AI 可安全回顾本机保存的近期群聊上下文。`,
      })
    : makeCapabilityItem({
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        status: "locked",
        reason: "出于隐私保护，本机记录默认关闭；关闭期间不会保存任何聊天内容。",
        unlockHint: "在「本机记录」打开开关即可记录",
      });

  const mediaItem = makeCapabilityItem({
    key: "media.read",
    label: "读取图片与语音附件",
    category: "optional",
    status: isBound ? "allowed" : "locked",
    reason: isBound
      ? "支持读取对方发来的图片、语音转写与文件附件信息。"
      : "关联 AI 对话后即可自动读取聊天中的图片与语音附件。",
    ...(isBound ? {} : { unlockHint: "先为该聊天关联一个 AI 对话即可自动启用。" }),
    ...(platform === "qq" ? { ttlMs: 60_000 } : {}),
  });

  return [historyItem, mediaItem];
}

/** Category 3: Interactive & Topic capabilities (`topic`, `interaction.created`). */
function buildInteractiveAndTopicCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const { input, manifest } = ctx;
  const { platform, topicLabel } = input;

  const supportsTopics =
    platform === "telegram" ||
    platform === "feishu" ||
    platform === "discord" ||
    platform === "github" ||
    manifest.supportedResources.some(
      (r) => (r.kind === "group" || r.kind === "repo") && r.maxDepth >= 2,
    );

  const topicItem = supportsTopics
    ? makeCapabilityItem({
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
      })
    : makeCapabilityItem({
        key: "topic",
        label: "话题 / 子区隔离",
        category: "optional",
        status: "unsupported",
        reason:
          platform === "qq"
            ? "QQ 群聊为扁平结构，平台本身不支持按子话题拆分独立会话。"
            : "微信聊天为扁平结构，平台不支持按子话题拆分独立会话。",
      });

  const supportsInteractions =
    platform === "discord" ||
    platform === "feishu" ||
    platform === "telegram" ||
    manifest.supportedEvents.some((e) => e.type === "interaction.created");

  const interactionItem = supportsInteractions
    ? makeCapabilityItem({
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
      })
    : makeCapabilityItem({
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
      });

  return [topicItem, interactionItem];
}

function buildQqPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "qq.group.state",
      label: "QQ 群能力状态核验",
      isBound,
      allowedReason: "可随运行态核验 QQ 群的消息接收范围与主动消息开关，防止静默失败。",
      lockedReason: "为该 QQ 群关联对话后即可自动启用群能力状态核验。",
      unlockHint: "先在「关联对话」中绑定该群并保持 QQ 机器人在线。",
    }),
  ];
}

function buildFeishuPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "飞书表情回应",
      isBound,
      allowedReason: "支持对群友发来的原消息贴表情回应（如已收到、处理完成）。",
      lockedReason: "关联对话后可对收到的飞书消息自动贴表情回应。",
      unlockHint: "先为该飞书群关联 AI 对话即可启用。",
      ttlMs: 60_000,
    }),
    makeBoundPlatformCapability({
      key: "feishu.card.update",
      label: "飞书 Markdown 卡片排版",
      isBound,
      allowedReason: "支持使用飞书 Markdown 卡片清晰呈现汇报摘要与代码清单。",
      lockedReason: "关联对话后自动启用飞书 Markdown 卡片排版。",
      unlockHint: "先为该飞书群关联 AI 对话即可启用。",
    }),
  ];
}

function buildTelegramPlatformCapabilities(
  isBound: boolean,
  chatKind: WorldChatKind,
): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "Telegram 表情回应",
      isBound,
      allowedReason: "支持对原消息添加轻量表情回应以提示机器人已收到。",
      lockedReason: "关联对话后可启用消息表情回应。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.callback.answer",
      label: "Telegram 按钮回调应答",
      isBound,
      allowedReason: "支持即时应答内联按钮点击，避免客户端按钮一直转圈。",
      lockedReason: "关联对话后自动启用按钮回调应答。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.chat.info",
      label: "查询 Telegram 群与权限状态",
      isBound,
      allowedReason: "可实时查询群名、Forum 话题模式开关与机器人在群内的管理权限。",
      lockedReason: "关联对话后可随时核验 Telegram 群权限状态。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeCapabilityItem({
      key: "telegram.topic.create",
      label: "主动创建 Forum 话题",
      category: "platform",
      status: chatKind !== "group" ? "unsupported" : isBound ? "allowed" : "locked",
      reason:
        chatKind !== "group"
          ? "仅 Telegram 超级群聊（Forum）支持创建独立话题。"
          : isBound
            ? "可在群内主动创建新 Forum 话题并返回对应三层空间路径。"
            : "关联对话后可启用主动创建 Forum 话题能力。",
      ...(chatKind === "group" && !isBound
        ? { unlockHint: "先为该群关联 AI 对话并授予机器人 Manage Topics 权限。" }
        : {}),
    }),
    makeBoundPlatformCapability({
      key: "telegram.message.edit",
      label: "编辑已发消息",
      isBound,
      allowedReason: "支持原地修改机器人发出的消息内容。",
      lockedReason: "关联对话后可编辑机器人发出的消息。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "telegram.message.delete",
      label: "撤回消息",
      isBound,
      allowedReason: "支持撤回机器人发出的指定消息。",
      lockedReason: "关联对话后可撤回机器人发出的消息。",
      unlockHint: "先为该聊天关联 AI 对话即可启用。",
    }),
  ];
}

function buildDiscordPlatformCapabilities(
  isBound: boolean,
  chatKind: WorldChatKind,
): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "discord.defer",
      label: "Discord 交互延迟确认 (Defer)",
      isBound,
      allowedReason: "AI 思考超过 3 秒时会自动发送延迟确认，避免按钮交互超时报错。",
      lockedReason: "关联对话后自动启用 Discord 3 秒延迟确认保护。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
      ttlMs: 3_000,
    }),
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "Discord 表情回应",
      isBound,
      allowedReason: "支持对频道消息贴表情回应，直观提示处理进度。",
      lockedReason: "关联对话后可启用频道表情回应。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
      ttlMs: 60_000,
    }),
    makeBoundPlatformCapability({
      key: "discord.channel.info",
      label: "查询 Discord 频道与子区信息",
      isBound,
      allowedReason: "可实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。",
      lockedReason: "关联对话后可随时查询频道实时状态。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeCapabilityItem({
      key: "discord.thread.create",
      label: "主动创建 Discord 子线程 (Thread)",
      category: "platform",
      status: chatKind !== "group" ? "unsupported" : isBound ? "allowed" : "locked",
      reason:
        chatKind !== "group"
          ? "仅 Discord 服务器频道支持创建子线程（Thread）。"
          : isBound
            ? "可在频道或指定消息下主动新建独立子帖，并返回三层空间路径。"
            : "关联对话后可启用主动创建子线程能力。",
      ...(chatKind === "group" && !isBound
        ? { unlockHint: "先为该频道关联 AI 对话并确认机器人有建帖权限。" }
        : {}),
    }),
    makeBoundPlatformCapability({
      key: "discord.message.edit",
      label: "编辑已发消息",
      isBound,
      allowedReason: "支持原地修改机器人发出的频道消息内容。",
      lockedReason: "关联对话后可编辑机器人发出的消息。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "discord.message.delete",
      label: "撤回频道消息",
      isBound,
      allowedReason: "支持撤回机器人发出的指定消息。",
      lockedReason: "关联对话后可撤回机器人发出的消息。",
      unlockHint: "先为该频道关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "discord.commands.sync",
      label: "同步 Discord 原生斜杠命令",
      isBound,
      allowedReason: "可将机器人支持的斜杠命令（Slash Commands）同步注册到服务器或全局，成员输入 / 即可呼出提示。",
      lockedReason: "关联对话后可同步注册 Discord 原生斜杠命令。",
      unlockHint: "确认机器人具备 applications.commands 权限并关联 AI 对话。",
    }),
  ];
}

function buildWechatPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "wechat.window",
      label: "微信互动窗口保护",
      isBound,
      allowedReason: "自动监测微信互动窗口，仅在有效窗口内原处回复，防止触发风控拦截。",
      lockedReason: "关联对话后自动启用微信互动窗口保护机制。",
      unlockHint: "完成微信扫码登录并为该聊天关联 AI 对话。",
      ttlMs: 10 * 60_000,
    }),
  ];
}

function buildGithubPlatformCapabilities(isBound: boolean): WorldScopeCapabilityItem[] {
  return [
    makeBoundPlatformCapability({
      key: "github.issue.info",
      label: "查询 GitHub Issue / PR 详情",
      isBound,
      allowedReason: "可实时查询当前 Issue / PR 的标题、状态、标签、负责人与评论统计。",
      lockedReason: "关联对话后可随时查询 Issue / PR 实时状态。",
      unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.files",
      label: "读取 PR 代码改动与 Diff 补丁",
      isBound,
      allowedReason: "可只读拉取 PR 改动文件清单、增删统计与安全截断后的 Diff 补丁，辅助代码审查。",
      lockedReason: "关联对话后可拉取 PR 改动文件与 Diff 补丁。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.checks",
      label: "查看 PR CI 检查与状态汇总",
      isBound,
      allowedReason: "可汇总 PR 最新提交的 Check Runs 与 Commit Status，快速定位失败或等待中的检查。",
      lockedReason: "关联对话后可实时查看 PR 的 CI 检查结果。",
      unlockHint: "确认 GitHub App 具备 Checks: Read 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.issue.create",
      label: "创建仓库新 Issue",
      isBound,
      allowedReason: "支持在目标仓库直接创建新 Issue（含标题、正文、标签与负责人）并返回新空间路径。",
      lockedReason: "关联对话后可按指令在仓库中创建新 Issue。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.issue.state",
      label: "打开或关闭 Issue / PR",
      isBound,
      allowedReason: "支持修改当前 Issue / PR 的 open / closed 状态（可选 completed / not_planned / reopened 原因）。",
      lockedReason: "关联对话后可按指令打开或关闭 Issue / PR。",
      unlockHint: "确认 GitHub App 具备 Issues / Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.label.add",
      label: "为 Issue / PR 添加标签",
      isBound,
      allowedReason: "支持自动或按指令为当前 Issue / PR 添加分类标签（如 world-triaged、bug）。",
      lockedReason: "关联对话后可调用标签能力辅助自动分诊。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.label.remove",
      label: "移除 Issue / PR 标签",
      isBound,
      allowedReason: "支持单个或批量移除当前 Issue / PR 上已过时的标签。",
      lockedReason: "关联对话后可按指令移除标签。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.assignees.set",
      label: "设置或清空 Issue / PR 负责人",
      isBound,
      allowedReason: "支持为当前 Issue / PR 指派或清空仓库负责人（assignees）。",
      lockedReason: "关联对话后可按指令指派负责人。",
      unlockHint: "确认 GitHub App 具备 Issues: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.review",
      label: "提交 PR 代码审查评审",
      isBound,
      allowedReason: "支持提交 COMMENT / APPROVE / REQUEST_CHANGES 正式 PR 代码评审并附带行级建议。",
      lockedReason: "关联对话后可提交 PR 代码评审。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.reviewers.request",
      label: "邀请 PR 代码审查人",
      isBound,
      allowedReason: "支持为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。",
      lockedReason: "关联对话后可按指令邀请 PR 审查人。",
      unlockHint: "确认 GitHub App 具备 Pull requests: Read and write 权限并关联 AI 对话。",
    }),
    makeBoundPlatformCapability({
      key: "github.pr.merge",
      label: "合并 Pull Request（需审批 + Contents 写权限）",
      isBound,
      allowedReason: "支持 squash / merge / rebase 合并 PR；执行前必须经过本机或 IM 审批确认，且要求 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      lockedReason: "关联对话并经过本机/IM 审批且开通 Contents: Read and write 权限后方可合并 PR。",
      unlockHint: "执行合并前需先通过本机审批面板或 IM /confirm 确认，并确保 GitHub App 已开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      alwaysShowUnlockHint: true,
    }),
    makeBoundPlatformCapability({
      key: "github.discussion.answer",
      label: "标记 Discussion 最佳答案",
      isBound,
      allowedReason: "支持在 Q&A 类型的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。",
      lockedReason: "关联对话后可标记 Discussion 最佳答案。",
      unlockHint: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。",
    }),
    makeBoundPlatformCapability({
      key: "reaction.add",
      label: "GitHub 表情回应",
      isBound,
      allowedReason: "支持对普通评论、PR 代码行评或主楼添加 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。",
      lockedReason: "关联对话后可对 Issue / PR 评论添加表情回应。",
      unlockHint: "先为该 Issue / PR 关联 AI 对话即可启用。",
    }),
  ];
}

/** Category 4: Platform-specific action capabilities. */
function buildPlatformSpecificCapabilities(ctx: MatrixBuildContext): WorldScopeCapabilityItem[] {
  const { platform, chatKind } = ctx.input;
  switch (platform) {
    case "qq":
      return buildQqPlatformCapabilities(ctx.isBound);
    case "feishu":
      return buildFeishuPlatformCapabilities(ctx.isBound);
    case "telegram":
      return buildTelegramPlatformCapabilities(ctx.isBound, chatKind);
    case "discord":
      return buildDiscordPlatformCapabilities(ctx.isBound, chatKind);
    case "wechat":
      return buildWechatPlatformCapabilities(ctx.isBound);
    case "github":
      return buildGithubPlatformCapabilities(ctx.isBound);
    default:
      return [];
  }
}

/**
 * Computes a live per-scope Capability Discovery matrix showing exactly what this scope
 * can do right now (`allowed` / `locked` / `unsupported`), why, how to unlock it, and any TTL window.
 */
export function buildScopeCapabilityMatrix(
  input: BuildScopeCapabilityMatrixInput,
): WorldScopeCapabilityItem[] {
  const { platform, chatKind, capabilities, binding, worldMod } = input;
  const ctx: MatrixBuildContext = {
    input,
    manifest: getPlatformManifest(platform, worldMod),
    isBound: Boolean(binding && binding.enabled),
    isGroup: chatKind === "group",
    observeAll: capabilities.observeAll || binding?.on === "all" || binding?.observe === true,
    localHistoryEnabled: capabilities.localHistoryEnabled || binding?.retainHistory === true,
    replyTtlMs: platform === "qq" ? 5 * 60_000 : platform === "wechat" ? 10 * 60_000 : 60 * 60_000,
  };

  return [
    ...buildCoreMessagingCapabilities(ctx),
    ...buildHistoryAndMediaCapabilities(ctx),
    ...buildInteractiveAndTopicCapabilities(ctx),
    ...buildPlatformSpecificCapabilities(ctx),
  ];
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
