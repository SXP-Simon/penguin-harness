/**
 * Write & Control World Agent Tools:
 * - world_request_action
 * - world_send_message
 * - world_manage_binding
 * - world_call_action
 * - world_onboard
 * - world_claim_owner
 * - world_handover_scope
 * - world_filter (dual-direction inbound + outbound hook script management)
 * - world_ask_user
 * - world_relay_session
 * - world_stop_turn
 *
 * Strict DAG rule: MUST NOT import `../world-agent-tools.js` or `./tool-defs-read.js`.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import {
  normalizeWorldControllers,
  type WorldApprovalRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldBackMode,
  type WorldEmitMode,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldOnMode,
  type WorldPendingOwnerClaim,
  type WorldQuestionOption,
  type WorldTrustedControllerRecord,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  isWorldPlatform,
  ONBOARD_SECURITY_NOTICE,
  parseScopeFallback,
  PLATFORM_LABELS,
  READ_ONLY_WORLD_ACTIONS,
  resolveScopeTarget,
  resolveTriggerOrigin,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

export interface WriteWorldAgentTools {
  requestActionTool: BuiltinTool;
  sendMessageTool: BuiltinTool;
  manageBindingTool: BuiltinTool;
  callActionTool: BuiltinTool;
  onboardTool: BuiltinTool;
  claimOwnerTool: BuiltinTool;
  handoverScopeTool: BuiltinTool;
  filterTool: BuiltinTool;
  askUserTool: BuiltinTool;
  relaySessionTool: BuiltinTool;
  stopTurnTool: BuiltinTool;
}

export function createWriteWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): WriteWorldAgentTools {
  const { worldState, controller } = deps;

  // 5. world_request_action (permission: "rw")
  const requestActionTool: BuiltinTool = {
    name: "world_request_action",
    definition: {
      name: "world_request_action",
      permission: "rw",
      description:
        "为敏感 World 操作（单群重开对话 group_reopen、跨群共享上下文 cross_group_share、外部文件发送 file_send、合并 GitHub PR github_pr_merge）发起一条真实的本机审批请求（viewVersion: 1）。绝不绕过审批，返回审批 ID 并提示用户在 Penguin「本机审批」中确认。\n" +
        "Submit a sensitive World action (group_reopen, cross_group_share, file_send, or github_pr_merge) into Penguin's local approval state machine (viewVersion: 1). Never bypasses approval; returns approval ID and instructs the user to confirm in local approvals.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["group_reopen", "cross_group_share", "file_send", "github_pr_merge"],
            description: "Sensitive operation type / 敏感操作类型",
          },
          scopeKey: {
            type: "string",
            description: "Source scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Source chat/group name (optional)",
          },
          targetScopeKey: {
            type: "string",
            description: "Target peer group scopeKey for cross_group_share (optional)",
          },
          targetChatLabel: {
            type: "string",
            description: "Target peer group name for cross_group_share (optional)",
          },
          summary: {
            type: "string",
            description: "Short description of file/attachment to send for file_send (optional)",
          },
          reason: {
            type: "string",
            description: "Reason for requesting this action (optional)",
          },
          mergeMethod: {
            type: "string",
            enum: ["merge", "squash", "rebase"],
            description:
              "GitHub PR merge method for github_pr_merge (merge/squash/rebase, optional)",
          },
          commitTitle: {
            type: "string",
            description: "Optional custom merge commit title for github_pr_merge",
          },
          commitMessage: {
            type: "string",
            description: "Optional custom merge commit message for github_pr_merge",
          },
          sha: {
            type: "string",
            description: "Optional expected head commit SHA for github_pr_merge safety check",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权让 AI 发起重开会话、跨群共享、外发本地文件或合并 GitHub PR 等高危申请。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (
        action !== "group_reopen" &&
        action !== "cross_group_share" &&
        action !== "file_send" &&
        action !== "github_pr_merge"
      ) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason:
              '参数 action 必须为 "group_reopen"、"cross_group_share"、"file_send" 或 "github_pr_merge" 之一。',
          },
          "fatal",
        );
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";
      const reason = asNonEmptyString(args["reason"]);
      const summary = asNonEmptyString(args["summary"]);

      let targetScopeKey = asNonEmptyString(args["targetScopeKey"]);
      const targetChatLabel = asNonEmptyString(args["targetChatLabel"]);
      if (!targetScopeKey && targetChatLabel) {
        const targetRes = resolveScopeTarget(
          { chatLabel: targetChatLabel },
          worldState,
          ctx.sessionId,
        );
        if (!targetRes.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "target_scope_not_found",
            reason: `未找到目标群聊「${targetChatLabel}」：${targetRes.reason}`,
            availableScopes: targetRes.availableScopes,
          });
        }
        targetScopeKey = targetRes.target.scopeKey;
      }

      try {
        let approval: WorldApprovalRecord;
        if (action === "cross_group_share") {
          ({ approval } = controller.requestCrossGroupShare(resolved.target.scopeKey, {
            ...(targetScopeKey ? { targetScopeKey } : {}),
            requestedBy,
          }));
        } else if (action === "group_reopen") {
          ({ approval } = controller.requestGroupReopenApproval(resolved.target.scopeKey, {
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        } else if (action === "github_pr_merge") {
          if (!controller.requestGitHubPrMerge) {
            return yield* emitJsonResult(execCtx, {
              ok: false,
              code: "unsupported_action",
              reason: "当前运行时未启用 GitHub PR 合并审批入口。",
            });
          }
          const rawMethod = asNonEmptyString(args["mergeMethod"]);
          const mergeMethod: "merge" | "squash" | "rebase" | undefined =
            rawMethod === "squash" || rawMethod === "rebase" || rawMethod === "merge"
              ? rawMethod
              : undefined;
          const commitTitle = asNonEmptyString(args["commitTitle"]);
          const commitMessage = asNonEmptyString(args["commitMessage"]);
          const sha = asNonEmptyString(args["sha"]);
          ({ approval } = controller.requestGitHubPrMerge(resolved.target.scopeKey, {
            ...(mergeMethod ? { mergeMethod } : {}),
            ...(commitTitle ? { commitTitle } : {}),
            ...(commitMessage ? { commitMessage } : {}),
            ...(sha ? { sha } : {}),
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        } else {
          ({ approval } = controller.requestFileSendApproval(resolved.target.scopeKey, {
            ...(summary ? { summary } : {}),
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        }

        const version = approval.viewVersion ?? 1;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          status: approval.status,
          approvalId: approval.id,
          kind: approval.kind,
          kindLabel: approval.kindLabel,
          viewVersion: version,
          title: approval.title,
          summary: approval.summary,
          impact: approval.impact,
          sourceScopeKey: approval.sourceScopeKey ?? resolved.target.scopeKey,
          ...(approval.targetScopeKey ? { targetScopeKey: approval.targetScopeKey } : {}),
          instruction: `已提交本机审批请求（审批 ID: ${approval.id}，版本 v${version}），敏感操作绝不会自动跳过审批。请提示用户前往 Penguin「本机审批」面板核对后点击批准或拒绝。`,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: info.code,
          reason: info.reason,
          scopeKey: resolved.target.scopeKey,
        });
      }
    },
  };

  // 6. world_send_message (permission: "rw")
  const sendMessageTool: BuiltinTool = {
    name: "world_send_message",
    definition: {
      name: "world_send_message",
      permission: "rw",
      description:
        "【② 主动发送 / Active Push（与 Binding 解耦）】按用户指令向指定外部群聊/私聊主动发送一条消息或显式原路回复（不要求目标空间先建立 Session 绑定，且不经过被动出站过滤脚本；受账号在线态、调用者信任层级、平台主动消息权限及 sendChecked 防漂移复核保护，与日常自动回复和桌面同步播报相互独立）。\n" +
        "Active Push (decoupled from Session Binding and bypassing passive outbound hook filters): send an explicit proactive message or targeted reply to any World scope via controller.sendProactiveMessage (gated by account online state, caller trust tier, platform permissions, and sendChecked).",
      parameters: {
        type: "object",
        required: ["text"],
        properties: {
          text: {
            type: "string",
            description: "Message text to send / 要发送的文本内容",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name (optional)",
          },
          markdown: {
            type: "boolean",
            description:
              "Whether to render Markdown when supported by the target platform (optional)",
          },
          replyToMessageId: {
            type: "string",
            description:
              "Optional target eventId/messageId to explicitly reply in-place even when back === 'off' / 可选：指定要原路引用回复的消息 eventId（即使 back=off 也可显式原路回复）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权指挥机器人主动向群聊或其他空间发送消息。需要获授权的可信主人或在电脑端操作。",
        });
      }

      const text = asNonEmptyString(args["text"]);
      if (!text) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_text",
            reason: "参数 text 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const replyToMessageId = asNonEmptyString(args["replyToMessageId"]);

      try {
        const result = await controller.sendProactiveMessage({
          scopeKey: resolved.target.scopeKey,
          text,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: result.ok,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(result.code ? { code: result.code } : {}),
          reason: result.reason,
          ...(result.receipt ? { receipt: result.receipt } : {}),
          ...(result.delivery ? { delivery: result.delivery } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 7. world_manage_binding (permission: "rw")
  const manageBindingTool: BuiltinTool = {
    name: "world_manage_binding",
    definition: {
      name: "world_manage_binding",
      permission: "rw",
      description:
        "以受控方式调整单个聊天空间的被动收发挂载规则（upsert/update/pause/resume/remove，如修改 on、observe、back、emit、split、markdown、retainHistory、inboundFilter、outboundFilter）。严禁绕过跨群隔离边界：若尝试把不同群绑到已绑定的会话，会自动触发真实本机审批（viewVersion: 1）而不是直接生效。绝不返回任何密钥。\n" +
        "Manage single-scope World binding settings (upsert, update, pause, resume, remove, including optional inboundFilter / outboundFilter hook names). Enforces cross-group isolation boundary by automatically raising a real v1 cross_group_share approval instead of sharing a session directly. Never exposes raw secrets.",
      parameters: {
        type: "object",
        required: ["operation"],
        properties: {
          operation: {
            type: "string",
            enum: ["upsert", "update", "pause", "resume", "remove"],
            description: "Binding management operation / 操作类型",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to resolve or set (optional)",
          },
          bindingName: {
            type: "string",
            description: "Existing binding name (optional)",
          },
          on: {
            type: "string",
            enum: ["off", "mention", "all"],
            description: "Inbound wakeup mode / 触发方式",
          },
          observe: {
            type: "boolean",
            description: "Observe-only mode / 是否仅观察",
          },
          back: {
            type: "string",
            enum: ["off", "reply", "send"],
            description: "Outbound mode / 发回方式",
          },
          emit: {
            type: "string",
            enum: ["final", "each"],
            description: "Emit cadence / 发送时机",
          },
          split: {
            type: "boolean",
            description: "Split reply by line / 是否按行拆分回复",
          },
          markdown: {
            type: "boolean",
            description: "Render Markdown / 是否启用 Markdown",
          },
          retainHistory: {
            type: "boolean",
            description: "Opt-in local history retention / 是否开启本机记录",
          },
          allowProactiveTool: {
            type: "boolean",
            description:
              "Allow explicit Agent proactive send via world_send_message (independent of auto-reply) / 是否允许 AI 按指令主动发群消息",
          },
          syncDesktopOutput: {
            type: "boolean",
            description:
              "Auto-broadcast desktop-initiated session replies to this chat (default false to prevent leaks) / 是否将电脑端对话自动同步进群（播报模式，默认关闭）",
          },
          inboundFilter: {
            type: "string",
            description:
              "Optional persisted inbound filter rule name attached to this binding / 可选绑定的入站过滤脚本名",
          },
          outboundFilter: {
            type: "string",
            description:
              "Optional persisted outbound filter rule name attached to this binding / 可选绑定的出站过滤脚本名",
          },
          sessionId: {
            type: "string",
            description: "Target sessionId (optional; defaults to current session for upsert)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          operation: asNonEmptyString(args["operation"]) ?? "update",
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权修改机器人的唤醒、回复、历史、播报或解绑规则。请由获授权的可信主人或在电脑端「回复规则」中修改。",
        });
      }

      const op = asNonEmptyString(args["operation"]);
      if (
        op !== "upsert" &&
        op !== "update" &&
        op !== "pause" &&
        op !== "resume" &&
        op !== "remove"
      ) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_operation",
            reason:
              '参数 operation 必须为 "upsert"、"update"、"pause"、"resume" 或 "remove" 之一。',
          },
          "fatal",
        );
      }

      const bindingName = asNonEmptyString(args["bindingName"]);
      let scopeKey = asNonEmptyString(args["scopeKey"]);
      const chatLabel = asNonEmptyString(args["chatLabel"]);

      if (!scopeKey && !bindingName) {
        const resolved = resolveScopeTarget(
          { ...(chatLabel ? { chatLabel } : {}) },
          worldState,
          ctx.sessionId,
        );
        if (!resolved.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: resolved.code,
            reason: resolved.reason,
            availableScopes: resolved.availableScopes,
          });
        }
        scopeKey = resolved.target.scopeKey;
      }

      const rawOn = asNonEmptyString(args["on"]);
      const on: WorldOnMode | undefined =
        rawOn === "off" || rawOn === "mention" || rawOn === "all" ? rawOn : undefined;
      const rawBack = asNonEmptyString(args["back"]);
      const back: WorldBackMode | undefined =
        rawBack === "off" || rawBack === "reply" || rawBack === "send" ? rawBack : undefined;
      const rawEmit = asNonEmptyString(args["emit"]);
      const emit: WorldEmitMode | undefined =
        rawEmit === "final" || rawEmit === "each" ? rawEmit : undefined;
      const observe = typeof args["observe"] === "boolean" ? args["observe"] : undefined;
      const split = typeof args["split"] === "boolean" ? args["split"] : undefined;
      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const retainHistory =
        typeof args["retainHistory"] === "boolean" ? args["retainHistory"] : undefined;
      const allowProactiveTool =
        typeof args["allowProactiveTool"] === "boolean" ? args["allowProactiveTool"] : undefined;
      const syncDesktopOutput =
        typeof args["syncDesktopOutput"] === "boolean" ? args["syncDesktopOutput"] : undefined;
      const inboundFilter =
        args["inboundFilter"] === null
          ? null
          : asNonEmptyString(args["inboundFilter"]) ?? asNonEmptyString(args["inbound_filter"]);
      const outboundFilter =
        args["outboundFilter"] === null
          ? null
          : asNonEmptyString(args["outboundFilter"]) ?? asNonEmptyString(args["outbound_filter"]);
      const explicitSessionId = asNonEmptyString(args["sessionId"]);
      const effectiveSessionId =
        explicitSessionId ?? (op === "upsert" ? ctx.sessionId : undefined);
      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";

      try {
        const res = controller.manageScopeBinding({
          operation: op,
          ...(scopeKey ? { scopeKey } : {}),
          ...(bindingName ? { bindingName } : {}),
          ...(on !== undefined ? { on } : {}),
          ...(observe !== undefined ? { observe } : {}),
          ...(back !== undefined ? { back } : {}),
          ...(emit !== undefined ? { emit } : {}),
          ...(split !== undefined ? { split } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(retainHistory !== undefined ? { retainHistory } : {}),
          ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
          ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
          ...(inboundFilter !== undefined ? { inboundFilter } : {}),
          ...(outboundFilter !== undefined ? { outboundFilter } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(chatLabel ? { chatLabel } : {}),
          requestedBy,
        });

        const safeBinding = res.binding
          ? {
              name: res.binding.name,
              scopeKey: res.binding.scopeKey,
              sessionId: res.binding.sessionId,
              platform: res.binding.platform,
              botId: res.binding.botId,
              chatKind: res.binding.chatKind,
              chatLabel: res.binding.chatLabel,
              ...(res.binding.topicLabel ? { topicLabel: res.binding.topicLabel } : {}),
              enabled: res.binding.enabled,
              on: res.binding.on,
              observe: res.binding.observe,
              back: res.binding.back,
              emit: res.binding.emit,
              split: res.binding.split,
              markdown: res.binding.markdown,
              retainHistory: res.binding.retainHistory,
              ...(res.binding.inboundFilter ? { inboundFilter: res.binding.inboundFilter } : {}),
              ...(res.binding.outboundFilter ? { outboundFilter: res.binding.outboundFilter } : {}),
            }
          : null;

        const safeApproval = res.approval
          ? {
              approvalId: res.approval.id,
              kind: res.approval.kind,
              kindLabel: res.approval.kindLabel,
              status: res.approval.status,
              viewVersion: res.approval.viewVersion ?? 1,
              title: res.approval.title,
              summary: res.approval.summary,
              ...(res.approval.sourceScopeKey
                ? { sourceScopeKey: res.approval.sourceScopeKey }
                : {}),
              ...(res.approval.targetScopeKey
                ? { targetScopeKey: res.approval.targetScopeKey }
                : {}),
            }
          : undefined;

        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          operation: res.operation,
          ...(res.requiresApproval ? { requiresApproval: true } : {}),
          ...(safeApproval ? { approval: safeApproval } : {}),
          ...(safeBinding ? { binding: safeBinding } : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          operation: op,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 8. world_call_action (permission: "rw")
  const callActionTool: BuiltinTool = {
    name: "world_call_action",
    definition: {
      name: "world_call_action",
      permission: "rw",
      description:
        "动态调用目标平台在能力清单中声明的专有动作（如 qq.group.state、reaction.add、feishu.card.update、telegram.topic.create；属于 ② 主动发送与动作通道，与 Binding 解耦）。执行前会先核验实时能力矩阵，若能力为 locked 或 unsupported，直接返回结构化拒绝原因与 unlockHint。\n" +
        "Invoke a manifest-declared platform action (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create) after checking the scope capability matrix. Returns structured refusal with unlockHint if locked or unsupported.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
          action: {
            type: "string",
            description:
              "Manifest-declared action name (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create)",
          },
          args: {
            type: "object",
            description: "Optional action-specific arguments object / 动作参数",
          },
          eventId: {
            type: "string",
            description:
              "Optional source message/event id for message-scoped actions like reaction.add",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (!action) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: "参数 action 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member" && !READ_ONLY_WORLD_ACTIONS.has(action)) {
        const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason: isGitHubAction
            ? `权限不足：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action}）。仅允许调用安全只读动作（github.issue.info、github.pr.files、github.pr.checks）。`
            : `权限不足：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action}）。仅获授权的可信主人或电脑端可调用。`,
        });
      }

      if (action === "github.pr.merge") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          requiresApproval: true,
          code: "approval_required",
          reason:
            '安全保护：合并 GitHub PR（github.pr.merge）属于高危不可逆操作，禁止通过 world_call_action 直接执行。请改用 world_request_action（action: "github_pr_merge"）提交本机审批，由主人确认后再执行合并。',
        });
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const rawActionArgs = args["args"];
      const actionArgs =
        rawActionArgs !== null && typeof rawActionArgs === "object" && !Array.isArray(rawActionArgs)
          ? (rawActionArgs as Record<string, unknown>)
          : undefined;
      const eventId = asNonEmptyString(args["eventId"]);

      try {
        const res = await controller.callScopeAction({
          scopeKey: resolved.target.scopeKey,
          action,
          ...(actionArgs ? { args: actionArgs } : {}),
          ...(eventId ? { eventId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          status: res.status,
          action: res.action,
          scopeKey: res.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(res.viaTransport !== undefined ? { viaTransport: res.viaTransport } : {}),
          ...(res.result ? { result: res.result } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          reason: res.reason,
          ...(res.unlockHint ? { unlockHint: res.unlockHint } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "unsupported",
          action,
          scopeKey: resolved.target.scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 11. world_onboard (permission: "rw"; local_desktop or trusted_controller only)
  const onboardTool: BuiltinTool = {
    name: "world_onboard",
    definition: {
      name: "world_onboard",
      permission: "rw",
      description:
        "【Day 0 机器人接入首选工具】当用户说「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「帮我连上微信/QQ/飞书/TG/Discord」「看看机器人接入/在线状态」时，请立即调用本工具（先用 action='status' 查现状，或直接用 action='start' 生成聊天流内零跳转交互接入卡与 5 分钟一次性安全录入链接），切勿凭空猜测配置流程！支持：查看接入与在线状态（status）、发起标准接入引导流（start，返回 worldOnboardCard 结构化卡片、oneTimeUrl、扫码端点与 CLI 兜底命令）、单独签发 5 分钟单次有效本机安全提交短链（onetime）。仅允许本机电脑端或可信主人调用。严禁要求用户在聊天框或第三方 IM 中发送任何明文 Token、AppSecret 或 PEM 私钥。\n" +
        "FIRST-CALL Day 0 onboarding tool: whenever the user wants to connect a QQ/WeChat/Telegram/Discord/Feishu/GitHub bot or chat with Penguin on their phone, IMMEDIATELY call `world_onboard` (`status` or `start`) instead of guessing. `action='start'` returns a structured `worldOnboardCard: true` payload (with `challenge`, `oneTimeUrl`, `cliCommand`, `qrSupported`, `qrEndpoint`, `securityNotice`) for zero-redirect in-chat onboarding. Allowed ONLY for local_desktop and trusted_controller. NEVER asks users to paste raw secrets into chat.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["status", "start", "onetime"],
            description: "Onboarding action: status, start, or onetime / 操作类型",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description:
              "Target platform (required for start and onetime) / 目标平台（start 与 onetime 必填）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权查看机器人接入配置状态或发起平台接入流程。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "status" && action !== "start" && action !== "onetime") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "status"、"start" 或 "onetime"。',
          },
          "fatal",
        );
      }

      if (action === "status") {
        try {
          if (controller.getAuthStatus) {
            const raw = await controller.getAuthStatus();
            const normalized = Array.isArray(raw) ? { accounts: raw } : raw;
            return yield* emitJsonResult(execCtx, {
              ok: true,
              action: "status",
              ...normalized,
              securityNotice: normalized.securityNotice ?? ONBOARD_SECURITY_NOTICE,
            });
          }

          const runtime = controller.status();
          const receiverByBot = new Map(
            runtime.activeReceivers.map((r) => [`${r.platform}:${r.botId}`, r]),
          );
          const accounts: WorldAuthAccountSummary[] = worldState.listAccounts().map((acc) => {
            const receiver = receiverByBot.get(`${acc.platform}:${acc.botId}`);
            const controllers = normalizeWorldControllers(acc.config.controllers);
            return {
              name: acc.name,
              platform: acc.platform,
              platformLabel: PLATFORM_LABELS[acc.platform],
              botId: acc.botId,
              botLabel: acc.botLabel,
              enabled: acc.enabled,
              hasCredentials: Boolean(receiver),
              connected: Boolean(receiver),
              transportState: receiver ? "connected" : "disconnected",
              controllerCount: controllers.length,
              sessionGranularity: acc.sessionGranularity ?? "per_channel",
            };
          });
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "status",
            accounts,
            supportedPlatforms: ["wechat", "qq", "telegram", "discord", "feishu", "github"],
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "status",
            code: info.code,
            reason: info.reason,
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        }
      }

      // action === "onetime"
      if (action === "onetime") {
        const rawPlatform = asNonEmptyString(args["platform"]);
        if (!isWorldPlatform(rawPlatform)) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "onetime",
              code: "invalid_platform",
              reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
            },
            "fatal",
          );
        }
        try {
          if (!controller.createOneTimeAuthSubmit) {
            return yield* emitJsonResult(execCtx, {
              ok: false,
              action: "onetime",
              platform: rawPlatform,
              code: "onetime_auth_unavailable",
              reason:
                "当前运行时未启用一次性安全提交链接功能，请改用本机终端 `penguin world --server <url> auth set <platform> --prompt` 安全录入凭据。",
              securityNotice: ONBOARD_SECURITY_NOTICE,
            });
          }
          const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
          const securityNotice = submit.securityNotice || ONBOARD_SECURITY_NOTICE;
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "onetime",
            submit: {
              ...submit,
              securityNotice,
            },
            url: submit.url,
            code: submit.code,
            platform: submit.platform,
            platformLabel: submit.platformLabel,
            expiresAt: submit.expiresAt,
            securityNotice,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "onetime",
            platform: rawPlatform,
            code: info.code,
            reason: info.reason,
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        }
      }

      // action === "start"
      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "start",
            code: "invalid_platform",
            reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
          },
          "fatal",
        );
      }

      try {
        if (controller.startAuthFlow) {
          const rawChallenge = await controller.startAuthFlow(rawPlatform);
          let oneTimeUrl = rawChallenge.oneTimeUrl;
          if (!oneTimeUrl && controller.createOneTimeAuthSubmit) {
            try {
              const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
              if (submit?.url) {
                oneTimeUrl = submit.url;
              }
            } catch {
              // Non-fatal: continue returning challenge without oneTimeUrl
            }
          }
          const securityNotice = rawChallenge.securityNotice || ONBOARD_SECURITY_NOTICE;
          const challenge: WorldAuthChallenge = {
            ...rawChallenge,
            ...(oneTimeUrl ? { oneTimeUrl } : {}),
            securityNotice,
          };
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "start",
            worldOnboardCard: true,
            platform: challenge.platform,
            platformLabel: challenge.platformLabel,
            challenge,
            ...(challenge.oneTimeUrl ? { oneTimeUrl: challenge.oneTimeUrl } : {}),
            cliCommand: challenge.cliCommand,
            qrSupported: challenge.qrSupported,
            ...(challenge.qrEndpoint ? { qrEndpoint: challenge.qrEndpoint } : {}),
            securityNotice,
          });
        }

        const guide = controller.getSetupGuides()[rawPlatform];
        const qrSupported = rawPlatform === "wechat" || rawPlatform === "qq";
        const qrEndpoint = qrSupported
          ? `/api/sessions/:sessionId/messaging/${rawPlatform}/scan`
          : undefined;
        const kind: WorldAuthChallenge["kind"] = qrSupported
          ? "qr_scan"
          : rawPlatform === "github"
            ? "app_key"
            : "credential_input";
        const cliCommand =
          rawPlatform === "github"
            ? "penguin world --server http://127.0.0.1:7369 auth set github --app-id <APP_ID> --installation-id <INSTALL_ID> --private-key-path <PEM_PATH> --repos <owner/repo>"
            : rawPlatform === "telegram" || rawPlatform === "discord"
              ? `penguin world --server http://127.0.0.1:7369 auth set ${rawPlatform} --token <BOT_TOKEN>`
              : `penguin world --server http://127.0.0.1:7369 auth set ${rawPlatform} --app-id <APP_ID> --app-secret <APP_SECRET>`;
        let oneTimeUrl: string | undefined;
        if (controller.createOneTimeAuthSubmit) {
          try {
            const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
            if (submit?.url) {
              oneTimeUrl = submit.url;
            }
          } catch {
            // Non-fatal fallback
          }
        }
        const challenge: WorldAuthChallenge = {
          platform: rawPlatform,
          platformLabel: PLATFORM_LABELS[rawPlatform],
          kind,
          title: `接入 ${PLATFORM_LABELS[rawPlatform]} 机器人`,
          summary: guide?.tagline ?? `按标准安全流程接入 ${PLATFORM_LABELS[rawPlatform]}。`,
          steps: guide?.quickstartSteps ?? [
            `在本机桌面端安全输入卡或本机终端运行：${cliCommand}`,
            "探活上线后发送第一条私聊消息，随后在电脑端执行首消息认主。",
          ],
          cliCommand,
          ...(oneTimeUrl ? { oneTimeUrl } : {}),
          qrSupported,
          ...(qrEndpoint ? { qrEndpoint } : {}),
          fields: (guide?.fields ?? []).map((f) => ({
            key: f.key,
            label: f.label,
            required: f.required,
            ...(f.secret ? { secret: true } : {}),
            ...(f.hint ? { hint: f.hint } : {}),
          })),
          securityNotice: ONBOARD_SECURITY_NOTICE,
        };
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "start",
          worldOnboardCard: true,
          platform: challenge.platform,
          platformLabel: challenge.platformLabel,
          challenge,
          ...(challenge.oneTimeUrl ? { oneTimeUrl: challenge.oneTimeUrl } : {}),
          cliCommand: challenge.cliCommand,
          qrSupported: challenge.qrSupported,
          ...(challenge.qrEndpoint ? { qrEndpoint: challenge.qrEndpoint } : {}),
          securityNotice: ONBOARD_SECURITY_NOTICE,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action: "start",
          platform: rawPlatform,
          code: info.code,
          reason: info.reason,
          securityNotice: ONBOARD_SECURITY_NOTICE,
        });
      }
    },
  };

  // 12. world_claim_owner (permission: "rw"; STRICTLY local_desktop ONLY!)
  const claimOwnerTool: BuiltinTool = {
    name: "world_claim_owner",
    definition: {
      name: "world_claim_owner",
      permission: "rw",
      description:
        "查看等待首消息认主的外部发送者列表（list），或将首个发消息的发送者确认为该机器人的本机可信主人并可选自动绑定私聊（claim）。安全硬边界：仅限本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（含私聊或可信主人）远程调用。\n" +
        "List pending first-message owner claims or claim the first owner for a bot (optionally auto-binding private chat). STRICTLY restricted to local_desktop — NEVER callable from external IM senders.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["list", "claim"],
            description: "Owner claim operation: list or claim / 操作类型",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description: "Target platform (required for claim) / 目标平台（claim 必填）",
          },
          botId: {
            type: "string",
            description: "Target botId (required for claim) / 机器人 ID（claim 必填）",
          },
          senderId: {
            type: "string",
            description:
              "Target senderId to grant as owner (required for claim) / 待设为可信主人的发送者 ID（claim 必填）",
          },
          label: {
            type: "string",
            description: "Optional human-friendly display label for the owner / 可选主人备注名称",
          },
          bindPrivateChat: {
            type: "boolean",
            description:
              "Whether to auto-bind the owner's private chat (default true) / 是否自动绑定私聊（默认 true）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier !== "local_desktop") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "local_desktop_only",
          triggerTier: trigger.tier,
          reason:
            "安全边界拦截：首消息认主（world_claim_owner）严格限制为 Penguin 本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（包括私聊）远程自认或变更可信主人身份。请在电脑端桌面或本机终端执行 `penguin world auth owners / claim-owner`。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "claim") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "list" 或 "claim"。',
          },
          "fatal",
        );
      }

      if (action === "list") {
        try {
          if (controller.listPendingOwnerClaims) {
            const claims = await controller.listPendingOwnerClaims();
            return yield* emitJsonResult(execCtx, {
              ok: true,
              action: "list",
              count: claims.length,
              pendingOwners: claims,
            });
          }

          const accounts = worldState.listAccounts();
          const ownerlessAccounts = accounts.filter(
            (acc) => normalizeWorldControllers(acc.config.controllers).length === 0,
          );
          const pendingOwners: WorldPendingOwnerClaim[] = [];
          for (const acc of ownerlessAccounts) {
            const speakers = worldState.listRecentSpeakers({
              platform: acc.platform,
              botId: acc.botId,
            });
            for (const sp of speakers) {
              pendingOwners.push({
                platform: acc.platform,
                platformLabel: PLATFORM_LABELS[acc.platform],
                botId: acc.botId,
                accountName: acc.name,
                botLabel: acc.botLabel,
                senderId: sp.senderId,
                ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
                scopeKey: sp.scopeKey,
                chatKind: sp.scopeKey.includes("/private/") ? "private" : "group",
                chatLabel: sp.chatLabel,
                messageCount: sp.messageCount,
                lastSeenAt: sp.lastSeenAt,
              });
            }
          }
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "list",
            count: pendingOwners.length,
            pendingOwners,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "list",
            code: info.code,
            reason: info.reason,
          });
        }
      }

      // action === "claim"
      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "claim",
            code: "invalid_platform",
            reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
          },
          "fatal",
        );
      }
      const botId = asNonEmptyString(args["botId"]);
      const senderId = asNonEmptyString(args["senderId"]);
      if (!botId || !senderId) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "claim",
            code: "missing_required_fields",
            reason: "claim 操作缺少必填参数 botId 或 senderId。",
          },
          "fatal",
        );
      }
      const label = asNonEmptyString(args["label"]);
      const bindPrivateChat =
        typeof args["bindPrivateChat"] === "boolean" ? args["bindPrivateChat"] : true;

      try {
        if (controller.claimFirstOwner) {
          const result = await controller.claimFirstOwner({
            platform: rawPlatform,
            botId,
            senderId,
            ...(label ? { label } : {}),
            bindPrivateChat,
          });
          return yield* emitJsonResult(execCtx, {
            ok: result.ok ?? true,
            action: "claim",
            platform: rawPlatform,
            botId,
            senderId,
            ...result,
          });
        }

        const account = worldState
          .listAccounts()
          .find((a) => a.platform === rawPlatform && a.botId === botId);
        if (!account) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "claim",
            code: "world_account_not_found",
            reason: `未找到机器人账号（${rawPlatform}/${botId}）。`,
          });
        }
        const existing = normalizeWorldControllers(account.config.controllers);
        const granted: WorldTrustedControllerRecord = {
          senderId,
          ...(label ? { label } : {}),
          grantedAt: new Date().toISOString(),
        };
        const nextControllers = [...existing.filter((c) => c.senderId !== senderId), granted];
        worldState.upsertAccount({
          name: account.name,
          platform: account.platform,
          botId: account.botId,
          botLabel: account.botLabel,
          agentId: account.agentId,
          autoSession: account.autoSession,
          defaultOn: account.defaultOn,
          defaultBack: account.defaultBack,
          retainHistory: account.retainHistory,
          enabled: account.enabled,
          config: { ...account.config, controllers: nextControllers },
        });
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "claim",
          accountName: account.name,
          platform: rawPlatform,
          botId,
          senderId,
          controller: granted,
          bindPrivateChat,
          summary: `已将 ${label ?? senderId} 设为 ${account.botLabel} 的可信主人。`,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action: "claim",
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 13. world_handover_scope (permission: "rw"; local_desktop or trusted_controller only)
  const handoverScopeTool: BuiltinTool = {
    name: "world_handover_scope",
    definition: {
      name: "world_handover_scope",
      permission: "rw",
      description:
        "在 Router-Worker 并发协作中将某个精确空间（如 GitHub PR / 话题 / 群聊）直通接管给指定 Worker Session（handover，精确绑定严格优先于 per_account Router），或摘除直通让该空间自动回落给 Router（release）。内置同 scopeKey 防重复派工互斥（默认复用运行中 Worker 并返回 reusedExisting: true / code: 'worker_already_running'，除非传 forceNew: true）与全局并发上限护栏（达到 maxConcurrentWorkers 时返回 code: 'worker_concurrency_limit' 与 activeWorkers 列表）。仅允许本机电脑端或可信主人调用，严禁未授权群友或公开评论者调用。\n" +
        "Hand over an exact scope (e.g. a GitHub PR or topic) to a dedicated Worker session (Pass-Through overriding per_account Router) or release it back to the Router. Built-in same-scopeKey deduplication (`worker_already_running`, override with `forceNew: true`) and global concurrency cap (`worker_concurrency_limit` with `activeWorkers`). Allowed ONLY for local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action", "scopeKey"],
        properties: {
          action: {
            type: "string",
            enum: ["handover", "release"],
            description:
              "handover (bind exact scope to Worker) or release (remove Pass-Through and fall back to Router)",
          },
          scopeKey: {
            type: "string",
            description:
              "Exact target scopeKey (e.g. github/12345/repo/octocat/penguin/pr/43) / 目标精确空间 scopeKey",
          },
          sessionId: {
            type: "string",
            description:
              "Target Worker sessionId for handover (optional; when prompt/repoPath/branch is given without sessionId, spawns a new Worker session; otherwise defaults to current session)",
          },
          title: {
            type: "string",
            description: "Optional Worker session/binding title for handover / 可选接管标题或备注",
          },
          prompt: {
            type: "string",
            description:
              "Optional initial task prompt to dispatch to the Worker session / 可选派发给 Worker 的任务提示词",
          },
          repoPath: {
            type: "string",
            description:
              "Optional local git repository path for isolated worktree creation / 可选本地 Git 仓库路径（用于派生隔离 worktree）",
          },
          branch: {
            type: "string",
            description: "Optional git branch name for the Worker worktree / 可选 Worker 工作分支名",
          },
          notifyScopeKey: {
            type: "string",
            description:
              "Optional scopeKey (e.g. owner private chat) to notify on Worker completion or failure / 可选完成后回报通知空间",
          },
          cleanupWorktree: {
            type: "boolean",
            description:
              "Optional flag on release to clean up the Worker's git worktree / release 时是否清理 Worker 的隔离 worktree",
          },
          forceNew: {
            type: "boolean",
            description:
              "Optional flag on handover to force spawning a brand-new Worker even if this scopeKey already has a running Worker (default false — reuses existing Worker with code 'worker_already_running') / 可选：强制新开 Worker（默认 false，已有运行中 Worker 时自动复用）",
          },
          on: {
            type: "string",
            enum: ["off", "mention", "all"],
            description: "Optional inbound wakeup mode for the Pass-Through binding / 可选触发方式",
          },
          back: {
            type: "string",
            enum: ["off", "reply", "send"],
            description: "Optional outbound reply mode for the Pass-Through binding / 可选发回方式",
          },
          retainHistory: {
            type: "boolean",
            description: "Optional opt-in local history retention flag / 可选是否开启本机历史留存",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权执行空间直通接管（handover）或摘绑释放（release）。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "handover" && action !== "release") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "handover" 或 "release"。',
          },
          "fatal",
        );
      }

      const scopeKey = asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action,
            code: "missing_scope_key",
            reason: "缺少必填参数 scopeKey。",
          },
          "fatal",
        );
      }

      const explicitSessionId = asNonEmptyString(args["sessionId"]);
      const title = asNonEmptyString(args["title"]);
      const prompt = asNonEmptyString(args["prompt"]);
      const repoPath = asNonEmptyString(args["repoPath"]);
      const branch = asNonEmptyString(args["branch"]);
      const notifyScopeKey = asNonEmptyString(args["notifyScopeKey"]);
      const cleanupWorktree =
        typeof args["cleanupWorktree"] === "boolean" ? args["cleanupWorktree"] : undefined;
      const forceNew = typeof args["forceNew"] === "boolean" ? args["forceNew"] : undefined;
      const isSpawningWorker = Boolean(prompt || repoPath || branch);
      const effectiveSessionId =
        explicitSessionId ?? (action === "handover" && !isSpawningWorker ? ctx.sessionId : undefined);
      const rawOn = asNonEmptyString(args["on"]);
      const on: WorldOnMode | undefined =
        rawOn === "off" || rawOn === "mention" || rawOn === "all" ? rawOn : undefined;
      const rawBack = asNonEmptyString(args["back"]);
      const back: WorldBackMode | undefined =
        rawBack === "off" || rawBack === "reply" || rawBack === "send" ? rawBack : undefined;
      const retainHistory =
        typeof args["retainHistory"] === "boolean" ? args["retainHistory"] : undefined;
      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";

      try {
        if (controller.handoverScope) {
          const res = await controller.handoverScope({
            action,
            release: action === "release",
            scopeKey,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(ctx.sessionId ? { parentSessionId: ctx.sessionId } : {}),
            ...(title ? { title } : {}),
            ...(prompt ? { prompt } : {}),
            ...(repoPath ? { repoPath } : {}),
            ...(branch ? { branch } : {}),
            ...(notifyScopeKey ? { notifyScopeKey } : {}),
            ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
            ...(forceNew !== undefined ? { forceNew } : {}),
            ...(on !== undefined ? { on } : {}),
            ...(back !== undefined ? { back } : {}),
            ...(retainHistory !== undefined ? { retainHistory } : {}),
            requestedBy,
          });
          const summary =
            res.summary ??
            (res.code === "worker_concurrency_limit"
              ? res.reason ??
                `已达到全局并发 Worker 上限（${res.activeWorkerCount ?? "?"} / ${res.maxConcurrentWorkers ?? "?"}），请等待现有 Worker 完成或释放后再派工。`
              : res.reusedExisting || res.code === "worker_already_running"
                ? `目标空间已有运行中的 Worker（${res.workerRun?.sessionId ?? res.binding?.sessionId ?? scopeKey}），已自动复用避免重复派工。`
                : undefined);
          return yield* emitJsonResult(execCtx, {
            ...res,
            ok: res.ok,
            action: res.action ?? action,
            scopeKey: res.scopeKey ?? scopeKey,
            ...(res.reusedExisting !== undefined ? { reusedExisting: res.reusedExisting } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.activeWorkerCount !== undefined
              ? { activeWorkerCount: res.activeWorkerCount }
              : {}),
            ...(res.maxConcurrentWorkers !== undefined
              ? { maxConcurrentWorkers: res.maxConcurrentWorkers }
              : {}),
            ...(res.activeWorkers !== undefined ? { activeWorkers: res.activeWorkers } : {}),
            ...(summary ? { summary } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
          });
        }

        // Graceful fallback when controller.handoverScope is not mounted
        if (action === "release") {
          const res = controller.manageScopeBinding({
            operation: "remove",
            scopeKey,
            requestedBy,
          });
          return yield* emitJsonResult(execCtx, {
            ok: res.ok,
            action: "release",
            scopeKey,
            ...(res.binding ? { removedBindingName: res.binding.name } : {}),
            ...(res.summary ? { summary: res.summary } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
          });
        }

        if (!effectiveSessionId) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "handover",
            scopeKey,
            code: "missing_session_id",
            reason: "handover 需要提供目标 Worker 的 sessionId。",
          });
        }

        const res = controller.manageScopeBinding({
          operation: "upsert",
          scopeKey,
          sessionId: effectiveSessionId,
          ...(title ? { chatLabel: title } : {}),
          on: on ?? "all",
          back: back ?? "reply",
          ...(retainHistory !== undefined ? { retainHistory } : {}),
          requestedBy,
        });
        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          action: "handover",
          scopeKey,
          isPassThrough: res.ok,
          ...(res.binding ? { binding: res.binding } : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          scopeKey,
          code: info.code,
          reason: info.reason,
          ...(typeof rec?.summary === "string"
            ? { summary: rec.summary }
            : info.code === "worker_concurrency_limit"
              ? { summary: info.reason }
              : {}),
          ...(typeof rec?.activeWorkerCount === "number"
            ? { activeWorkerCount: rec.activeWorkerCount }
            : {}),
          ...(typeof rec?.maxConcurrentWorkers === "number"
            ? { maxConcurrentWorkers: rec.maxConcurrentWorkers }
            : {}),
          ...(Array.isArray(rec?.activeWorkers) ? { activeWorkers: rec.activeWorkers } : {}),
        });
      }
    },
  };

  // 14. world_filter (permission: "rw"; dual-direction inbound & outbound hook filters;
  //     list read-only for all, set/rm STRICTLY local_desktop & trusted_controller!)
  const filterTool: BuiltinTool = {
    name: "world_filter",
    definition: {
      name: "world_filter",
      permission: "rw",
      description:
        "查看（list）、配置（set）或移除（rm）持久化运行时双端过滤脚本（支持 direction: 'inbound' 被动接收过滤与 direction: 'outbound' 被动发送过滤，支持按 binding_name 直挂到单条 Binding 或按 scopeKey/通配符复用；出站方向仅支持 command 脚本且默认 on_error: 'drop' fail-closed，不支持 debounce）。list 对所有角色只读可用；set/rm 严格限制为本机电脑端（local_desktop）或可信主人（trusted_controller），严禁未授权普通群友挂载或修改任何入站/出站过滤脚本。\n" +
        "List, create/update, or remove persisted runtime inbound/outbound hook filters (direction: 'inbound' | 'outbound', optional binding_name, fail-closed on_error: 'drop' | 'dispatch' | 'send'; outbound supports command scripts only, never debounce). `list` is read-only for all tiers; `set` and `rm` are STRICTLY restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["list", "set", "rm"],
            description: "Filter operation: list, set, or rm / 操作类型",
          },
          name: {
            type: "string",
            description:
              "Unique filter name (required for set and rm) / 过滤器唯一名称（set 与 rm 必填）",
          },
          direction: {
            type: "string",
            enum: ["inbound", "outbound"],
            description:
              'Hook direction: "inbound" (default) or "outbound" (also optional filter for list) / 过滤方向：入站（默认）或出站',
          },
          binding_name: {
            type: "string",
            description:
              "Optional Binding name to attach this filter directly to (or filter by in list) / 可选直挂的 Binding 名称（list 时也可用于筛选）",
          },
          bindingName: {
            type: "string",
            description: "Alias of binding_name / binding_name 别名",
          },
          scopeKey: {
            type: "string",
            description:
              'Target scopeKey or "*" wildcard (default "*" for set; optional filter for list) / 生效空间（支持 "*" 或平台前缀，set 默认 "*"）',
          },
          scope_key: {
            type: "string",
            description: "Alias of scopeKey / scopeKey 别名",
          },
          kind: {
            type: "string",
            enum: ["debounce", "command"],
            description:
              'Filter kind (required for set): "debounce" (inbound only) or "command" / 过滤器类型（set 必填；出站仅支持 command）',
          },
          config: {
            type: "object",
            description:
              "Kind-specific filter config (debounce: { windowMs, maxWaitMs }; command: { command, args, timeoutMs }) / 过滤器配置对象",
          },
          on_error: {
            type: "string",
            enum: ["drop", "dispatch", "send"],
            description:
              'Error/timeout fallback policy: "drop" (default fail-closed for both directions), "dispatch" (inbound only), or "send" (outbound only) / 脚本异常或超时兜底策略（默认 drop）',
          },
          onError: {
            type: "string",
            enum: ["drop", "dispatch", "send"],
            description: "Alias of on_error / on_error 别名",
          },
          enabled: {
            type: "boolean",
            description: "Whether the filter is enabled (default true for set) / 是否启用（默认 true）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "set" && action !== "rm") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "list"、"set" 或 "rm" 之一。',
          },
          "fatal",
        );
      }

      if (action === "set" || action === "rm") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，严禁配置或删除入站/出站过滤脚本（world_filter set/rm），防止挂载未授权本地命令钩子。请由获授权的可信主人或在电脑端操作。",
          });
        }
      }

      try {
        if (action === "list") {
          const rawDir = asNonEmptyString(args["direction"]);
          if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
            return yield* emitJsonResult(
              execCtx,
              {
                ok: false,
                action: "list",
                code: "invalid_filter_direction",
                reason: '参数 direction 必须为 "inbound" 或 "outbound"。',
              },
              "fatal",
            );
          }
          const direction = rawDir as WorldHookFilterDirection | undefined;
          const bindingName =
            asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]);
          const scopeKeyFilter =
            asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);

          const listFilter = {
            ...(direction ? { direction } : {}),
            ...(bindingName ? { bindingName } : {}),
            ...(scopeKeyFilter ? { scopeKey: scopeKeyFilter } : {}),
          };

          let filters: WorldHookFilterRule[];
          if (controller.listPersistedFilters) {
            filters = await controller.listPersistedFilters(listFilter);
          } else if (controller.listPersistedInboundFilters) {
            const all = await controller.listPersistedInboundFilters();
            filters = all.filter((rule) => {
              const ruleDir = rule.direction ?? "inbound";
              if (direction && ruleDir !== direction) return false;
              if (bindingName && rule.bindingName !== bindingName) return false;
              if (scopeKeyFilter && rule.scopeKey !== scopeKeyFilter) return false;
              return true;
            });
          } else if (typeof worldState.listHookFilters === "function") {
            filters = worldState.listHookFilters(listFilter);
          } else {
            const all = worldState.listInboundFilters();
            filters = all.filter((rule) => {
              const ruleDir = rule.direction ?? "inbound";
              if (direction && ruleDir !== direction) return false;
              if (bindingName && rule.bindingName !== bindingName) return false;
              if (scopeKeyFilter && rule.scopeKey !== scopeKeyFilter) return false;
              return true;
            });
          }

          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "list",
            ...(direction ? { direction } : {}),
            ...(bindingName ? { bindingName } : {}),
            ...(scopeKeyFilter ? { scopeKey: scopeKeyFilter } : {}),
            count: filters.length,
            filters,
          });
        }

        const name = asNonEmptyString(args["name"]);
        if (!name) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action,
              code: "missing_filter_name",
              reason: `操作 ${action} 缺少必填参数 name。`,
            },
            "fatal",
          );
        }

        if (action === "rm") {
          const remover =
            controller.deletePersistedFilter ?? controller.deletePersistedInboundFilter;
          const removed = remover
            ? await remover.call(controller, name)
            : worldState.deleteInboundFilter(name);
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "rm",
            name,
            removed,
          });
        }

        // action === "set"
        const rawDir = asNonEmptyString(args["direction"]);
        if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "invalid_filter_direction",
              reason: '参数 direction 必须为 "inbound" 或 "outbound"。',
            },
            "fatal",
          );
        }
        const direction: WorldHookFilterDirection = rawDir === "outbound" ? "outbound" : "inbound";

        const rawKind = asNonEmptyString(args["kind"]);
        if (rawKind !== "debounce" && rawKind !== "command") {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "invalid_filter_kind",
              reason: '参数 kind 必须为 "debounce" 或 "command"。',
            },
            "fatal",
          );
        }
        const kind: WorldInboundFilterKind = rawKind;

        if (direction === "outbound" && kind === "debounce") {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "outbound_debounce_unsupported",
              reason:
                '出站过滤（direction: "outbound"）不支持 debounce 防抖模式，出站仅支持 command 外部脚本过滤。',
            },
            "fatal",
          );
        }

        const rawOnError =
          asNonEmptyString(args["on_error"]) ?? asNonEmptyString(args["onError"]);
        let onError: WorldHookFilterOnError | undefined;
        if (rawOnError !== undefined) {
          if (rawOnError !== "drop" && rawOnError !== "dispatch" && rawOnError !== "send") {
            return yield* emitJsonResult(
              execCtx,
              {
                ok: false,
                action: "set",
                code: "invalid_filter_on_error",
                reason: '参数 on_error 必须为 "drop"、"dispatch" 或 "send"。',
              },
              "fatal",
            );
          }
          if (direction === "outbound" && rawOnError === "dispatch") {
            return yield* emitJsonResult(
              execCtx,
              {
                ok: false,
                action: "set",
                code: "invalid_filter_on_error",
                reason: '出站过滤（direction: "outbound"）的 on_error 仅支持 "drop"（默认）或 "send"。',
              },
              "fatal",
            );
          }
          if (direction === "inbound" && rawOnError === "send") {
            return yield* emitJsonResult(
              execCtx,
              {
                ok: false,
                action: "set",
                code: "invalid_filter_on_error",
                reason: '入站过滤（direction: "inbound"）的 on_error 仅支持 "drop"（默认）或 "dispatch"。',
              },
              "fatal",
            );
          }
          onError = rawOnError;
        }

        const scopeKey =
          asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*";
        const bindingName =
          asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]);

        const rawConfig = args["config"];
        if (
          rawConfig !== undefined &&
          (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))
        ) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "invalid_filter_config",
              reason: "参数 config 必须为 JSON 对象。",
            },
            "fatal",
          );
        }
        const config = (rawConfig as Record<string, unknown> | undefined) ?? {};
        const enabled = typeof args["enabled"] === "boolean" ? args["enabled"] : true;

        const upsertPayload = {
          name,
          scopeKey,
          direction,
          ...(bindingName ? { bindingName } : {}),
          kind,
          config,
          ...(onError !== undefined ? { onError } : {}),
          enabled,
        };

        const upserter =
          controller.upsertPersistedFilter ?? controller.upsertPersistedInboundFilter;
        const filter = upserter
          ? await upserter.call(controller, upsertPayload)
          : worldState.upsertInboundFilter(upsertPayload);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "set",
          filter,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 16. world_ask_user (permission: "rw"; untrusted_member limited to own scopeKey)
  const askUserTool: BuiltinTool = {
    name: "world_ask_user",
    definition: {
      name: "world_ask_user",
      permission: "rw",
      description:
        "向指定外部聊天空间发送一张 2–4 选 1 的互动选择/提问卡（Telegram/Discord 自动渲染原生按钮卡片，QQ/飞书/微信/GitHub 优雅降级为编号文本回退，内置幂等防重）。未授权普通群友仅允许在其当前来源聊天空间内发起，严禁跨群提问。\n" +
        "Send a 2–4 option interactive choice card to a World chat scope (native buttons on Telegram/Discord, numbered text fallback on QQ/Feishu/WeChat/GitHub, with idempotent dedupe). Untrusted members may only ask within their own source scopeKey (cross-group asking is blocked).",
      parameters: {
        type: "object",
        required: ["scope_key", "question", "options"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target World scopeKey / 目标聊天空间 scopeKey",
          },
          question: {
            type: "string",
            description: "Question prompt displayed on the card / 展示在提问卡上的问题正文",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  required: ["label"],
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  additionalProperties: false,
                },
              ],
            },
            description:
              "2–4 selectable choices (strings or { id?, label, description? }) / 2 到 4 个选项（字符串或 { id?, label, description? } 对象）",
          },
          timeout_sec: {
            type: "integer",
            minimum: 10,
            maximum: 86400,
            description: "Optional expiry timeout in seconds (default 600) / 可选超时秒数（默认 600）",
          },
          allowed_sender_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional allowlist of sender IDs permitted to answer this card / 可选允许作答的发送者 ID 白名单",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      const question = asNonEmptyString(args["question"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }
      if (!question) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_question",
            reason: "缺少必填参数 question。",
          },
          "fatal",
        );
      }

      const rawOptions = args["options"];
      if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_options",
            reason: "参数 options 必须为包含 2 至 4 个选项的数组。",
          },
          "fatal",
        );
      }

      const normalizedOptions: WorldQuestionOption[] = [];
      const seenOptionIds = new Set<string>();
      for (let i = 0; i < rawOptions.length; i += 1) {
        const item = rawOptions[i];
        let id: string;
        let label: string | undefined;
        let description: string | undefined;
        if (typeof item === "string") {
          label = asNonEmptyString(item);
          id = `opt_${i + 1}`;
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          label = asNonEmptyString(obj["label"]);
          id = asNonEmptyString(obj["id"]) ?? `opt_${i + 1}`;
          description = asNonEmptyString(obj["description"]);
        } else {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_item",
              reason: `第 ${i + 1} 个选项格式无效，必须为非空字符串或包含 label 的对象。`,
            },
            "fatal",
          );
        }
        if (!label) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_label",
              reason: `第 ${i + 1} 个选项缺少非空文本（label）。`,
            },
            "fatal",
          );
        }
        if (seenOptionIds.has(id)) {
          id = `${id}_${i + 1}`;
        }
        seenOptionIds.add(id);
        normalizedOptions.push({
          id,
          label,
          ...(description ? { description } : {}),
        });
      }

      const rawTimeout = args["timeout_sec"] ?? args["timeoutSec"];
      let timeoutSec = 600;
      if (rawTimeout !== undefined) {
        if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 10) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_timeout_sec",
              reason: "参数 timeout_sec 必须为不小于 10 的数字。",
            },
            "fatal",
          );
        }
        timeoutSec = Math.min(86400, Math.floor(rawTimeout));
      }

      const rawAllowedSenders = args["allowed_sender_ids"] ?? args["allowedSenderIds"];
      let allowedSenderIds: string[] | undefined;
      if (rawAllowedSenders !== undefined) {
        if (!Array.isArray(rawAllowedSenders)) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_allowed_sender_ids",
              reason: "参数 allowed_sender_ids 必须为字符串数组。",
            },
            "fatal",
          );
        }
        const cleaned = rawAllowedSenders
          .map((s) => asNonEmptyString(s))
          .filter((s): s is string => Boolean(s));
        if (cleaned.length > 0) {
          allowedSenderIds = cleaned;
        }
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        if (!trigger.scopeKey || trigger.scopeKey !== scopeKey) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_cross_scope_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，仅允许在当前来源聊天空间内发起互动提问卡，严禁跨群或向其他空间发送提问卡。",
          });
        }
      }

      if (!controller.askUser) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "world_ask_user_unavailable",
          scopeKey,
          reason: "当前运行时未挂载互动提问卡能力（askUser）。",
        });
      }

      try {
        const res = await controller.askUser({
          scopeKey,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          question,
          options: normalizedOptions,
          ...(allowedSenderIds ? { allowedSenderIds } : {}),
          timeoutSec,
        });
        const messageId = res.delivery.messageId ?? res.question.messageId;
        const summary = res.delivery.delivered
          ? `已向 ${scopeKey} 发送互动提问卡（${res.delivery.renderMode === "buttons" ? "原生按钮" : "编号文本"}，ID：${res.question.id}），等待用户作答。`
          : `已创建互动提问卡（ID：${res.question.id}），但未能自动送达目标空间${res.delivery.reason ? `：${res.delivery.reason}` : ""}。`;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          questionId: res.question.id,
          status: res.question.status,
          renderMode: res.delivery.renderMode,
          delivered: res.delivery.delivered,
          ...(messageId ? { messageId } : {}),
          expiresAt: res.question.expiresAt,
          summary,
          ...(res.delivery.reason ? { reason: res.delivery.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 17. world_relay_session (permission: "rw"; strictly local_desktop or trusted_controller only)
  const relaySessionTool: BuiltinTool = {
    name: "world_relay_session",
    definition: {
      name: "world_relay_session",
      permission: "rw",
      description:
        "执行会话接力迁移：将来源聊天空间（例如主人私聊）当前绑定的完整 Session 无缝搬迁到目标聊天空间（例如团队工作群），自动解除旧绑定并向两端发送迁移提示；目标空间已有绑定时可传 force: true 覆盖。严格仅限本机电脑端（local_desktop）或获授权的可信主人（trusted_controller）调用，严禁未授权普通群友调用。\n" +
        "Relay/migrate a bound Session seamlessly from one scope (e.g. owner DM) to another scope (e.g. a team group), optionally overriding an existing target binding with `force: true`. Strictly restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["from_scope_key", "to_scope_key"],
        properties: {
          from_scope_key: {
            type: "string",
            description: "Source scopeKey to migrate the session from / 来源聊天空间 scopeKey",
          },
          to_scope_key: {
            type: "string",
            description: "Destination scopeKey to migrate the session to / 目标聊天空间 scopeKey",
          },
          force: {
            type: "boolean",
            description:
              "Optional: replace an existing binding on to_scope_key if present (default false) / 可选：目标空间已有绑定时强制覆盖（默认 false）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，严禁执行会话接力迁移（world_relay_session）。该操作会跨空间切换会话绑定，仅允许本机电脑端或获授权的可信主人执行。",
        });
      }

      const fromScopeKey =
        asNonEmptyString(args["from_scope_key"]) ?? asNonEmptyString(args["fromScopeKey"]);
      const toScopeKey =
        asNonEmptyString(args["to_scope_key"]) ?? asNonEmptyString(args["toScopeKey"]);
      if (!fromScopeKey || !toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 from_scope_key 或 to_scope_key。",
          },
          "fatal",
        );
      }
      if (fromScopeKey === toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "same_scope_key",
            reason: "来源空间（from_scope_key）与目标空间（to_scope_key）相同，无需执行会话接力。",
          },
          "fatal",
        );
      }

      const force = typeof args["force"] === "boolean" ? args["force"] : undefined;
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.relaySession) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: "world_relay_session_unavailable",
          reason: "当前运行时未挂载会话接力能力（relaySession）。",
        });
      }

      try {
        const res = await controller.relaySession({
          fromScopeKey,
          toScopeKey,
          ...(force !== undefined ? { force } : {}),
          actor,
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 18. world_stop_turn (permission: "rw"; local_desktop/trusted_controller anywhere; untrusted_member only own DM)
  const stopTurnTool: BuiltinTool = {
    name: "world_stop_turn",
    definition: {
      name: "world_stop_turn",
      permission: "rw",
      description:
        "立即中止指定聊天空间当前正在执行的 AI 推理/工具轮次并清理多余排队，同时完整保留会话上下文方便紧接着纠偏（等价于 IM 中的 /stop）。本机电脑端与可信主人可中止任意空间；未授权普通成员严禁中止群聊或其他空间的运行中任务（仅允许在本人私聊中中止当前私聊轮次）。\n" +
        "Abort the active AI turn for a scope (clearing queued follow-ups while preserving session context, equivalent to `/stop`). Allowed anywhere for local_desktop and trusted_controller; untrusted_member is blocked from stopping group chats or other scopes (allowed only for their own private DM scope).",
      parameters: {
        type: "object",
        required: ["scope_key"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target scopeKey whose active turn should be aborted / 目标空间 scopeKey",
          },
          session_id: {
            type: "string",
            description: "Optional explicit sessionId to abort / 可选指定要中止的 sessionId",
          },
          reason: {
            type: "string",
            description: "Optional human-readable abort reason / 可选中止原因说明",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        const isSameScope = Boolean(trigger.scopeKey && trigger.scopeKey === scopeKey);
        const isDmScope =
          trigger.chatKind === "private" ||
          (trigger.chatKind === undefined && parseScopeFallback(scopeKey).chatKind === "private");
        if (!isSameScope || !isDmScope) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason: !isSameScope
              ? "权限不足：当前消息来自未授权的普通成员，严禁中止其他聊天空间正在执行的任务。仅本机电脑端或获授权的可信主人可跨空间中止任务。"
              : "权限不足：群聊中未授权的普通群成员无权中止正在执行的任务（仅可信主人、本机电脑端或本人私聊可中止当前轮次）。",
          });
        }
      }

      const sessionId = asNonEmptyString(args["session_id"]) ?? asNonEmptyString(args["sessionId"]);
      const reason = asNonEmptyString(args["reason"]);
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.abortScopeTurn) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: "world_stop_turn_unavailable",
          reason: "当前运行时未挂载中止轮次能力（abortScopeTurn）。",
        });
      }

      try {
        const res = await controller.abortScopeTurn(scopeKey, {
          ...(sessionId ? { sessionId } : {}),
          actor,
          ...(reason ? { reason } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  return {
    requestActionTool,
    sendMessageTool,
    manageBindingTool,
    callActionTool,
    onboardTool,
    claimOwnerTool,
    handoverScopeTool,
    filterTool,
    askUserTool,
    relaySessionTool,
    stopTurnTool,
  };
}
