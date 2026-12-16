// ---------------------------------------------------------------------------
// Agent Credential / Access Center — the legacy `/api/v1/credentials` surface.
//
// PHASE 2A.1 — THIS ROUTER IS ONLY AN ADAPTER. Every operation here is the
// integration command service's: the status is read off the SAME IntegrationView
// the Integration Center renders (classified by the one function in core), and
// saving, testing and removing Meta credentials are `configure`,
// `testConnection` and `disconnect`. They therefore carry the service's rate
// limits, audit rows, test budgets and shared-connection authorization, and this
// file holds no storage, no encryption, no provider call and no status logic.
//
// There is deliberately no fallback. Without the command service (a deployment
// with no encryption key, where this router is not mounted at all) every route
// answers 503 and says why, exactly as `/api/v1/integrations` does. A second
// implementation behind "if the service is missing" is a second set of rules
// that nobody exercises, and it is how this surface once reported a
// server-managed integration as CONNECTED from environment-variable presence.
//
// What this keeps from the original contract:
//
//   1. SECRETS GO IN, THEY DO NOT COME BACK. A stored secret is returned as a
//      MASK; there is no endpoint that reveals one.
//   2. STATUS IS OBSERVED, NEVER ASSUMED. "CONNECTED" is only ever a provider-
//      backed check that succeeded; saved credentials are CONFIGURED.
//   3. A provider is described by HOW it is configured: a form (user-supplied
//      credentials), OAuth (a redirect flow), or server-managed (environment).
//      Only a form provider accepts credentials here.
//
// Meta's stored credentials are verified against the Graph API, but nothing
// reads them — not after a restart either: the Meta tools run only on the
// server-configured account (see createMetaToolRegistry in
// services/container.ts). That is reported in `effectiveSource` and in the test
// result (VERIFIED_NOT_USED, never CONNECTED) rather than glossed over.
// ---------------------------------------------------------------------------

import { Router } from "express";
import type { Response } from "express";
import { z } from "zod";
import {
  classifyIntegrationStatus,
  legacyCredentialStatus,
  type IntegrationCommandContext,
  type IntegrationCommandResult,
  type IntegrationView,
} from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import type { Container } from "../services/container.js";
import { STATUS_FOR } from "./integrations.js";
import { UNAVAILABLE_DETAIL } from "../services/integrations/command-service.js";
import { META_STORED_NOT_USED } from "../services/integration-registry.js";

/** What the UI renders in place of a stored secret. Never a real prefix. */
const MASK = "••••••••••••";

type FieldKind = "secret" | "text";

interface FieldSpec {
  name: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  placeholder?: string;
  help?: string;
}

type ProviderKind = "form" | "oauth" | "server-managed";

interface ProviderSpec {
  id: string;
  label: string;
  kind: ProviderKind;
  description: string;
  fields: FieldSpec[];
  /** Whether POST /:provider/test performs a real call. */
  testable: boolean;
}

// ---------------------------------------------------------------------------
// The registry. Every entry corresponds to a capability that exists in this
// codebase; nothing aspirational is listed.
// ---------------------------------------------------------------------------
const PROVIDERS: ProviderSpec[] = [
  {
    id: "meta",
    label: "Meta Ads",
    kind: "form",
    description:
      "Marketing API access for campaign reads and approval-gated budget and status writes. JARVIS's Meta tools run on the connection the server is configured with; credentials saved here can be tested but are not used by them.",
    testable: true,
    fields: [
      {
        name: "accessToken",
        label: "Access Token",
        kind: "secret",
        required: true,
        help: "A Marketing API user or system-user token with ads_read. Stored and testable; not used by JARVIS's Meta tools.",
      },
      {
        name: "adAccountId",
        label: "Ad Account ID",
        kind: "text",
        required: true,
        placeholder: "act_1234567890",
      },
      {
        name: "pixelId",
        label: "Pixel ID",
        kind: "text",
        required: false,
        help: "Optional. Recorded for attribution context.",
      },
    ],
  },
  {
    id: "google",
    label: "Google Ads",
    kind: "oauth",
    description:
      "Connected by consent rather than by pasting a secret. Tokens are stored encrypted server-side.",
    testable: false,
    fields: [],
  },
  {
    id: "google-maps",
    label: "Google Maps",
    kind: "server-managed",
    description:
      "Maps Platform keys for the interactive map, place search, geocoding and routing. Separate from the Google Ads OAuth connection above — different product, different credential, different Cloud APIs.",
    testable: false,
    fields: [],
  },
  {
    id: "whatsapp",
    label: "WhatsApp Business",
    kind: "server-managed",
    description:
      "Configured from server environment at deploy time, because the inbound webhook must verify Meta's signature before any user session exists.",
    testable: false,
    fields: [],
  },
  {
    id: "n8n",
    label: "n8n Automations",
    kind: "server-managed",
    description:
      "Configured from server environment at deploy time; its callback authenticates an HMAC over the raw request body.",
    testable: false,
    fields: [],
  },
];

const MetaCredentialsSchema = z.object({
  accessToken: z.string().min(1, "Access token is required").max(1000),
  adAccountId: z
    .string()
    .min(1, "Ad account ID is required")
    .max(100)
    .regex(/^(act_)?\d+$/, "Ad account ID must be digits, optionally prefixed with act_"),
  pixelId: z.string().max(100).regex(/^\d*$/, "Pixel ID must be digits").optional(),
});

export function createCredentialsRouter(
  container: Container,
  deps: {
    /** Whether the Google Ads OAuth routes are mounted in this deployment. */
    googleAdsMounted: boolean;
  }
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);

  function ok(res: Response, data: unknown, status = 200): void {
    res.status(status).json({ success: true, data, timestamp: new Date().toISOString() });
  }

  function fail(res: Response, status: number, code: string, message: string, details?: unknown): void {
    res.status(status).json({
      success: false,
      error: { code, message, ...(details ? { details } : {}) },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * The command service, or the 503 that says why there is none. Read per
   * request, so a test harness can bind it late; there is nothing to fall back to.
   */
  function commandsOrRefuse(res: Response) {
    const commands = container.integrationCommands ?? null;
    if (!commands) {
      fail(
        res,
        503,
        "NOT_CONFIGURED",
        "Integration management is unavailable because JARVIS_ENCRYPTION_KEY is not set on this server, so third-party credentials cannot be stored safely."
      );
    }
    return commands;
  }

  /** From the authenticated session only; never from the body, a header or a query. */
  function commandContext(req: AuthenticatedRequest): IntegrationCommandContext {
    return {
      userId: req.auth!.userId,
      ...(req.auth!.role ? { role: req.auth!.role } : {}),
      source: "frontend",
      ...((req as { traceId?: string }).traceId ? { traceId: (req as { traceId?: string }).traceId! } : {}),
    };
  }

  /**
   * One provider in the legacy shape, from the view the Integration Center
   * shows. The status is the shared classification; nothing is inferred from
   * the environment here.
   */
  function describeFromView(spec: ProviderSpec, view: IntegrationView | undefined) {
    const base = {
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      description: spec.description,
      testable: spec.testable,
      fields: spec.fields,
    };
    if (!view) {
      return { ...base, status: "NOT_CONNECTED" as const, detail: "Not available.", effectiveSource: "none" };
    }
    // The command service's one fixed view for anyone outside the Organization
    // that owns a deployment-wide connection. This surface has always answered
    // them with the same short sentence whatever is configured, and still does:
    // recognised by the service's own constant, not by wording of this file's.
    if (view.detail === UNAVAILABLE_DETAIL) {
      return { ...base, status: "NOT_CONNECTED" as const, detail: "Not available to your account.", effectiveSource: "none" };
    }
    const values: Record<string, string> = {};
    for (const field of view.config) {
      if (!field.hasValue) continue;
      const shown = field.kind === "secret" ? field.masked : field.value;
      if (shown) values[field.name] = field.kind === "secret" ? MASK : shown;
    }
    const classified = classifyIntegrationStatus(view);
    return {
      ...base,
      status: legacyCredentialStatus(view),
      // Additive: what the status means, and whether the provider was reached.
      statusKind: classified.kind,
      statusLabel: classified.label,
      verifiedBy: view.verification?.basis ?? null,
      detail: view.detail,
      effectiveSource: view.effectiveSource,
      values,
      ...(spec.kind === "oauth" && deps.googleAdsMounted ? { connectUrl: "/api/v1/google/connect" } : {}),
    };
  }

  /** A failed command as this router's envelope. */
  function failFromCommand(res: Response, result: Extract<IntegrationCommandResult, { ok: false }>): void {
    fail(
      res,
      STATUS_FOR[result.code] ?? 500,
      result.code === "NOT_CONNECTED" || result.code === "INVALID_CONFIG" ? "NOT_CONFIGURED" : result.code,
      result.message
    );
  }

  // -------------------------------------------------------------------------
  // GET / — every provider, with real status.
  // -------------------------------------------------------------------------
  router.get("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
    const commands = commandsOrRefuse(res);
    if (!commands) return;
    try {
      const listed = await commands.execute({ command: "list", integration: null }, commandContext(req));
      if (!listed.ok) return failFromCommand(res, listed);
      const views = new Map(
        ((listed.data as { integrations: IntegrationView[] }).integrations ?? []).map((v) => [v.id as string, v])
      );
      ok(res, { providers: PROVIDERS.map((spec) => describeFromView(spec, views.get(spec.id))) });
    } catch {
      fail(res, 500, "INTERNAL_ERROR", "Could not load credentials");
    }
  });

  // -------------------------------------------------------------------------
  // PUT /:provider — store credentials (`configure`).
  // -------------------------------------------------------------------------
  router.put("/:provider", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
    const commands = commandsOrRefuse(res);
    if (!commands) return;

    const spec = PROVIDERS.find((p) => p.id === req.params.provider);
    if (!spec) return fail(res, 404, "NOT_FOUND", "Unknown provider");
    if (spec.kind !== "form") {
      return fail(
        res,
        400,
        "INVALID_REQUEST",
        spec.kind === "oauth"
          ? "This connection is established through OAuth, not by storing secrets."
          : "This integration is configured from server environment variables."
      );
    }

    const parsed = MetaCredentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(res, 400, "INVALID_REQUEST", "Invalid credentials", parsed.error.flatten().fieldErrors);
    }

    try {
      // Validated, encrypted, audited and rate-limited by the one service. An
      // omitted pixel id is sent empty, so saving replaces the set exactly as
      // this route always did.
      const result = await commands.execute(
        {
          command: "configure",
          integration: "meta",
          config: {
            accessToken: parsed.data.accessToken.trim(),
            adAccountId: parsed.data.adAccountId.trim(),
            pixelId: parsed.data.pixelId?.trim() ?? "",
          },
        },
        commandContext(req)
      );
      if (!result.ok) return failFromCommand(res, result);
      ok(res, describeFromView(spec, result.view));
    } catch {
      fail(res, 500, "INTERNAL_ERROR", "Could not store credentials");
    }
  });

  // -------------------------------------------------------------------------
  // POST /:provider/test — a REAL call to the provider (`testConnection`).
  // -------------------------------------------------------------------------
  router.post("/:provider/test", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
    const commands = commandsOrRefuse(res);
    if (!commands) return;

    const spec = PROVIDERS.find((p) => p.id === req.params.provider);
    if (!spec) return fail(res, 404, "NOT_FOUND", "Unknown provider");
    if (!spec.testable) return fail(res, 400, "INVALID_REQUEST", "This provider cannot be tested from here");

    try {
      // The caller's slot and, for a shared connection, the Organization's, are
      // taken before the provider is reached.
      const result = await commands.execute({ command: "testConnection", integration: "meta" }, commandContext(req));
      const checkedAt = new Date().toISOString();
      if (result.ok) {
        const data = result.data as { detail?: string; checkedAt?: string } | null;
        return ok(res, {
          // A passing test of the caller's own token proves the token only.
          status: data?.detail?.includes(META_STORED_NOT_USED)
            ? "VERIFIED_NOT_USED"
            : result.view
              ? legacyCredentialStatus(result.view)
              : "CONNECTED",
          detail: data?.detail ?? result.message,
          checkedAt: data?.checkedAt ?? checkedAt,
          verifiedBy: result.view?.verification?.basis ?? null,
        });
      }
      // The provider rejecting the credential is an answer, not a failed request.
      if (result.code === "PROVIDER_ERROR" || result.code === "NEEDS_REAUTH" || result.code === "TIMEOUT") {
        return ok(res, { status: "INVALID", detail: result.message.slice(0, 400), checkedAt });
      }
      failFromCommand(res, result);
    } catch {
      fail(res, 500, "INTERNAL_ERROR", "Could not test the connection");
    }
  });

  // -------------------------------------------------------------------------
  // DELETE /:provider — remove stored credentials (`disconnect`).
  // -------------------------------------------------------------------------
  router.delete("/:provider", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) return fail(res, 401, "AUTHENTICATION_REQUIRED", "Authentication required");
    const commands = commandsOrRefuse(res);
    if (!commands) return;

    const spec = PROVIDERS.find((p) => p.id === req.params.provider);
    if (!spec) return fail(res, 404, "NOT_FOUND", "Unknown provider");
    if (spec.kind !== "form") {
      return fail(res, 400, "INVALID_REQUEST", "This integration is not configured here");
    }

    try {
      const result = await commands.execute({ command: "disconnect", integration: "meta" }, commandContext(req));
      if (!result.ok) return failFromCommand(res, result);
      ok(res, describeFromView(spec, result.view));
    } catch {
      fail(res, 500, "INTERNAL_ERROR", "Could not remove credentials");
    }
  });

  return router;
}
