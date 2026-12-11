// ---------------------------------------------------------------------------
// n8n Phase B.3 — the workflow access API. No page uses it yet.
//
//   GET    /api/v1/n8n/access/available              workflows the caller may see
//   GET    /api/v1/n8n/access/mine                   own requests and workflows
//   POST   /api/v1/n8n/access/workflows/:entryId     the owner adds their own
//   POST   /api/v1/n8n/access/requests {entryId}     a member asks
//   GET    /api/v1/n8n/access/requests               pending requests (owner, admin)
//   POST   /api/v1/n8n/access/requests/:id/approve
//   POST   /api/v1/n8n/access/requests/:id/reject
//   GET    /api/v1/n8n/access/assignments            members' workflows (owner, admin)
//   DELETE /api/v1/n8n/access/assignments/:id        revoke one
//
// The router implements nothing: identity is the verified access token, and the
// Organization, connection and every rule are the service's. A body naming a
// scope, or anything but what is listed, is refused.
// ---------------------------------------------------------------------------

import { Router } from "express";
import type { Response } from "express";
import { LIBRARY_SCOPE_REFUSED_MESSAGE, namesLibraryServerScope, type LibraryResult, type N8nWorkflowAccessPort } from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error-handler.js";
import { IpRateLimiter } from "../services/ip-rate-limiter.js";
import type { Container } from "../services/container.js";

const ATTEMPTS = { limit: 60, windowMs: 60_000 } as const;

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message }, timestamp: new Date().toISOString() });
}

function send<T>(res: Response, result: LibraryResult<T>): void {
  if (!result.ok) return fail(res, result.status, result.code, result.message);
  res.status(200).json({ success: true, data: result.value, timestamp: new Date().toISOString() });
}

export function createN8nAccessRouter(container: Pick<Container, "tokenService">, access: N8nWorkflowAccessPort): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);
  const attempts = new IpRateLimiter(() => Date.now());

  /** The session's user, once the request names nothing it may not. */
  const admit = (req: AuthenticatedRequest, res: Response, bodyKeys: readonly string[] = []): string | null => {
    const userId = req.auth?.userId;
    if (typeof userId !== "string" || userId.length === 0) {
      fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
      return null;
    }
    if (!attempts.check(`n8n_access:${userId}`, ATTEMPTS).allowed) {
      fail(res, 429, "RATE_LIMITED", "Too many workflow access requests; retry later");
      return null;
    }
    if ([req.query, req.body].some(namesLibraryServerScope)) {
      fail(res, 400, "REQUEST_SCOPE_REFUSED", LIBRARY_SCOPE_REFUSED_MESSAGE);
      return null;
    }
    const body: unknown = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body as object).some((key) => !bodyKeys.includes(key))) {
      fail(res, 400, "INVALID_REQUEST", "This request carries a field that is not accepted.");
      return null;
    }
    return userId;
  };

  const handle = (run: (userId: string, req: AuthenticatedRequest) => Promise<LibraryResult<unknown>>, bodyKeys?: readonly string[]) =>
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const userId = admit(req, res, bodyKeys);
      if (userId) send(res, await run(userId, req));
    });

  router.get("/available", requireAuth, handle((userId, req) =>
    access.available(userId, typeof req.query.search === "string" ? { search: req.query.search } : {})
  ));
  router.get("/mine", requireAuth, handle((userId) => access.mine(userId)));
  router.post("/workflows/:entryId", requireAuth, handle((userId, req) => access.addOwn(userId, String(req.params.entryId))));
  router.post("/requests", requireAuth, handle((userId, req) => {
    const entryId = (req.body as { entryId?: unknown }).entryId;
    return access.request(userId, typeof entryId === "string" ? entryId : "");
  }, ["entryId"]));
  router.get("/requests", requireAuth, handle((userId) => access.pending(userId)));
  router.post("/requests/:requestId/approve", requireAuth, handle((userId, req) => access.approve(userId, String(req.params.requestId))));
  router.post("/requests/:requestId/reject", requireAuth, handle((userId, req) => access.reject(userId, String(req.params.requestId))));
  router.get("/assignments", requireAuth, handle((userId) => access.assignments(userId)));
  router.delete("/assignments/:assignmentId", requireAuth, handle((userId, req) => access.revoke(userId, String(req.params.assignmentId))));

  return router;
}
