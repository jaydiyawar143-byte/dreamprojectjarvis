// ---------------------------------------------------------------------------
// n8n Phase B.2 — the grant API. No page uses it yet.
//
//   GET    /api/v1/n8n/permissions                            the connection and each member's permissions
//   PUT    /api/v1/n8n/permissions/members/:userId/:permission   grant
//   DELETE /api/v1/n8n/permissions/members/:userId/:permission   revoke
//
// The router implements nothing: identity is the verified access token, and who
// may manage, for which Organization and connection, is the service's. A field
// naming a user's scope, an Organization or an instance is refused.
// ---------------------------------------------------------------------------

import { Router } from "express";
import type { Response } from "express";
import { LIBRARY_SCOPE_REFUSED_MESSAGE, namesLibraryServerScope } from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error-handler.js";
import { IpRateLimiter } from "../services/ip-rate-limiter.js";
import type { Container } from "../services/container.js";
import type { N8nPermissionResult, N8nPermissionService } from "../services/n8n-permission-service.js";

const ATTEMPTS = { limit: 60, windowMs: 60_000 } as const;

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message }, timestamp: new Date().toISOString() });
}

function send<T>(res: Response, result: N8nPermissionResult<T>): void {
  if (!result.ok) return fail(res, result.status, result.code, result.message);
  res.status(200).json({ success: true, data: result.value, timestamp: new Date().toISOString() });
}

export function createN8nPermissionRouter(container: Pick<Container, "tokenService">, permissions: N8nPermissionService): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);
  const attempts = new IpRateLimiter(() => Date.now());

  const admit = (req: AuthenticatedRequest, res: Response): string | null => {
    const userId = req.auth?.userId;
    if (typeof userId !== "string" || userId.length === 0) {
      fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
      return null;
    }
    if (!attempts.check(`n8n_permissions:${userId}`, ATTEMPTS).allowed) {
      fail(res, 429, "RATE_LIMITED", "Too many permission requests; retry later");
      return null;
    }
    if ([req.query, req.body].some(namesLibraryServerScope)) {
      fail(res, 400, "REQUEST_SCOPE_REFUSED", LIBRARY_SCOPE_REFUSED_MESSAGE);
      return null;
    }
    return userId;
  };

  router.get(
    "/",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const userId = admit(req, res);
      if (userId) send(res, await permissions.view(userId));
    })
  );

  router.put(
    "/members/:userId/:permission",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const userId = admit(req, res);
      if (userId) send(res, await permissions.grant(userId, String(req.params.userId), String(req.params.permission)));
    })
  );

  router.delete(
    "/members/:userId/:permission",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const userId = admit(req, res);
      if (userId) send(res, await permissions.revoke(userId, String(req.params.userId), String(req.params.permission)));
    })
  );

  return router;
}
