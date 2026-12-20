/**
 * Control & Governance Write World Agent Tools:
 * - world_request_action
 * - world_manage_binding
 * - world_onboard
 * - world_claim_owner
 * - world_handover_scope
 * - world_filter (dual-direction inbound + outbound hook script management)
 *
 * Strict DAG rule: MUST NOT import `../world-agent-tools.js`, `./tool-defs-write.js`,
 * `./tool-defs-read.js`, or `./tool-defs-messaging.js`.
 */
import type { BuiltinTool, HostToolContext, ToolExecutionContext } from "@prismshadow/penguin-core";
import {
  normalizeWorldControllers,
  type WorldApprovalRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldEmitMode,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldOnMode,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldPlatformSetupGuide,
  type WorldTrustedControllerRecord,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  isWorldPlatform,
  ONBOARD_SECURITY_NOTICE,
  PLATFORM_LABELS,
  resolveScopeTarget,
  resolveTriggerOrigin,
  type WorldAgentHandoverScopeResult,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

export interface ControlWorldAgentTools {
  requestActionTool: BuiltinTool;
  manageBindingTool: BuiltinTool;
  onboardTool: BuiltinTool;
  claimOwnerTool: BuiltinTool;
  handoverScopeTool: BuiltinTool;
  filterTool: BuiltinTool;
}

const WORLD_PLATFORMS: readonly WorldPlatform[] = ["qq", "feishu", "telegram", "discord", "wechat", "github"];
const INVALID_PLATFORM_MSG = "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。";
const INVALID_DIRECTION_MSG = '参数 direction 必须为 "inbound" 或 "outbound"。';

const strProp = (description: string, enumValues?: readonly string[]) =>
  enumValues
    ? { type: "string" as const, enum: [...enumValues], description }
    : { type: "string" as const, description };
const boolProp = (description: string) => ({ type: "boolean" as const, description });
const objProp = (description: string) => ({ type: "object" as const, description });

const resolveRequestedBy = (ctx: HostToolContext): string =>
  ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent";
const asOptBool = (val: unknown): boolean | undefined => (typeof val === "boolean" ? val : undefined);
const parseOnMode = (val: unknown): WorldOnMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "off" || s === "mention" || s === "all" ? s : undefined;
};
const parseBackMode = (val: unknown): WorldBackMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "off" || s === "reply" || s === "send" ? s : undefined;
};
const parseEmitMode = (val: unknown): WorldEmitMode | undefined => {
  const s = asNonEmptyString(val);
  return s === "final" || s === "each" ? s : undefined;
};

function stripUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

const failFatal = (execCtx: ToolExecutionContext, code: string, reason: string, extra?: Record<string, unknown>) =>
  emitJsonResult(execCtx, { ok: false, ...extra, code, reason }, "fatal");

const failCaught = (execCtx: ToolExecutionContext, err: unknown, extra?: Record<string, unknown>) => {
  const info = extractErrorInfo(err);
  return emitJsonResult(execCtx, { ok: false, ...extra, code: info.code, reason: info.reason });
};

const denyUntrusted = (
  execCtx: ToolExecutionContext,
  triggerTier: string,
  reason: string,
  extra?: Record<string, unknown>,
) => emitJsonResult(execCtx, { ok: false, ...extra, code: "untrusted_member_denied", triggerTier, reason });

const failUnresolvedScope = (
  execCtx: ToolExecutionContext,
  resolved: { code: string; reason: string; availableScopes: unknown },
) =>
  emitJsonResult(execCtx, {
    ok: false,
    code: resolved.code,
    reason: resolved.reason,
    availableScopes: resolved.availableScopes,
  });

function matchesFilterCriteria(
  rule: WorldHookFilterRule,
  direction?: WorldHookFilterDirection,
  bindingName?: string,
  scopeKey?: string,
): boolean {
  if (direction && (rule.direction ?? "inbound") !== direction) return false;
  if (bindingName && rule.bindingName !== bindingName) return false;
  if (scopeKey && rule.scopeKey !== scopeKey) return false;
  return true;
}

function validateFilterOnError(
  direction: WorldHookFilterDirection,
  rawOnError: string,
): { ok: true; value: WorldHookFilterOnError } | { ok: false; reason: string } {
  if (rawOnError !== "drop" && rawOnError !== "dispatch" && rawOnError !== "send") {
    return { ok: false, reason: '参数 on_error 必须为 "drop"、"dispatch" 或 "send"。' };
  }
  if (direction === "outbound" && rawOnError === "dispatch") {
    return { ok: false, reason: '出站过滤（direction: "outbound"）的 on_error 仅支持 "drop"（默认）或 "send"。' };
  }
  if (direction === "inbound" && rawOnError === "send") {
    return { ok: false, reason: '入站过滤（direction: "inbound"）的 on_error 仅支持 "drop"（默认）或 "dispatch"。' };
  }
  return { ok: true, value: rawOnError };
}

const serializeSafeBinding = (b: WorldBindingRecord) =>
  stripUndefined({
    name: b.name,
    scopeKey: b.scopeKey,
    sessionId: b.sessionId,
    platform: b.platform,
    botId: b.botId,
    chatKind: b.chatKind,
    chatLabel: b.chatLabel,
    topicLabel: b.topicLabel || undefined,
    enabled: b.enabled,
    on: b.on,
    observe: b.observe,
    back: b.back,
    emit: b.emit,
    split: b.split,
    markdown: b.markdown,
    retainHistory: b.retainHistory,
    inboundFilter: b.inboundFilter || undefined,
    outboundFilter: b.outboundFilter || undefined,
  });

const serializeSafeApproval = (a: WorldApprovalRecord) =>
  stripUndefined({
    approvalId: a.id,
    kind: a.kind,
    kindLabel: a.kindLabel,
    status: a.status,
    viewVersion: a.viewVersion ?? 1,
    title: a.title,
    summary: a.summary,
    sourceScopeKey: a.sourceScopeKey || undefined,
    targetScopeKey: a.targetScopeKey || undefined,
  });

function buildFallbackOnboardChallenge(
  platform: WorldPlatform,
  guide: WorldPlatformSetupGuide | undefined,
  oneTimeUrl: string | undefined,
): WorldAuthChallenge {
  const qrSupported = platform === "wechat" || platform === "qq";
  const qrEndpoint = qrSupported ? `/api/sessions/:sessionId/messaging/${platform}/scan` : undefined;
  const kind: WorldAuthChallenge["kind"] = qrSupported
    ? "qr_scan"
    : platform === "github"
      ? "app_key"
      : "credential_input";
  const cliCommand =
    platform === "github"
      ? "penguin world --server http://127.0.0.1:7369 auth set github --app-id <APP_ID> --installation-id <INSTALL_ID> --private-key-path <PEM_PATH> --repos <owner/repo>"
      : platform === "telegram" || platform === "discord"
        ? `penguin world --server http://127.0.0.1:7369 auth set ${platform} --token <BOT_TOKEN>`
        : `penguin world --server http://127.0.0.1:7369 auth set ${platform} --app-id <APP_ID> --app-secret <APP_SECRET>`;
  return {
    platform,
    platformLabel: PLATFORM_LABELS[platform],
    kind,
    title: `接入 ${PLATFORM_LABELS[platform]} 机器人`,
    summary: guide?.tagline ?? `按标准安全流程接入 ${PLATFORM_LABELS[platform]}。`,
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
}

function resolveHandoverSummary(res: WorldAgentHandoverScopeResult, scopeKey: string): string | undefined {
  if (res.summary) return res.summary;
  if (res.code === "worker_concurrency_limit") {
    return (
      res.reason ??
      `已达到全局并发 Worker 上限（${res.activeWorkerCount ?? "?"} / ${res.maxConcurrentWorkers ?? "?"}），请等待现有 Worker 完成或释放后再派工。`
    );
  }
  if (res.reusedExisting || res.code === "worker_already_running") {
    return `目标空间已有运行中的 Worker（${res.workerRun?.sessionId ?? res.binding?.sessionId ?? scopeKey}），已自动复用避免重复派工。`;
  }
  return undefined;
}

export function createControlWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): ControlWorldAgentTools {
  const { worldState, controller } = deps;

  async function tryCreateOneTimeUrl(platform: WorldPlatform): Promise<string | undefined> {
    if (!controller.createOneTimeAuthSubmit) return undefined;
    try {
      return (await controller.createOneTimeAuthSubmit(platform))?.url || undefined;
    } catch {
      return undefined;
    }
  }

  const emitOnboardStartCard = (
    execCtx: ToolExecutionContext,
    challenge: WorldAuthChallenge,
    securityNotice: string,
  ) =>
    emitJsonResult(
      execCtx,
      stripUndefined({
        ok: true,
        action: "start",
        worldOnboardCard: true,
        platform: challenge.platform,
        platformLabel: challenge.platformLabel,
        challenge,
        oneTimeUrl: challenge.oneTimeUrl || undefined,
        cliCommand: challenge.cliCommand,
        qrSupported: challenge.qrSupported,
        qrEndpoint: challenge.qrEndpoint || undefined,
        securityNotice,
      }),
    );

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
          action: strProp("Sensitive operation type / 敏感操作类型", ["group_reopen", "cross_group_share", "file_send", "github_pr_merge"]),
          scopeKey: strProp("Source scopeKey (optional; auto-resolves from current session if omitted)"),
          chatLabel: strProp("Source chat/group name (optional)"),
          targetScopeKey: strProp("Target peer group scopeKey for cross_group_share (optional)"),
          targetChatLabel: strProp("Target peer group name for cross_group_share (optional)"),
          summary: strProp("Short description of file/attachment to send for file_send (optional)"),
          reason: strProp("Reason for requesting this action (optional)"),
          mergeMethod: strProp("GitHub PR merge method for github_pr_merge (merge/squash/rebase, optional)", ["merge", "squash", "rebase"]),
          commitTitle: strProp("Optional custom merge commit title for github_pr_merge"),
          commitMessage: strProp("Optional custom merge commit message for github_pr_merge"),
          sha: strProp("Optional expected head commit SHA for github_pr_merge safety check"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权让 AI 发起重开会话、跨群共享、外发本地文件或合并 GitHub PR 等高危申请。请由获授权的可信主人或在电脑端操作。",
        );
      }

      const action = asNonEmptyString(args["action"]);
      if (
        action !== "group_reopen" &&
        action !== "cross_group_share" &&
        action !== "file_send" &&
        action !== "github_pr_merge"
      ) {
        return yield* failFatal(
          execCtx,
          "invalid_action",
          '参数 action 必须为 "group_reopen"、"cross_group_share"、"file_send" 或 "github_pr_merge" 之一。',
        );
      }

      const resolved = resolveScopeTarget(
        { scopeKey: asNonEmptyString(args["scopeKey"]), chatLabel: asNonEmptyString(args["chatLabel"]) },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);

      const requestedBy = resolveRequestedBy(ctx);
      const reason = asNonEmptyString(args["reason"]);
      const summary = asNonEmptyString(args["summary"]);
      let targetScopeKey = asNonEmptyString(args["targetScopeKey"]);
      const targetChatLabel = asNonEmptyString(args["targetChatLabel"]);
      if (!targetScopeKey && targetChatLabel) {
        const targetRes = resolveScopeTarget({ chatLabel: targetChatLabel }, worldState, ctx.sessionId);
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
          ({ approval } = controller.requestCrossGroupShare(
            resolved.target.scopeKey,
            stripUndefined({ targetScopeKey, requestedBy }),
          ));
        } else if (action === "group_reopen") {
          ({ approval } = controller.requestGroupReopenApproval(
            resolved.target.scopeKey,
            stripUndefined({ reason, requestedBy }),
          ));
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
          ({ approval } = controller.requestGitHubPrMerge(
            resolved.target.scopeKey,
            stripUndefined({
              mergeMethod,
              commitTitle: asNonEmptyString(args["commitTitle"]),
              commitMessage: asNonEmptyString(args["commitMessage"]),
              sha: asNonEmptyString(args["sha"]),
              reason,
              requestedBy,
            }),
          ));
        } else {
          ({ approval } = controller.requestFileSendApproval(
            resolved.target.scopeKey,
            stripUndefined({ summary, reason, requestedBy }),
          ));
        }

        const version = approval.viewVersion ?? 1;
        return yield* emitJsonResult(
          execCtx,
          stripUndefined({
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
            targetScopeKey: approval.targetScopeKey || undefined,
            instruction: `已提交本机审批请求（审批 ID: ${approval.id}，版本 v${version}），敏感操作绝不会自动跳过审批。请提示用户前往 Penguin「本机审批」面板核对后点击批准或拒绝。`,
          }),
        );
      } catch (err) {
        return yield* failCaught(execCtx, err, { scopeKey: resolved.target.scopeKey });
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
          operation: strProp("Binding management operation / 操作类型", ["upsert", "update", "pause", "resume", "remove"]),
          scopeKey: strProp("Target scopeKey (optional; auto-resolves from current session if omitted)"),
          chatLabel: strProp("Target chat/group name to resolve or set (optional)"),
          bindingName: strProp("Existing binding name (optional)"),
          on: strProp("Inbound wakeup mode / 触发方式", ["off", "mention", "all"]),
          observe: boolProp("Observe-only mode / 是否仅观察"),
          back: strProp("Outbound mode / 发回方式", ["off", "reply", "send"]),
          emit: strProp("Emit cadence / 发送时机", ["final", "each"]),
          split: boolProp("Split reply by line / 是否按行拆分回复"),
          markdown: boolProp("Render Markdown / 是否启用 Markdown"),
          retainHistory: boolProp("Opt-in local history retention / 是否开启本机记录"),
          allowProactiveTool: boolProp("Allow explicit Agent proactive send via world_send_message (independent of auto-reply) / 是否允许 AI 按指令主动发群消息"),
          syncDesktopOutput: boolProp("Auto-broadcast desktop-initiated session replies to this chat (default false to prevent leaks) / 是否将电脑端对话自动同步进群（播报模式，默认关闭）"),
          inboundFilter: strProp("Optional persisted inbound filter rule name attached to this binding / 可选绑定的入站过滤脚本名"),
          outboundFilter: strProp("Optional persisted outbound filter rule name attached to this binding / 可选绑定的出站过滤脚本名"),
          sessionId: strProp("Target sessionId (optional; defaults to current session for upsert)"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员，无权修改机器人的唤醒、回复、历史、播报或解绑规则。请由获授权的可信主人或在电脑端「回复规则」中修改。",
          { operation: asNonEmptyString(args["operation"]) ?? "update" },
        );
      }

      const op = asNonEmptyString(args["operation"]);
      if (op !== "upsert" && op !== "update" && op !== "pause" && op !== "resume" && op !== "remove") {
        return yield* failFatal(execCtx, "invalid_operation", '参数 operation 必须为 "upsert"、"update"、"pause"、"resume" 或 "remove" 之一。');
      }

      const bindingName = asNonEmptyString(args["bindingName"]);
      let scopeKey = asNonEmptyString(args["scopeKey"]);
      const chatLabel = asNonEmptyString(args["chatLabel"]);
      if (!scopeKey && !bindingName) {
        const resolved = resolveScopeTarget(chatLabel ? { chatLabel } : {}, worldState, ctx.sessionId);
        if (!resolved.ok) return yield* failUnresolvedScope(execCtx, resolved);
        scopeKey = resolved.target.scopeKey;
      }

      const inboundFilter =
        args["inboundFilter"] === null
          ? null
          : asNonEmptyString(args["inboundFilter"]) ?? asNonEmptyString(args["inbound_filter"]);
      const outboundFilter =
        args["outboundFilter"] === null
          ? null
          : asNonEmptyString(args["outboundFilter"]) ?? asNonEmptyString(args["outbound_filter"]);

      try {
        const res = controller.manageScopeBinding(
          stripUndefined({
            operation: op,
            scopeKey,
            bindingName,
            on: parseOnMode(args["on"]),
            observe: asOptBool(args["observe"]),
            back: parseBackMode(args["back"]),
            emit: parseEmitMode(args["emit"]),
            split: asOptBool(args["split"]),
            markdown: asOptBool(args["markdown"]),
            retainHistory: asOptBool(args["retainHistory"]),
            allowProactiveTool: asOptBool(args["allowProactiveTool"]),
            syncDesktopOutput: asOptBool(args["syncDesktopOutput"]),
            inboundFilter,
            outboundFilter,
            sessionId: asNonEmptyString(args["sessionId"]) ?? (op === "upsert" ? ctx.sessionId : undefined),
            chatLabel,
            requestedBy: resolveRequestedBy(ctx),
          }),
        );

        return yield* emitJsonResult(
          execCtx,
          stripUndefined({
            ok: res.ok,
            operation: res.operation,
            requiresApproval: res.requiresApproval ? true : undefined,
            approval: res.approval ? serializeSafeApproval(res.approval) : undefined,
            binding: res.binding ? serializeSafeBinding(res.binding) : undefined,
            summary: res.summary || undefined,
            code: res.code || undefined,
            reason: res.reason || undefined,
          }),
        );
      } catch (err) {
        return yield* failCaught(execCtx, err, { operation: op });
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
          action: strProp("Onboarding action: status, start, or onetime / 操作类型", ["status", "start", "onetime"]),
          platform: strProp("Target platform (required for start and onetime) / 目标平台（start 与 onetime 必填）", WORLD_PLATFORMS),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员，无权查看机器人接入配置状态或发起平台接入流程。请由获授权的可信主人或在电脑端操作。",
        );
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "status" && action !== "start" && action !== "onetime") {
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "status"、"start" 或 "onetime"。');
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

          const receiverByBot = new Map(
            controller.status().activeReceivers.map((r) => [`${r.platform}:${r.botId}`, r]),
          );
          const accounts: WorldAuthAccountSummary[] = worldState.listAccounts().map((acc) => {
            const receiver = receiverByBot.get(`${acc.platform}:${acc.botId}`);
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
              controllerCount: normalizeWorldControllers(acc.config.controllers).length,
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
          return yield* failCaught(execCtx, err, { action: "status", securityNotice: ONBOARD_SECURITY_NOTICE });
        }
      }

      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* failFatal(execCtx, "invalid_platform", INVALID_PLATFORM_MSG, { action });
      }

      if (action === "onetime") {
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
            submit: { ...submit, securityNotice },
            url: submit.url,
            code: submit.code,
            platform: submit.platform,
            platformLabel: submit.platformLabel,
            expiresAt: submit.expiresAt,
            securityNotice,
          });
        } catch (err) {
          return yield* failCaught(execCtx, err, {
            action: "onetime",
            platform: rawPlatform,
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        }
      }

      // action === "start"
      try {
        if (controller.startAuthFlow) {
          const rawChallenge = await controller.startAuthFlow(rawPlatform);
          const oneTimeUrl = rawChallenge.oneTimeUrl ?? (await tryCreateOneTimeUrl(rawPlatform));
          const securityNotice = rawChallenge.securityNotice || ONBOARD_SECURITY_NOTICE;
          const challenge: WorldAuthChallenge = {
            ...rawChallenge,
            ...(oneTimeUrl ? { oneTimeUrl } : {}),
            securityNotice,
          };
          return yield* emitOnboardStartCard(execCtx, challenge, securityNotice);
        }

        const challenge = buildFallbackOnboardChallenge(
          rawPlatform,
          controller.getSetupGuides()[rawPlatform],
          await tryCreateOneTimeUrl(rawPlatform),
        );
        return yield* emitOnboardStartCard(execCtx, challenge, ONBOARD_SECURITY_NOTICE);
      } catch (err) {
        return yield* failCaught(execCtx, err, {
          action: "start",
          platform: rawPlatform,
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
          action: strProp("Owner claim operation: list or claim / 操作类型", ["list", "claim"]),
          platform: strProp("Target platform (required for claim) / 目标平台（claim 必填）", WORLD_PLATFORMS),
          botId: strProp("Target botId (required for claim) / 机器人 ID（claim 必填）"),
          senderId: strProp("Target senderId to grant as owner (required for claim) / 待设为可信主人的发送者 ID（claim 必填）"),
          label: strProp("Optional human-friendly display label for the owner / 可选主人备注名称"),
          bindPrivateChat: boolProp("Whether to auto-bind the owner's private chat (default true) / 是否自动绑定私聊（默认 true）"),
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
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "list" 或 "claim"。');
      }

      if (action === "list") {
        try {
          if (controller.listPendingOwnerClaims) {
            const claims = await controller.listPendingOwnerClaims();
            return yield* emitJsonResult(execCtx, { ok: true, action: "list", count: claims.length, pendingOwners: claims });
          }

          const pendingOwners: WorldPendingOwnerClaim[] = [];
          for (const acc of worldState
            .listAccounts()
            .filter((a) => normalizeWorldControllers(a.config.controllers).length === 0)) {
            for (const sp of worldState.listRecentSpeakers({ platform: acc.platform, botId: acc.botId })) {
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
          return yield* emitJsonResult(execCtx, { ok: true, action: "list", count: pendingOwners.length, pendingOwners });
        } catch (err) {
          return yield* failCaught(execCtx, err, { action: "list" });
        }
      }

      // action === "claim"
      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* failFatal(execCtx, "invalid_platform", INVALID_PLATFORM_MSG, { action: "claim" });
      }
      const botId = asNonEmptyString(args["botId"]);
      const senderId = asNonEmptyString(args["senderId"]);
      if (!botId || !senderId) {
        return yield* failFatal(execCtx, "missing_required_fields", "claim 操作缺少必填参数 botId 或 senderId。", { action: "claim" });
      }
      const label = asNonEmptyString(args["label"]);
      const bindPrivateChat = asOptBool(args["bindPrivateChat"]) ?? true;

      try {
        if (controller.claimFirstOwner) {
          const result = await controller.claimFirstOwner(
            stripUndefined({ platform: rawPlatform, botId, senderId, label, bindPrivateChat }),
          );
          return yield* emitJsonResult(execCtx, { ok: result.ok ?? true, action: "claim", platform: rawPlatform, botId, senderId, ...result });
        }

        const account = worldState.listAccounts().find((a) => a.platform === rawPlatform && a.botId === botId);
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
          config: { ...account.config, controllers: [...existing.filter((c) => c.senderId !== senderId), granted] },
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
        return yield* failCaught(execCtx, err, { action: "claim" });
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
          action: strProp("handover (bind exact scope to Worker) or release (remove Pass-Through and fall back to Router)", ["handover", "release"]),
          scopeKey: strProp("Exact target scopeKey (e.g. github/12345/repo/octocat/penguin/pr/43) / 目标精确空间 scopeKey"),
          sessionId: strProp("Target Worker sessionId for handover (optional; when prompt/repoPath/branch is given without sessionId, spawns a new Worker session; otherwise defaults to current session)"),
          title: strProp("Optional Worker session/binding title for handover / 可选接管标题或备注"),
          prompt: strProp("Optional initial task prompt to dispatch to the Worker session / 可选派发给 Worker 的任务提示词"),
          repoPath: strProp("Optional local git repository path for isolated worktree creation / 可选本地 Git 仓库路径（用于派生隔离 worktree）"),
          branch: strProp("Optional git branch name for the Worker worktree / 可选 Worker 工作分支名"),
          notifyScopeKey: strProp("Optional scopeKey (e.g. owner private chat) to notify on Worker completion or failure / 可选完成后回报通知空间"),
          cleanupWorktree: boolProp("Optional flag on release to clean up the Worker's git worktree / release 时是否清理 Worker 的隔离 worktree"),
          forceNew: boolProp("Optional flag on handover to force spawning a brand-new Worker even if this scopeKey already has a running Worker (default false — reuses existing Worker with code 'worker_already_running') / 可选：强制新开 Worker（默认 false，已有运行中 Worker 时自动复用）"),
          on: strProp("Optional inbound wakeup mode for the Pass-Through binding / 可选触发方式", ["off", "mention", "all"]),
          back: strProp("Optional outbound reply mode for the Pass-Through binding / 可选发回方式", ["off", "reply", "send"]),
          retainHistory: boolProp("Optional opt-in local history retention flag / 可选是否开启本机历史留存"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* denyUntrusted(
          execCtx,
          trigger.tier,
          "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权执行空间直通接管（handover）或摘绑释放（release）。请由获授权的可信主人或在电脑端操作。",
        );
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "handover" && action !== "release") {
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "handover" 或 "release"。');
      }

      const scopeKey = asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) return yield* failFatal(execCtx, "missing_scope_key", "缺少必填参数 scopeKey。", { action });

      const title = asNonEmptyString(args["title"]);
      const prompt = asNonEmptyString(args["prompt"]);
      const repoPath = asNonEmptyString(args["repoPath"]);
      const branch = asNonEmptyString(args["branch"]);
      const effectiveSessionId =
        asNonEmptyString(args["sessionId"]) ??
        (action === "handover" && !Boolean(prompt || repoPath || branch) ? ctx.sessionId : undefined);
      const on = parseOnMode(args["on"]);
      const back = parseBackMode(args["back"]);
      const retainHistory = asOptBool(args["retainHistory"]);
      const requestedBy = resolveRequestedBy(ctx);

      try {
        if (controller.handoverScope) {
          const res = await controller.handoverScope(
            stripUndefined({
              action,
              release: action === "release",
              scopeKey,
              sessionId: effectiveSessionId,
              parentSessionId: ctx.sessionId,
              title,
              prompt,
              repoPath,
              branch,
              notifyScopeKey: asNonEmptyString(args["notifyScopeKey"]),
              cleanupWorktree: asOptBool(args["cleanupWorktree"]),
              forceNew: asOptBool(args["forceNew"]),
              on,
              back,
              retainHistory,
              requestedBy,
            }),
          );
          const summary = resolveHandoverSummary(res, scopeKey);
          return yield* emitJsonResult(
            execCtx,
            stripUndefined({
              ...res,
              ok: res.ok,
              action: res.action ?? action,
              scopeKey: res.scopeKey ?? scopeKey,
              reusedExisting: res.reusedExisting,
              code: res.code || undefined,
              activeWorkerCount: res.activeWorkerCount,
              maxConcurrentWorkers: res.maxConcurrentWorkers,
              activeWorkers: res.activeWorkers,
              summary: summary || undefined,
              reason: res.reason || undefined,
            }),
          );
        }

        if (action === "release") {
          const res = controller.manageScopeBinding({ operation: "remove", scopeKey, requestedBy });
          return yield* emitJsonResult(
            execCtx,
            stripUndefined({
              ok: res.ok,
              action: "release",
              scopeKey,
              removedBindingName: res.binding?.name,
              summary: res.summary || undefined,
              code: res.code || undefined,
              reason: res.reason || undefined,
            }),
          );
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

        const res = controller.manageScopeBinding(
          stripUndefined({
            operation: "upsert" as const,
            scopeKey,
            sessionId: effectiveSessionId,
            chatLabel: title,
            on: on ?? ("all" as const),
            back: back ?? ("reply" as const),
            retainHistory,
            requestedBy,
          }),
        );
        return yield* emitJsonResult(
          execCtx,
          stripUndefined({
            ok: res.ok,
            action: "handover",
            scopeKey,
            isPassThrough: res.ok,
            binding: res.binding || undefined,
            summary: res.summary || undefined,
            code: res.code || undefined,
            reason: res.reason || undefined,
          }),
        );
      } catch (err) {
        const info = extractErrorInfo(err);
        const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
        return yield* emitJsonResult(
          execCtx,
          stripUndefined({
            ok: false,
            action,
            scopeKey,
            code: info.code,
            reason: info.reason,
            summary:
              typeof rec?.summary === "string"
                ? rec.summary
                : info.code === "worker_concurrency_limit"
                  ? info.reason
                  : undefined,
            activeWorkerCount: typeof rec?.activeWorkerCount === "number" ? rec.activeWorkerCount : undefined,
            maxConcurrentWorkers:
              typeof rec?.maxConcurrentWorkers === "number" ? rec.maxConcurrentWorkers : undefined,
            activeWorkers: Array.isArray(rec?.activeWorkers) ? rec.activeWorkers : undefined,
          }),
        );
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
          action: strProp("Filter operation: list, set, or rm / 操作类型", ["list", "set", "rm"]),
          name: strProp("Unique filter name (required for set and rm) / 过滤器唯一名称（set 与 rm 必填）"),
          direction: strProp('Hook direction: "inbound" (default) or "outbound" (also optional filter for list) / 过滤方向：入站（默认）或出站', ["inbound", "outbound"]),
          binding_name: strProp("Optional Binding name to attach this filter directly to (or filter by in list) / 可选直挂的 Binding 名称（list 时也可用于筛选）"),
          bindingName: strProp("Alias of binding_name / binding_name 别名"),
          scopeKey: strProp('Target scopeKey or "*" wildcard (default "*" for set; optional filter for list) / 生效空间（支持 "*" 或平台前缀，set 默认 "*"）'),
          scope_key: strProp("Alias of scopeKey / scopeKey 别名"),
          kind: strProp('Filter kind (required for set): "debounce" (inbound only) or "command" / 过滤器类型（set 必填；出站仅支持 command）', ["debounce", "command"]),
          config: objProp("Kind-specific filter config (debounce: { windowMs, maxWaitMs }; command: { command, args, timeoutMs }) / 过滤器配置对象"),
          on_error: strProp('Error/timeout fallback policy: "drop" (default fail-closed for both directions), "dispatch" (inbound only), or "send" (outbound only) / 脚本异常或超时兜底策略（默认 drop）', ["drop", "dispatch", "send"]),
          onError: strProp("Alias of on_error / on_error 别名", ["drop", "dispatch", "send"]),
          enabled: boolProp("Whether the filter is enabled (default true for set) / 是否启用（默认 true）"),
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "set" && action !== "rm") {
        return yield* failFatal(execCtx, "invalid_action", '参数 action 必须为 "list"、"set" 或 "rm" 之一。');
      }

      if (action === "set" || action === "rm") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* denyUntrusted(
            execCtx,
            trigger.tier,
            "权限不足：当前消息来自未授权的普通群成员，严禁配置或删除入站/出站过滤脚本（world_filter set/rm），防止挂载未授权本地命令钩子。请由获授权的可信主人或在电脑端操作。",
            { action },
          );
        }
      }

      try {
        if (action === "list") {
          const rawDir = asNonEmptyString(args["direction"]);
          if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
            return yield* failFatal(execCtx, "invalid_filter_direction", INVALID_DIRECTION_MSG, { action: "list" });
          }
          const direction = rawDir as WorldHookFilterDirection | undefined;
          const bindingName = asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]);
          const scopeKeyFilter = asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]);
          const listFilter = stripUndefined({ direction, bindingName, scopeKey: scopeKeyFilter });

          let filters: WorldHookFilterRule[];
          if (controller.listPersistedFilters) {
            filters = await controller.listPersistedFilters(listFilter);
          } else if (controller.listPersistedInboundFilters) {
            filters = (await controller.listPersistedInboundFilters()).filter((r) =>
              matchesFilterCriteria(r, direction, bindingName, scopeKeyFilter),
            );
          } else if (typeof worldState.listHookFilters === "function") {
            filters = worldState.listHookFilters(listFilter);
          } else {
            filters = worldState
              .listInboundFilters()
              .filter((r) => matchesFilterCriteria(r, direction, bindingName, scopeKeyFilter));
          }

          return yield* emitJsonResult(execCtx, { ok: true, action: "list", ...listFilter, count: filters.length, filters });
        }

        const name = asNonEmptyString(args["name"]);
        if (!name) return yield* failFatal(execCtx, "missing_filter_name", `操作 ${action} 缺少必填参数 name。`, { action });

        if (action === "rm") {
          const remover = controller.deletePersistedFilter ?? controller.deletePersistedInboundFilter;
          const removed = remover ? await remover.call(controller, name) : worldState.deleteInboundFilter(name);
          return yield* emitJsonResult(execCtx, { ok: true, action: "rm", name, removed });
        }

        // action === "set"
        const rawDir = asNonEmptyString(args["direction"]);
        if (rawDir !== undefined && rawDir !== "inbound" && rawDir !== "outbound") {
          return yield* failFatal(execCtx, "invalid_filter_direction", INVALID_DIRECTION_MSG, { action: "set" });
        }
        const direction: WorldHookFilterDirection = rawDir === "outbound" ? "outbound" : "inbound";

        const rawKind = asNonEmptyString(args["kind"]);
        if (rawKind !== "debounce" && rawKind !== "command") {
          return yield* failFatal(execCtx, "invalid_filter_kind", '参数 kind 必须为 "debounce" 或 "command"。', { action: "set" });
        }
        const kind: WorldInboundFilterKind = rawKind;

        if (direction === "outbound" && kind === "debounce") {
          return yield* failFatal(
            execCtx,
            "outbound_debounce_unsupported",
            '出站过滤（direction: "outbound"）不支持 debounce 防抖模式，出站仅支持 command 外部脚本过滤。',
            { action: "set" },
          );
        }

        const rawOnError = asNonEmptyString(args["on_error"]) ?? asNonEmptyString(args["onError"]);
        let onError: WorldHookFilterOnError | undefined;
        if (rawOnError !== undefined) {
          const check = validateFilterOnError(direction, rawOnError);
          if (!check.ok) return yield* failFatal(execCtx, "invalid_filter_on_error", check.reason, { action: "set" });
          onError = check.value;
        }

        const rawConfig = args["config"];
        if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
          return yield* failFatal(execCtx, "invalid_filter_config", "参数 config 必须为 JSON 对象。", { action: "set" });
        }

        const upsertPayload = stripUndefined({
          name,
          scopeKey: asNonEmptyString(args["scopeKey"]) ?? asNonEmptyString(args["scope_key"]) ?? "*",
          direction,
          bindingName: asNonEmptyString(args["binding_name"]) ?? asNonEmptyString(args["bindingName"]),
          kind,
          config: (rawConfig as Record<string, unknown> | undefined) ?? {},
          onError,
          enabled: asOptBool(args["enabled"]) ?? true,
        });
        const upserter = controller.upsertPersistedFilter ?? controller.upsertPersistedInboundFilter;
        const filter = upserter
          ? await upserter.call(controller, upsertPayload)
          : worldState.upsertInboundFilter(upsertPayload);
        return yield* emitJsonResult(execCtx, { ok: true, action: "set", filter });
      } catch (err) {
        return yield* failCaught(execCtx, err, { action });
      }
    },
  };

  return { requestActionTool, manageBindingTool, onboardTool, claimOwnerTool, handoverScopeTool, filterTool };
}
