/**
 * World Local Visual Approvals & GitHub PR Merge Approval HTTP routes:
 * - `GET /approvals`
 * - `POST /approvals`
 * - `POST /approvals/github-pr-merge`
 * - `POST /approvals/:id/card`
 * - `POST /approvals/:id/resolve`
 *
 * ZERO imports from `../world-routes.js`.
 */
import type { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import {
  parseGitHubScopePath,
  type WorldApprovalStatus,
} from "../world-vocabulary.js";
import {
  badRequest,
  isWorldApprovalKind,
  optionalString,
  readJson,
  readOptionalJson,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  type WorldRouteDeps,
} from "./shared.js";

export function registerApprovalRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  // ---- Local Visual Approvals ----

  app.get("/approvals", (c) => {
    const rawStatus = c.req.query("status");
    let status: WorldApprovalStatus | undefined;
    if (rawStatus !== undefined) {
      if (rawStatus !== "pending" && rawStatus !== "approved" && rawStatus !== "rejected") {
        throw badRequest("status 必须为 pending、approved 或 rejected。");
      }
      status = rawStatus;
    }
    const approvals = deps.worldState.listApprovals(status);
    return c.json({
      approvals,
      pendingCount: approvals.filter((a) => a.status === "pending").length,
    });
  });

  app.post("/approvals", async (c) => {
    const body = await readJson(c);
    const kindRaw = (body as { kind?: unknown }).kind;
    if (!isWorldApprovalKind(kindRaw)) {
      throw badRequest("kind 必须为 cross_group_share、group_reopen、file_send 或 github_pr_merge。");
    }
    const title = requireString(body, "title", { minLen: 1, maxLen: 200 }).trim();
    const summary = requireString(body, "summary", { minLen: 1, maxLen: 500 }).trim();
    const impact = requireString(body, "impact", { minLen: 1, maxLen: 500 }).trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 200 })?.trim();
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const requestedBy = optionalString(body, "requestedBy", { maxLen: 120 })?.trim();
    const rawPayload = (body as { payload?: unknown }).payload;
    const payload =
      rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};

    const approval = deps.worldState.createApproval({
      kind: kindRaw,
      title,
      summary,
      impact,
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(targetScopeKey ? { targetScopeKey } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(requestedBy ? { requestedBy } : {}),
      payload,
    });
    return c.json({ approval }, 201);
  });

  app.post("/approvals/github-pr-merge", async (c) => {
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawMethod = optionalString(body, "mergeMethod", { maxLen: 20 })?.trim();
    if (
      rawMethod !== undefined &&
      rawMethod !== "merge" &&
      rawMethod !== "squash" &&
      rawMethod !== "rebase"
    ) {
      throw badRequest('mergeMethod 必须为 "merge"、"squash" 或 "rebase"。');
    }
    const mergeMethod: "merge" | "squash" | "rebase" | undefined = rawMethod;
    const commitTitle = optionalString(body, "commitTitle", { maxLen: 256 })?.trim();
    const commitMessage = optionalString(body, "commitMessage", { maxLen: 4_000 })?.trim();
    const sha = optionalString(body, "sha", { maxLen: 80 })?.trim();
    const reason = optionalString(body, "reason", { maxLen: 500 })?.trim();
    const requestedBy =
      optionalString(body, "requestedBy", { maxLen: 120 })?.trim() ??
      c.var.user?.userId ??
      "local_user";

    if (deps.controller) {
      try {
        const result = deps.controller.requestGitHubPrMerge(scopeKey, {
          ...(mergeMethod ? { mergeMethod } : {}),
          ...(commitTitle ? { commitTitle } : {}),
          ...(commitMessage ? { commitMessage } : {}),
          ...(sha ? { sha } : {}),
          ...(reason ? { reason } : {}),
          requestedBy,
        });
        return c.json(result, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const ghParsed = parseGitHubScopePath(scopeKey);
    if (!ghParsed || ghParsed.resourceKind === "discussion") {
      throw new HttpError(
        400,
        "invalid_github_pr_scope",
        "合并 GitHub PR 审批需要有效的 GitHub PR 空间路径（例如 github/<botId>/repo/<owner>/<repo>/pr/<num>）。",
      );
    }
    const effectiveMethod = mergeMethod ?? "merge";
    const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;
    const approval = deps.worldState.createApproval({
      kind: "github_pr_merge",
      title: `合并 GitHub PR：${prLabel}`,
      summary: reason
        ? `请求使用 ${effectiveMethod} 方式合并 PR ${prLabel}：${reason}`
        : `请求使用 ${effectiveMethod} 方式合并 PR ${prLabel}。`,
      impact: `批准后将调用 GitHub API（${effectiveMethod}）将 ${prLabel} 合并至目标分支；若 GitHub App 未开通 Contents: Read & Write 权限，将返回明确权限提示。`,
      sourceScopeKey: scopeKey,
      targetScopeKey: scopeKey,
      requestedBy,
      payload: {
        platform: "github",
        botId: ghParsed.botId,
        owner: ghParsed.owner,
        repo: ghParsed.repo,
        prNumber: ghParsed.number,
        mergeMethod: effectiveMethod,
        ...(commitTitle ? { commitTitle } : {}),
        ...(commitMessage ? { commitMessage } : {}),
        ...(sha ? { sha } : {}),
        ...(reason ? { reason } : {}),
      },
    });
    return c.json({ approval }, 201);
  });

  app.post("/approvals/:id/card", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const id = safeDecodeParam(c.req.param("id")).trim();
    const approval = deps.worldState.findApproval(id);
    if (!approval) {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    const body = await readOptionalJson(c);
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const result = await deps.controller.dispatchNativeApprovalCard(approval, {
      ...(targetScopeKey ? { targetScopeKey } : {}),
    });
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/approvals/:id/resolve", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    const body = await readJson(c);
    const rawDecision = (body as { decision?: unknown }).decision;
    const decision =
      rawDecision === "approve" || rawDecision === "approved"
        ? "approved"
        : rawDecision === "reject" || rawDecision === "rejected"
          ? "rejected"
          : null;
    if (!decision) {
      throw badRequest("decision 必须为 approve 或 reject。");
    }
    const note = optionalString(body, "note", { maxLen: 500 })?.trim();
    const interactionId = optionalString(body, "interactionId", { maxLen: 200 })?.trim();
    const vvRaw = (body as { viewVersion?: unknown }).viewVersion;
    if (vvRaw !== undefined && (typeof vvRaw !== "number" || !Number.isFinite(vvRaw))) {
      throw badRequest("viewVersion 必须为正整数。");
    }
    const viewVersion = vvRaw !== undefined ? Math.floor(vvRaw) : undefined;
    const resolvedBy = c.var.user?.userId ?? "local_user";

    if (deps.controller) {
      const outcome = await deps.controller.resolveApprovalWithGuard(id, {
        decision,
        resolvedBy,
        ...(note ? { note } : {}),
        ...(viewVersion !== undefined ? { viewVersion } : {}),
        ...(interactionId ? { interactionId } : {}),
      });
      if (outcome.status === "not_found") {
        throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
      }
      if (outcome.status === "duplicate") {
        return c.json({
          approval: outcome.approval,
          ...(outcome.effect ? { effect: outcome.effect } : {}),
          duplicate: true,
          guardStatus: "duplicate",
        });
      }
      if (outcome.status === "stale_view") {
        return c.json(
          {
            error: {
              code: "stale_view",
              message: outcome.reason,
              details: {
                currentViewVersion: String(outcome.currentViewVersion),
                status: outcome.approval.status,
              },
            },
            approval: outcome.approval,
          },
          409,
        );
      }
      if (outcome.status === "already_resolved") {
        return c.json(
          {
            error: {
              code: "already_resolved",
              message: outcome.reason,
              details: {
                currentViewVersion: String(outcome.approval.viewVersion ?? 1),
                status: outcome.approval.status,
              },
            },
            approval: outcome.approval,
          },
          409,
        );
      }
      return c.json({
        approval: outcome.approval,
        effect: outcome.effect,
        duplicate: false,
        guardStatus: "accepted",
      });
    }

    // Fallback when routes run without a mounted WorldLiveController (still full guard!)
    const guarded = deps.worldState.resolveApprovalGuarded(id, {
      decision,
      resolvedBy,
      ...(note ? { note } : {}),
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      ...(interactionId ? { interactionId } : {}),
    });
    if (guarded.status === "not_found") {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    if (guarded.status === "duplicate") {
      return c.json({
        approval: guarded.approval,
        ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}),
        duplicate: true,
        guardStatus: "duplicate",
      });
    }
    if (guarded.status === "stale_view") {
      return c.json(
        {
          error: {
            code: "stale_view",
            message: guarded.reason,
            details: {
              currentViewVersion: String(guarded.currentViewVersion),
              status: guarded.approval.status,
            },
          },
          approval: guarded.approval,
        },
        409,
      );
    }
    if (guarded.status === "already_resolved") {
      return c.json(
        {
          error: {
            code: "already_resolved",
            message: guarded.reason,
            details: {
              currentViewVersion: String(guarded.approval.viewVersion ?? 1),
              status: guarded.approval.status,
            },
          },
          approval: guarded.approval,
        },
        409,
      );
    }
    return c.json({
      approval: guarded.approval,
      duplicate: false,
      guardStatus: "accepted",
    });
  });
}
