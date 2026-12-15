// ---------------------------------------------------------------------------
// Proposals — the Proposals page's API.
//
//   GET    /api/v1/proposals/settings     proposal.settings.get
//   PUT    /api/v1/proposals/settings     proposal.settings.update
//   GET    /api/v1/proposals              proposal.list
//   POST   /api/v1/proposals              proposal.create
//   GET    /api/v1/proposals/:id          proposal.get
//
// THIS ROUTER IMPLEMENTS NOTHING. Every handler turns a request into one tool
// call and runs it through `ToolExecutor` — the same tools a sentence in a
// conversation reaches. So the page and JARVIS pass one permission check and
// one audit row, and arrive at one `ProposalService`. A rule that should hold
// for both belongs in that service.
//
// What IS decided here is only what belongs to HTTP: who the caller is (the
// verified token, never the body or the path), which status a refusal maps
// to, and the shape of the envelope.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { Response } from "express";
import { PROPOSAL_TOOL_IDS, type IToolExecutor, type ITokenService, type Role, type ToolExecutionResult } from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error-handler.js";

export interface ProposalsRouterDeps {
  tokenService: ITokenService;
  executor: Pick<IToolExecutor, "execute">;
}

const T = PROPOSAL_TOOL_IDS;

const STATUS_FOR_CODE: Readonly<Record<string, number>> = Object.freeze({
  NOT_FOUND: 404,
  INVALID: 400,
  OUT_OF_SCOPE: 403,
  UNAVAILABLE: 503,
});

/** The fields a page may send when it creates a proposal. Nothing else reaches the tool. */
const CREATE_KEYS = [
  "client",
  "contactName",
  "city",
  "phone",
  "website",
  "status",
  "industry",
  "brand",
  "title",
  "package",
  "services",
  "months",
  "discountPct",
  "markupPct",
  "gst",
  "whiteLabel",
  "partnerName",
  "salesperson",
  "needs",
  "overview",
  "offer",
] as const;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function ok(res: Response, data: unknown, status = 200): void {
  res.status(status).json({ success: true, data, timestamp: new Date().toISOString() });
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message }, timestamp: new Date().toISOString() });
}

export function createProposalsRouter(deps: ProposalsRouterDeps): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(deps.tokenService);

  function run(req: AuthenticatedRequest, toolId: string, params: Record<string, unknown>): Promise<ToolExecutionResult> {
    return deps.executor.execute({
      toolId,
      params,
      userId: req.auth!.userId,
      role: req.auth!.role as Role,
      traceId: typeof req.headers["x-trace-id"] === "string" ? req.headers["x-trace-id"] : randomUUID(),
      ...(typeof req.ip === "string" && req.ip.length > 0 ? { ipAddress: req.ip } : {}),
    });
  }

  function send(res: Response, result: ToolExecutionResult, successStatus = 200): void {
    if (result.status === "completed" && result.result?.success) return ok(res, result.result.data ?? null, successStatus);
    if (result.status === "permission_denied") return fail(res, 403, "FORBIDDEN", "Your role is not allowed to do that.");
    if (result.status === "timed_out") return fail(res, 504, "TIMEOUT", "That took too long and was stopped.");
    if (result.error === "Tool not found") return fail(res, 503, "UNAVAILABLE", "That is not available on this server.");
    if (result.error === "Invalid input parameters") return fail(res, 400, "INVALID", "The request is missing something or is not in the expected form.");
    if (result.status === "approval_pending" || result.status === "approval_required" || result.status === "approval_denied") {
      return fail(res, 409, "APPROVAL_REQUIRED", "That needs an approval this endpoint does not request.");
    }
    const code = typeof result.result?.metadata?.code === "string" ? result.result.metadata.code : "FAILED";
    fail(res, STATUS_FOR_CODE[code] ?? 500, code, result.result?.error ?? result.error ?? "The request could not be completed.");
  }

  const body = (req: AuthenticatedRequest): Record<string, unknown> =>
    req.body !== null && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

  const handle = (handler: (req: AuthenticatedRequest, res: Response) => Promise<void> | void) =>
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
      await handler(req, res);
    });

  router.get(
    "/settings",
    requireAuth,
    handle(async (req, res) => send(res, await run(req, T.settingsGet, {})))
  );

  router.put(
    "/settings",
    requireAuth,
    handle(async (req, res) => {
      const settings = body(req).settings;
      if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
        return fail(res, 400, "INVALID", "Send the settings document as { settings: {...} }.");
      }
      send(res, await run(req, T.settingsUpdate, { settings }));
    })
  );

  router.get(
    "/",
    requireAuth,
    handle(async (req, res) => send(res, await run(req, T.list, {})))
  );

  router.post(
    "/",
    requireAuth,
    handle(async (req, res) => {
      const source = body(req);
      const params: Record<string, unknown> = {};
      for (const key of CREATE_KEYS) if (source[key] !== undefined) params[key] = source[key];
      send(res, await run(req, T.create, params), 201);
    })
  );

  router.get(
    "/:id",
    requireAuth,
    handle(async (req, res) => {
      if (!ID.test(req.params.id ?? "")) return fail(res, 404, "NOT_FOUND", "That proposal was not found.");
      send(res, await run(req, T.get, { proposalId: req.params.id }));
    })
  );

  return router;
}
