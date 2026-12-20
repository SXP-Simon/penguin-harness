/**
 * World Management HTTP API (`/api/world/...`) & Real-Time Webhooks (`/api/world/webhooks/...`).
 *
 * Thin route assembler mounting the 4 modular route domains under `./world-routes/`:
 * - `overview-routes.ts`: `/overview`, `/accounts/*`
 * - `binding-filter-routes.ts`: `/bindings/*`, `/filters/*`, `/messages`, `/scopes/*`, `/cursors`
 * - `runtime-routes.ts`: `/runtime/*`, `/auth/*`, `/webhooks/*`, `/guide`
 * - `approval-routes.ts`: `/approvals/*`
 */
import { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { registerApprovalRoutes } from "./world-routes/approval-routes.js";
import { registerBindingFilterRoutes } from "./world-routes/binding-filter-routes.js";
import { registerOverviewRoutes } from "./world-routes/overview-routes.js";
import { registerRuntimeRoutes } from "./world-routes/runtime-routes.js";
import {
  createRouteFallbackState,
  handleGitHubWebhookRequest,
  type WorldRouteDeps,
} from "./world-routes/shared.js";

export type { WorldRouteDeps };

/** Mounted at `/api/world`. */
export function worldRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    try {
      const origin = new URL(c.req.url).origin;
      if (origin && origin !== "null") {
        deps.controller?.observeServerOrigin(origin);
      }
    } catch {
      // ignore malformed request URL
    }
    await next();
  });

  const fallbackState = createRouteFallbackState();

  registerOverviewRoutes(app, deps, fallbackState);
  registerRuntimeRoutes(app, deps, fallbackState);
  registerBindingFilterRoutes(app, deps);
  registerApprovalRoutes(app, deps);

  return app;
}

/**
 * Unauthenticated (HMAC-SHA256 verified) World Webhook routes.
 * Mounted at `/api/world/webhooks` with `auth: "none"` (order 282).
 */
export function worldWebhookRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.post("/github/:accountName", (c) => handleGitHubWebhookRequest(c, deps));
  return app;
}
