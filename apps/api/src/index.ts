import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import { createServer, type Server } from "http";
import { Server as SocketIOServer } from "socket.io";
import { loadEnvironment } from "./config/env.js";
import { createHealthRouter } from "./routes/health.js";
import { createAuthRouter } from "./routes/auth.js";
import { createChatRouter } from "./routes/chat.js";
import { createConversationsRouter } from "./routes/conversations.js";
import { createTasksRouter } from "./routes/tasks.js";
import { createApprovalsRouter } from "./routes/approvals.js";
import { createPendingActionsRouter } from "./routes/pending-actions.js";
import { createDesktopRouter } from "./routes/desktop.js";
import { createDesktopAgentRouter } from "./routes/desktop-agent.js";
import { createRecommendationsRouter } from "./routes/recommendations.js";
import { createOutcomesRouter } from "./routes/outcomes.js";
import { createOpportunitiesRouter } from "./routes/opportunities.js";
import { createAnalysisRouter } from "./routes/analysis.js";
import { createKnowledgeRouter } from "./routes/knowledge.js";
import { createMemoryRouter } from "./routes/memory.js";
import { createProjectsRouter } from "./routes/projects.js";
import { createMarketingRouter } from "./routes/marketing.js";
import { createProposalsRouter } from "./routes/proposals.js";
import { startMemoryRetentionSweep, type MemoryRetentionScheduler } from "./services/memory-retention-scheduler.js";
import { N8nExecutionSweep, startN8nExecutionSweep, type N8nExecutionSweepScheduler } from "./services/n8n-execution-sweeper.js";
import { createDashboardRouter } from "./routes/dashboard.js";
import { createAgentsRouter } from "./routes/agents.js";
import { createActivityRouter } from "./routes/activity.js";
import { createOfficeRouter } from "./routes/office.js";
import { createGoogleAuthRouter } from "./routes/google-auth.js";
import {
  googleOAuthPresence,
  isGoogleOAuthConfigured,
  createGoogleOAuthConfig,
} from "@jarvis/google-ads";
import { resolveAccess } from "@jarvis/google-workspace";
import { createAuthMiddleware } from "./middleware/auth.js";
import { createAiKeyRouter } from "./routes/ai-key.js";
import { IntegrationHealthService } from "./services/health/health-service.js";
import { checkGoogleHealth } from "./services/health/google-health-check.js";
import { createWhatsAppRouter } from "./routes/whatsapp.js";
import { createN8nRouter } from "./routes/n8n.js";
import { createN8nMcpRouter } from "./routes/n8n-mcp.js";
import { createN8nPermissionRouter } from "./routes/n8n-permissions.js";
import { createN8nAccessRouter } from "./routes/n8n-access.js";
import { createAutomationLibraryRouter } from "./routes/automation-library.js";
import { createAutomationPlanningRouter } from "./routes/automation-planning.js";
import { createVoiceRouter } from "./routes/voice.js";
import {
  SOCKET_CONNECT_TIMEOUT_MS,
  SOCKET_MAX_BUFFER_BYTES,
  secureSocketServer,
} from "./socket/socket-auth.js";
import { getContainer, getBrowserRuntime, getMcpConnections, getN8nMcpConnector, mcpIntegrationRuntime } from "./services/container.js";
import { requestId } from "./middleware/request-id.js";
import { accessLog } from "./middleware/access-log.js";
import {
  errorHandler,
  notFoundHandler,
  installProcessErrorHandlers,
} from "./middleware/error-handler.js";
import { EncryptionService } from "@jarvis/security";
import { prisma, PrismaGoogleConnectionRepository, PrismaOAuthStateRepository, PrismaWhatsAppRepository, PrismaN8nRepository, PrismaCredentialRepository, PrismaTaskRepository, PrismaPreferenceRepository, PrismaMapsUsageRepository, PrismaOutcomeRepository } from "@jarvis/db";
import { metaAvailability } from "./services/tenancy/meta-ads-access.js";
import { createWhatsAppConfig, isWhatsAppConfigured } from "@jarvis/whatsapp";
import { createN8nConfigFromEnv, inspectN8nConfig, isN8nConfigured } from "@jarvis/n8n";
import { createTelegramConfig, createTelegramProvider, isTelegramConfigured } from "@jarvis/telegram";
import {
  readBriefingSettings,
  startTelegramBriefingLoop,
  TelegramBriefingService,
  type TelegramBriefingLoop,
} from "./services/telegram/daily-briefing.js";
import {
  createVoiceConfig,
  describeVoiceConfigStatus,
  isElevenLabsConfigured,
  isVoiceConfigured,
} from "@jarvis/config";
import { createGoogleSignInConfig, describeGoogleSignInStatus } from "@jarvis/config";
import { createGoogleSignInRouter } from "./routes/google-signin.js";
import { createCredentialsRouter } from "./routes/credentials.js";
import { createIntegrationsRouter } from "./routes/integrations.js";
import { createCapabilitiesRouter } from "./routes/capabilities.js";
import { createGoogleWorkspaceRouter } from "./routes/google-workspace.js";
import { createGoogleWritesRouter } from "./routes/google-writes.js";
import { createCommandCenterRouter } from "./routes/command-center.js";
import { installSystemStream } from "./socket/system-stream.js";
import { installOfficeStream } from "./socket/office-stream.js";
import { OpenAIVoiceProvider } from "@jarvis/ai-openai";
import { CompositeVoiceProvider, ElevenLabsVoiceProvider } from "@jarvis/ai-elevenlabs";
import {
  ShutdownLifecycle,
  type LifecycleState,
} from "@jarvis/core";
import { runStartupRecovery } from "@jarvis/tools";
import {
  createShutdownController,
  installSignalHandlers,
} from "./shutdown.js";
import { OutcomeWorker } from "@jarvis/core";
import { startOutcomeWorkerSweep } from "./services/outcome-worker-scheduler.js";
import {
  startTaskSchedulerLoop,
  type TaskSchedulerLoop,
} from "./services/task-scheduler-loop.js";
import { errorMonitor, operationalLog } from "./services/observability/index.js";

const env = loadEnvironment();

// ---------------------------------------------------------------------------
// Phase 10.6 — lifecycle + idempotent startup recovery.
//
// Recovery runs BEFORE the server accepts traffic: stale EXECUTING rows
// (expired leases) become UNKNOWN, stale RECONCILING rows re-enter the
// reconciliation pool, UNKNOWN records are preserved and never retried
// automatically. The pass is idempotent — running it twice is a no-op the
// second time (verified by integration tests).
//
// Windows note: signal delivery is unreliable on win32; handlers are
// registered best-effort and shutdown can also be triggered
// programmatically via jarvisShutdown.beginShutdown().
// ---------------------------------------------------------------------------
const lifecycle = new ShutdownLifecycle();
const container = getContainer({
  lifecycle,
  // V2.2 — abandoned-claim threshold, from the validated config layer.
  claimRecoveryAfterMs: env.TASK_CLAIM_RECOVERY_AFTER_MS,
  // V2.3 — grace on top of the executor's enforced deadline.
  runningRecoveryGraceMs: env.TASK_RUNNING_RECOVERY_GRACE_MS,
});

const startupRecovery = await runStartupRecovery(container.executionJournal);
// Phase 13 — startup and shutdown write through the operational log: one JSON
// line each, timestamped, so a deployment can be followed from its log.
operationalLog.child("startup").info("startup_recovery_complete", {
  staleExecutingRecovered: startupRecovery.staleExecutingRecovered,
  staleReconcilingRecovered: startupRecovery.staleReconcilingRecovered,
});

const app: Express = express();
const httpServer: Server = createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin: env.CORS_ORIGIN,
    methods: ["GET", "POST"],
  },
  // Sprint 9 hotfix — bound what an UNAUTHENTICATED peer can hold or send.
  // Both limits apply before the handshake completes, which is the only window
  // in which an anonymous client exists at all.
  connectTimeout: SOCKET_CONNECT_TIMEOUT_MS,
  maxHttpBufferSize: SOCKET_MAX_BUFFER_BYTES,
});

// ---------------------------------------------------------------------------
// Sprint 9.7/9.12 — proxy trust.
//
// Off by default, because trusting X-Forwarded-For when nothing sets it lets
// any client claim any address — which would turn the per-IP rate limiter into
// a no-op. An operator behind a load balancer sets TRUST_PROXY to the number of
// proxies in front of this process (usually 1), and only then does `req.ip`
// mean the client rather than the proxy.
// ---------------------------------------------------------------------------
const trustProxy = process.env.TRUST_PROXY;
if (trustProxy && trustProxy !== "false") {
  const hops = Number(trustProxy);
  app.set("trust proxy", Number.isInteger(hops) && hops > 0 ? hops : trustProxy);
}

app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));
app.use(compression());
// Sprint 9.2 — first, so every later middleware and every log line can name
// the request, including the ones that fail before reaching a route.
app.use(requestId());
app.use(accessLog());
// ---------------------------------------------------------------------------
// Sprint 5.3 — WhatsApp webhook, mounted BEFORE the JSON body parser.
//
// This ordering is load-bearing, not stylistic. X-Hub-Signature-256 is an HMAC
// over the EXACT bytes Meta sent; express.json() consumes the request stream and
// leaves only a parsed object, and re-serialising that object changes key order
// and escaping, so the digest would never match. Mounting here lets the router
// apply its own express.raw() parser to the untouched body.
//
// Every other route keeps the app-wide JSON parser registered just below.
// ---------------------------------------------------------------------------
if (isWhatsAppConfigured()) {
  app.use(
    "/api/v1/whatsapp",
    createWhatsAppRouter(container, {
      repo: new PrismaWhatsAppRepository(prisma),
      config: createWhatsAppConfig(),
    })
  );
} else {
  console.log(JSON.stringify({
    level: "info",
    event: "whatsapp_routes_disabled",
    reason: "WhatsApp secrets are not fully configured",
  }));
}

// Sprint 5.4 — n8n router, mounted here for the same reason as WhatsApp above:
// its /callback route authenticates an HMAC over the RAW request body, so it
// must install its own express.raw() before the app-wide JSON parser consumes
// the stream. Its authenticated GET routes are unaffected by the placement.
// Mounted only for a configuration the validator ACCEPTS. Present-but-invalid
// values (a base URL with no scheme) used to reach the config builder here and
// throw at start-up, while the integrations page reported the same state as a
// configuration error; both now read the one inspection.
if (inspectN8nConfig().state === "VALID") {
  app.use(
    "/api/v1/n8n",
    createN8nRouter(container, {
      repo: new PrismaN8nRepository(prisma),
      access: container.n8nAccess,
      config: createN8nConfigFromEnv(),
      auditLogger: container.auditLogger,
      // UEE-4.2B — a confirmed callback resolves the task that was waiting on the run.
      onRunSettled: async ({ userId, toolExecutionId, status }) => {
        if (!toolExecutionId) return;
        await container.taskService.settleRunByExecution(
          userId,
          toolExecutionId,
          status === "SUCCEEDED" ? "COMPLETED" : "FAILED",
          status === "FAILED" ? "The workflow reported a failure." : undefined
        );
      },
    })
  );
} else {
  // Said through the operational log (timestamp, service, component, redaction).
  // The reason names which settings are missing or invalid — never a value.
  operationalLog.child("n8n").info("n8n_routes_disabled", {
    reason: "n8n base URL, API key or callback secret is not configured, or one of them is not valid",
    state: inspectN8nConfig().state,
    invalidFields: inspectN8nConfig().invalid,
  });
}

// Phase 19.6 — the desktop agent's routes, mounted here for the reason the
// WhatsApp and n8n webhooks are: each request is signed over its exact bytes,
// so the router reads the raw body before the JSON parser below consumes it.
// Mounted only when the desktop agent is enabled; otherwise these paths do
// not exist (404), and no agent can reach anything.
if (container.desktopControl) {
  app.use("/api/v1/desktop-agent", createDesktopAgentRouter(container.desktopControl));
}

app.use(express.json({ limit: "10mb" }));

app.use(
  "/api/v1/health",
  createHealthRouter(lifecycle, {
    // Sprint 9.10 — the cheapest query that proves the connection works.
    pingDatabase: async () => {
      const { prisma } = await import("@jarvis/db");
      return prisma.$queryRaw`SELECT 1`;
    },
  })
);
// ---------------------------------------------------------------------------
// UI V2 — Google sign-in, mounted BEFORE the general auth router so
// /api/v1/auth/google/* resolves to it.
//
// Gated on the OAuth client credentials being present, following the same rule
// the other integrations use: a button that cannot complete its exchange is
// worse than a channel the login screen openly reports as unprovisioned.
// ---------------------------------------------------------------------------
{
  const googleSignIn = describeGoogleSignInStatus();
  if (googleSignIn.configured) {
    app.use(
      "/api/v1/auth/google",
      createGoogleSignInRouter(
        container.authService,
        createGoogleSignInConfig(),
        env.JWT_SECRET
      )
    );
  }
  console.log(JSON.stringify({
    level: "info",
    event: googleSignIn.configured ? "google_signin_enabled" : "google_signin_disabled",
    reason: googleSignIn.reason,
  }));
}

app.use("/api/v1/auth", createAuthRouter(container.authService, container.tokenService));
app.use("/api/v1/ai-key", createAiKeyRouter(container));
app.use("/api/v1/chat", createChatRouter({ ...container, log: operationalLog }));
app.use("/api/v1/conversations", createConversationsRouter(container));
// Core V1 — the first persistent work primitive. Records work; runs none.
app.use("/api/v1/tasks", createTasksRouter(container));
app.use("/api/v1/approvals", createApprovalsRouter(container));
app.use("/api/v1/pending-actions", createPendingActionsRouter(container));
// Phase 19.6 — the Computer Control page. Absent unless the desktop agent is enabled.
if (container.desktopControl) {
  app.use("/api/v1/desktop", createDesktopRouter(container, container.desktopControl));
}
app.use("/api/v1/recommendations", createRecommendationsRouter(container));
app.use("/api/v1", createOutcomesRouter(container));
app.use("/api/v1/opportunities", createOpportunitiesRouter(container));
app.use("/api/v1/analysis", createAnalysisRouter(container));
app.use("/api/v1/knowledge", createKnowledgeRouter(container));
// Phase 14 — the memory screen's API and the projects a memory may belong to.
app.use("/api/v1/memories", createMemoryRouter(container));
app.use("/api/v1/projects", createProjectsRouter(container));
// Phase 15 — the Marketing page. Every endpoint runs one marketing tool through
// the executor; the router implements nothing of its own.
app.use(
  "/api/v1/marketing",
  createMarketingRouter({
    tokenService: container.tokenService,
    executor: container.executor,
    toolRegistry: container.toolRegistry,
    marketing: container.marketing,
    ...(container.marketingPublishingUnavailableReason ? { publishingUnavailableReason: container.marketingPublishingUnavailableReason } : {}),
    publishFlow: container.marketingPublishFlow,
    permissions: container.permissions,
    // Phase 17 (L11) — the ad account is described only to its Organization.
    metaAvailable: async (userId) => (await metaAvailability(container.sharedAccess, userId)) === "available",
  })
);
// Proposals — the client-proposal builder. Every endpoint runs one proposal
// tool through the executor; the router implements nothing of its own.
app.use("/api/v1/proposals", createProposalsRouter({ tokenService: container.tokenService, executor: container.executor }));
app.use("/api/v1/dashboard", createDashboardRouter(container));
// UI V2 — read-only windows on data the server already owns. Both are
// auth-gated; activity is scoped to the caller's own rows.
app.use("/api/v1/agents", createAgentsRouter(container));
// V3 — Command Center: weather, markets, geo, host metrics, tasks, preferences.
// Every response carries provider freshness metadata; nothing is fabricated.
app.use(
  "/api/v1/command-center",
  createCommandCenterRouter(container, {
    tasks: new PrismaTaskRepository(prisma),
    preferences: new PrismaPreferenceRepository(prisma),
    mapsUsage: new PrismaMapsUsageRepository(prisma),
  })
);
app.use("/api/v1/activity", createActivityRouter(container));
// VO-3.1 — the Virtual Office's per-agent read: what each agent is doing, for
// the caller only. Read-only, auth-gated, no parameters.
app.use("/api/v1/office", createOfficeRouter(container));

// ---------------------------------------------------------------------------
// Capability discovery — what this deployment can ACTUALLY do, per user.
//
// Mounted unconditionally so the route can explain its own unavailability
// rather than 404ing: a missing endpoint is not something a UI can act on,
// and "JARVIS_ENCRYPTION_KEY is not set" is.
// ---------------------------------------------------------------------------
app.use("/api/v1/capabilities", createCapabilitiesRouter(container));

// ---------------------------------------------------------------------------
// Phase 16, Stage 1 — read-only n8n MCP discovery.
//
// Mounted UNCONDITIONALLY, beside the REST n8n router (which is gated on
// `isN8nConfigured`), for the same reason as /capabilities above: whether the
// MCP surface is switched on is a server fact, and the route says so
// (`MCP_NOT_CONFIGURED`) rather than 404ing. It never builds a connector, so a
// request cannot turn the surface on; it only reads the one the container may
// have built. It reads and nothing else — no invocation, no write.
// ---------------------------------------------------------------------------
app.use("/api/v1/n8n/mcp", createN8nMcpRouter(container));

// ---------------------------------------------------------------------------
// Phase 18, Stage 18.1 — the Automation Library: the persistent catalog of the
// n8n instance's workflows, its synchronization and its status.
//
// Mounted unconditionally, like the route above, so it can answer for itself:
// whether n8n is configured is said — after the caller is authorized — as
// N8N_NOT_CONFIGURED, never as a 404. It reads n8n and stores what it read; it
// activates, edits and runs nothing.
// ---------------------------------------------------------------------------
app.use("/api/v1/n8n/library", createAutomationLibraryRouter(container));
// n8n Phase B.2 — Organization owners and admins managing workflow permissions.
app.use("/api/v1/n8n/permissions", createN8nPermissionRouter(container, container.n8nPermissions));
app.use("/api/v1/n8n/access", createN8nAccessRouter(container, container.n8nWorkflowAccess));
// Phase 18.4 — workflow planning: matching and drafts. Drafts live in JARVIS;
// nothing here reaches n8n, and no endpoint deploys, activates or runs one.
app.use("/api/v1/n8n/planning", createAutomationPlanningRouter(container));

// ---------------------------------------------------------------------------
// Phase 12 — real read-only Gmail, Drive and Calendar.
//
// Mounted unconditionally so the routes can explain their own unavailability
// with the reason rather than 404ing. Every handler is a GET; this phase
// performs no writes.
// ---------------------------------------------------------------------------
// Mounted at /workspace, NOT /google: the OAuth router already owns
// /api/v1/google (/connect, /callback, /status, /disconnect). Sharing a prefix
// would work only for as long as no path ever collided, and a future
// /google/status on either side would silently shadow the other.
app.use("/api/v1/workspace", createGoogleWorkspaceRouter(container));

// ---------------------------------------------------------------------------
// Phase 13 — approval-gated Google writes.
//
// Plan, read, execute. APPROVING is deliberately NOT here: it happens on the
// existing /approvals endpoints, so approval stays one concept with one store
// and one audit trail.
// ---------------------------------------------------------------------------
app.use("/api/v1/integrations/google/writes", createGoogleWritesRouter(container));
// Sprint 5.2 — Google OAuth connection management (read-only Ads integration).
//
// Mounted only when an encryption key is present. Without one no Google token
// could be stored, and EncryptionService.fromEnv() throws by design rather than
// silently degrading to plaintext — so the route is omitted instead of taking
// the whole API down at startup. Deployments without the key keep every other
// route and simply have no /api/v1/google surface.
// ---------------------------------------------------------------------------
// Sprint 8 — Voice interaction layer.
//
// Mounted only when an operator has switched it on AND a speech credential
// exists. Voice is never inferred from the presence of an OpenAI key: every
// existing deployment has one, and inferring would expose two new endpoints on
// upgrade with nobody having asked for them.
//
// These routes are a transport. They transcribe and they synthesize; the
// transcript then travels through the ordinary /api/v1/chat pipeline, which is
// what keeps agent routing, tool allowlists, approvals, tenant isolation and
// audit in one place rather than two.
// ---------------------------------------------------------------------------
if (isVoiceConfigured()) {
  try {
    const voiceConfig = createVoiceConfig();
    const openAIVoice = new OpenAIVoiceProvider({
      sttModel: voiceConfig.sttModel,
      ttsModel: voiceConfig.ttsModel,
      defaultVoice: voiceConfig.ttsVoice,
    });

    // ---------------------------------------------------------------------
    // ElevenLabs speaks; whisper-1 keeps listening.
    //
    // Only the TTS half is swapped. The recognizer was chosen by measurement —
    // whisper-1 with a language hint rendered this operator's Hinglish in Latin
    // script 18 times out of 18, where a faster model produced Devanagari on 10
    // of 18 — and every intent rule downstream matches Latin text. Replacing it
    // to change the voice would silently misroute requests.
    //
    // Absent an ElevenLabs key or voice id this is skipped entirely and the
    // OpenAI voice stays. The upgrade is never a hard dependency.
    // ---------------------------------------------------------------------
    const useElevenLabs = isElevenLabsConfigured();
    const voiceProvider = useElevenLabs
      ? new CompositeVoiceProvider({
          tts: new ElevenLabsVoiceProvider(),
          stt: openAIVoice,
        })
      : openAIVoice;

    app.use(
      "/api/v1/voice",
      createVoiceRouter(container, { provider: voiceProvider, config: voiceConfig })
    );
    console.log(JSON.stringify({
      level: "info",
      event: "voice_routes_enabled",
      sttModel: voiceProvider.sttModel,
      ttsModel: voiceProvider.ttsModel,
      ttsProvider: useElevenLabs ? "elevenlabs" : "openai",
      // The voice ID is a public identifier, not a secret. The API KEY is never
      // read here at all — the provider takes it straight from the environment.
      voice: voiceProvider.defaultVoice,
    }));
  } catch (err) {
    // A misconfigured optional feature must not take the API down; the routes
    // stay unmounted and every other surface is unaffected.
    console.log(JSON.stringify({
      level: "warn",
      event: "voice_routes_disabled",
      reason: err instanceof Error ? err.message : "invalid voice configuration",
    }));
  }
} else {
  console.log(JSON.stringify({
    level: "info",
    event: "voice_routes_disabled",
    reason: describeVoiceConfigStatus().reason,
  }));
}

const googleAdsMounted = Boolean(process.env.JARVIS_ENCRYPTION_KEY);

// ---------------------------------------------------------------------------
// UI V2 — Agent Credential Center.
//
// Gated on the same key as the Google routes, and for the same reason: without
// it there is no way to store a third-party secret at rest, and storing one in
// plaintext is not an acceptable fallback. `googleAdsMounted` is passed through
// so the Credential Center reports Google's real availability rather than
// re-deriving it from an environment variable of its own.
// ---------------------------------------------------------------------------
if (process.env.JARVIS_ENCRYPTION_KEY) {
  app.use(
    "/api/v1/credentials",
    // Phase 2A.1 — an adapter over the integration command service, which holds
    // the storage, the encryption, the test budget and the audit. It is given
    // nothing but whether Google OAuth is mounted.
    createCredentialsRouter(container, { googleAdsMounted })
  );
} else {
  console.log(JSON.stringify({
    level: "info",
    event: "credentials_routes_disabled",
    reason: "JARVIS_ENCRYPTION_KEY is not set",
  }));
}

// ---------------------------------------------------------------------------
// Integration Control Center — unified status and connection testing.
//
// A FACADE over the routers above, not a replacement for them. It reads the
// same encrypted store, the same OAuth connection repository and the same
// environment configs, and it hands the browser the EXISTING endpoints to call
// for connect / configure / disconnect. There is deliberately no second write
// path to a credential here.
//
// Mounted unconditionally: with no encryption key there are no stored
// credentials to read, and the honest answer is a page saying so rather than a
// missing route the UI cannot explain.
// ---------------------------------------------------------------------------
app.use(
  "/api/v1/integrations",
  createIntegrationsRouter(container, {
    googleOAuthMounted: googleAdsMounted,
    googleConnections: process.env.JARVIS_ENCRYPTION_KEY
      ? new PrismaGoogleConnectionRepository(prisma, EncryptionService.fromEnv())
      : null,
    // Decryption stays behind this closure. The registry never receives the key,
    // and a credential only ever exists as plaintext inside the one call that
    // needs it to reach a provider.
    readMetaCredentials: async (userId: string) => {
      if (!process.env.JARVIS_ENCRYPTION_KEY) return null;
      const envelope = await new PrismaCredentialRepository(prisma).get(userId, "meta");
      if (!envelope) return null;
      try {
        return JSON.parse(EncryptionService.fromEnv().decrypt(envelope)) as {
          accessToken?: string;
          adAccountId?: string;
        };
      } catch {
        // A row that will not decrypt is not "no credentials" — it is a broken
        // one. Reported as absent here; the credentials route surfaces the
        // INVALID state with the explanation.
        return null;
      }
    },
    // S8.5 — the same MCP runtime the command service gets, so this route
    // reports MCP truthfully too.
    mcp: mcpIntegrationRuntime,
  })
);

// ---------------------------------------------------------------------------
// Automatic integration health.
//
// Constructed here because this is where the connection repository and the
// OAuth configuration already exist — building it inside the container would
// mean threading both somewhere they are not otherwise needed.
//
// READ-ONLY BY WIRING: the checker receives a connection reader and a token
// probe. Nothing that could create a draft, a file or an event is in scope.
// ---------------------------------------------------------------------------
/** Shared auth guard for the health routes below. Same one every route uses. */
const requireAuthMiddleware = createAuthMiddleware(container.tokenService);

const healthConnections = process.env.JARVIS_ENCRYPTION_KEY
  ? new PrismaGoogleConnectionRepository(prisma, EncryptionService.fromEnv())
  : null;

export const integrationHealth = new IntegrationHealthService({
  checkers: {
    google: (userId: string) =>
      checkGoogleHealth(userId, {
        isConfigured: () => isGoogleOAuthConfigured() && Boolean(process.env.JARVIS_ENCRYPTION_KEY),
        connections: healthConnections,
        // The ONLY provider call a health check can make: prove the stored
        // authorization still yields a token. `resolveAccess` refreshes when
        // the access token is stale, which is a read operation — it creates
        // nothing and changes nothing the user would see.
        probeToken: async (uid: string) => {
          if (!healthConnections || !isGoogleOAuthConfigured()) {
            return { ok: false as const, status: "not_connected" as const, message: "not configured" };
          }
          const outcome = await resolveAccess(uid, "gmail", {
            connections: healthConnections,
            config: createGoogleOAuthConfig(),
          });
          if (outcome.ok) return { ok: true as const };
          return { ok: false as const, status: outcome.status, message: outcome.message };
        },
      }),
  },
});

// Phase 2A — the Integration Center's Google "Test connection" is this same
// provider-backed check, through this same cached, single-flight service: one
// check per user at a time, one cache, one definition of "Google is working".
// Bound here because the health service is built after the container.
container.integrationCommands?.setGoogleHealth({
  check: (userId: string) => integrationHealth.check(userId, "google", "manual_test"),
});

// ---------------------------------------------------------------------------
// On-demand health, for troubleshooting.
//
//   GET  /api/v1/health/integrations          cached snapshots, no provider call
//   POST /api/v1/health/integrations/check    re-run every check now
//
// Separate from the per-integration "Test Connection" verb, which stays exactly
// as it was. This answers "what is the state of everything" in one request,
// which is the question you have when something is broken and you do not yet
// know where.
// ---------------------------------------------------------------------------
app.get("/api/v1/health/integrations", requireAuthMiddleware, async (req, res) => {
  const userId = (req as { auth?: { userId: string } }).auth?.userId;
  if (!userId) {
    res.status(401).json({ success: false, error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" } });
    return;
  }

  // Cached only. A GET must not spend provider quota, or a dashboard that
  // polls turns into a rate-limit incident.
  res.status(200).json({
    success: true,
    data: { integrations: integrationHealth.all(userId) },
    timestamp: new Date().toISOString(),
  });
});

app.post("/api/v1/health/integrations/check", requireAuthMiddleware, async (req, res) => {
  const userId = (req as { auth?: { userId: string } }).auth?.userId;
  if (!userId) {
    res.status(401).json({ success: false, error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" } });
    return;
  }

  const snapshots = await integrationHealth.checkAll(userId, "on_demand");
  res.status(200).json({
    success: true,
    data: { integrations: snapshots },
    timestamp: new Date().toISOString(),
  });
});

// Startup OAuth presence, booleans only.
//
// Printed unconditionally, before the mount decision, because the failure this
// diagnoses is "the process does not have what the file has" — a credential
// added to .env after boot is invisible until a restart, and from the outside
// that looks exactly like a typo. One line at startup settles it.
//
// Never a value, a length or a prefix: two of these three are secrets.
console.log(JSON.stringify({
  level: "info",
  event: "google_oauth_presence",
  ...googleOAuthPresence(),
  encryptionKeyPresent: Boolean(process.env.JARVIS_ENCRYPTION_KEY),
  // The Ads API needs this; Gmail, Drive and Calendar do not. Reported so the
  // distinction is visible rather than inferred.
  adsDeveloperTokenPresent: Boolean(process.env.GOOGLE_ADS_DEVELOPER_TOKEN),
}));

if (process.env.JARVIS_ENCRYPTION_KEY) {
  app.use(
    "/api/v1/google",
    createGoogleAuthRouter(container, {
      connections: new PrismaGoogleConnectionRepository(prisma, EncryptionService.fromEnv()),
      oauthStates: new PrismaOAuthStateRepository(prisma),
      // Phase 2A — /connect and /disconnect are adapters over the command
      // service's commands, so they carry its rate limit, audit and voice rules.
      ...(container.integrationCommands ? { commands: container.integrationCommands } : {}),
      // Phase 2A.1 — the callback's audit rows: attributed to the user the state
      // was created for, counts and codes only.
      audit: container.auditLogger,
      // Connect, reconnect and permission upgrade all land here, so one hook
      // covers every case in which the grant could have changed.
      onConnectionChanged: (userId) =>
        integrationHealth.invalidate(userId, "google", "oauth_connect"),
    })
  );
} else {
  console.log(JSON.stringify({
    level: "info",
    event: "google_routes_disabled",
    reason: "JARVIS_ENCRYPTION_KEY is not set",
  }));
}

// ---------------------------------------------------------------------------
// Sprint 9 hotfix — Socket.IO is authenticated.
//
// Previously every connection was accepted with no identity attached. Reusing
// the SAME TokenService the HTTP middleware uses means one identity model
// across both transports: a socket that cannot prove who it is never reaches a
// handler, and every event is checked against an explicit policy so the
// authorized surface cannot grow by accident.
//
// Tool execution and approval decisions are deliberately NOT reachable here.
// They stay on the HTTP routes, where ToolExecutor, the permission service and
// the approval boundary already live.
// ---------------------------------------------------------------------------
secureSocketServer(io, container.tokenService);
// V3 — realtime host metrics on the SAME authenticated socket. Installed after
// securing it, so the auth middleware and the event allowlist both apply.
installSystemStream(io);
// VO-2 — the Virtual Office's live stream, on the same authenticated socket.
// Installed after securing it too, and it emits only to sockets that asked.
installOfficeStream(io, container.officeEvents);

app.set("io", io);

// ---------------------------------------------------------------------------
// Sprint 9.2 — terminal error handling. MUST stay last: Express picks the 404
// handler for anything no route claimed, and the error handler only for the
// four-argument signature, so both have to sit after every `app.use` above.
//
// With these mounted, Express's own default handler is never reached — which
// matters because it serialises `err.stack` into the response body whenever
// NODE_ENV is not "production", and NODE_ENV defaults to "development" here.
// ---------------------------------------------------------------------------
app.use(notFoundHandler());
app.use(errorHandler());
installProcessErrorHandlers();

// ---------------------------------------------------------------------------
// Graceful shutdown wiring. graceMs comes from the validated config layer
// (JARVIS_SHUTDOWN_GRACE_MS, safe default when absent). beginShutdown() is
// single-flight: a second SIGTERM/SIGINT or duplicate call cannot re-run
// cleanup. process.exit fires only after STOPPED via onStopped.
// ---------------------------------------------------------------------------
/**
 * Scheduler V1 — assigned after `listen`, read here during shutdown.
 *
 * The forward declaration exists because the shutdown controller is built
 * before the port opens while the loop starts after it (a scheduled run
 * reaches real providers, and that must never delay the port). The loop stops
 * its own timer on the lifecycle state change anyway; stopping it explicitly
 * here is what makes the drain WAIT for a sweep that was already running.
 */
let taskSchedulerLoop: TaskSchedulerLoop | null = null;
/** Phase 14 — the memory retention sweep; assigned after `listen`, stopped on shutdown. */
let memoryRetentionSweep: MemoryRetentionScheduler | null = null;
/** UEE-4.2B — the n8n execution sweep; assigned after `listen`, stopped on shutdown. */
let n8nExecutionSweep: N8nExecutionSweepScheduler | null = null;
/** Telegram daily briefing; assigned after `listen` only when switched on, stopped on shutdown. */
let telegramBriefingLoop: TelegramBriefingLoop | null = null;

const jarvisShutdown = createShutdownController({
  lifecycle,
  server: httpServer,
  closeIo: () => io.close(),
  // Sprint 7 — close the shared Chrome, if browsing is switched on at all.
  // S8.4 — and stop every MCP server process, if MCP is switched on at all.
  // S8.7 — and close the n8n MCP session, if that surface is switched on at all.
  releaseExternalResources: async () => {
    await taskSchedulerLoop?.stop();
    await memoryRetentionSweep?.stop();
    await n8nExecutionSweep?.stop();
    await telegramBriefingLoop?.stop();
    await getBrowserRuntime()?.shutdown();
    await Promise.all(getMcpConnections().map((connection) => connection.close()));
    await getN8nMcpConnector()?.close();
  },
  disconnectDatabase: async () => {
    const { prisma } = await import("@jarvis/db");
    await prisma.$disconnect();
  },
  graceMs: env.SHUTDOWN_GRACE_MS,
  // Phase 13 — "shutdown initiated" becomes the event `shutdown_initiated`, and
  // a step that failed is also reported to the error monitor.
  log: (message, meta) => {
    const event = message.replace(/\s+/g, "_");
    const shutdownLog = operationalLog.child("shutdown");
    if (message.endsWith("error")) shutdownLog.error(event, meta);
    else shutdownLog.info(event, meta);
  },
  onError: (error, stage) =>
    errorMonitor.captureException(error, { context: { component: "shutdown", stage } }),
  onStopped: () => process.exit(0),
});

installSignalHandlers(jarvisShutdown.beginShutdown);

httpServer.listen(env.PORT, () => {
  console.log(
    `JARVIS API running on port ${env.PORT} [${env.NODE_ENV}] state=${lifecycle.getState() satisfies LifecycleState}`
  );
  operationalLog.child("startup").info("api_started", {
    port: env.PORT,
    environment: env.NODE_ENV,
    state: lifecycle.getState(),
  });

  // -------------------------------------------------------------------------
  // Phase 11.7B at runtime — the outcome measurement sweep.
  //
  // AFTER listen, never before, for the same reason as the health check:
  // a provider that is slow or unavailable must not delay the port opening.
  //
  // The worker is constructed here, at the composition point, from the same
  // executor every other path goes through (so permission checks, the journal
  // and audit apply) and the outcome repository the routes already use. The
  // scheduler itself is transport only: interval, overlap guard and lifecycle
  // awareness. It is gated on JARVIS_OUTCOME_WORKER_INTERVAL_MS (0 disables;
  // the scheduler logs the disabled state), on by default so the closed
  // learning loop actually runs in any deployment that executes actions.
  // -------------------------------------------------------------------------
  const outcomeIntervalMs = env.OUTCOME_WORKER_INTERVAL_MS;
  if (outcomeIntervalMs > 0) {
    startOutcomeWorkerSweep({
      worker: new OutcomeWorker(container.executor, new PrismaOutcomeRepository(prisma)),
      lifecycle,
      intervalMs: outcomeIntervalMs,
      log: (level, event, meta) => operationalLog.child("outcome-worker")[level](event, meta),
    });
  }

  // -------------------------------------------------------------------------
  // Scheduler V1 at runtime — the loop that makes "at 10 AM" actually happen.
  //
  // AFTER listen, for the same reason as the sweep above: the first tick fires
  // immediately and can execute a tool, and no provider call belongs on the
  // path to opening the port.
  //
  // THE FIRST TICK IS THE RESTART STORY. Due tasks live in the database, never
  // in process memory, so a task that fell due while the process was down is
  // found by that first sweep and run once — the claim clears `scheduledAt`,
  // which is what stops "late" turning into "repeatedly".
  //
  // Gated on JARVIS_TASK_SCHEDULER_INTERVAL_MS; 0 disables scheduled execution
  // and the loop logs that it is off rather than failing silently.
  // -------------------------------------------------------------------------
  taskSchedulerLoop = startTaskSchedulerLoop({
    scheduler: container.taskScheduler,
    lifecycle,
    intervalMs: env.TASK_SCHEDULER_INTERVAL_MS,
    log: (level, event, meta) => operationalLog.child("task-scheduler")[level](event, meta),
  });

  // -------------------------------------------------------------------------
  // Phase 14 at runtime — the memory retention sweep.
  //
  // AFTER listen, like the two loops above. An expired memory is already
  // hidden from recall the moment it expires; this is what eventually deletes
  // the row. Bounded per sweep, never overlapping, stopped when draining
  // begins. Gated on JARVIS_MEMORY_RETENTION_INTERVAL_MS; 0 disables it and
  // the scheduler logs that it is off.
  // -------------------------------------------------------------------------
  memoryRetentionSweep = startMemoryRetentionSweep({
    sweep: container.memoryRetention,
    lifecycle,
    intervalMs: env.MEMORY_RETENTION_INTERVAL_MS,
    log: (level, event, meta) => operationalLog.child("memory-retention")[level](event, meta),
  });

  // -------------------------------------------------------------------------
  // UEE-4.2B — the n8n execution sweep. AFTER listen, like the loops above, and
  // only where n8n is configured. It makes no call to n8n: it ends the wait on a
  // run that never reported back (TIMED_OUT, uncertain) and fails a run that
  // provably was never sent. Bounded per sweep, never overlapping, stopped when
  // draining begins. JARVIS_N8N_SWEEP_INTERVAL_MS; 0 disables it.
  // -------------------------------------------------------------------------
  if (isN8nConfigured()) {
    n8nExecutionSweep = startN8nExecutionSweep({
      sweep: new N8nExecutionSweep({ repo: new PrismaN8nRepository(prisma), auditLogger: container.auditLogger }),
      lifecycle,
      intervalMs: env.N8N_SWEEP_INTERVAL_MS,
      log: (level, event, meta) => operationalLog.child("n8n-execution-sweep")[level](event, meta),
    });
  }

  // -------------------------------------------------------------------------
  // Telegram daily briefing (docs/TELEGRAM.md).
  //
  // OFF unless TELEGRAM_BRIEFING_ENABLED=true AND the bot token, the allowed
  // chat id and the JARVIS user id are present and valid. It only SENDS: no
  // inbound route, webhook or poller is mounted, so it works on a local
  // machine with no public URL. Any configuration problem logs a reason and
  // leaves the API running normally.
  // -------------------------------------------------------------------------
  const briefing = readBriefingSettings();
  if (!briefing.enabled) {
    operationalLog.child("telegram")["info"]("telegram_briefing_disabled", { reason: briefing.reason });
  } else if (!isTelegramConfigured()) {
    operationalLog.child("telegram")["warn"]("telegram_briefing_disabled", {
      reason: "TELEGRAM_BOT_TOKEN or TELEGRAM_ALLOWED_CHAT_ID is not set",
    });
  } else {
    try {
      const sender = createTelegramProvider(createTelegramConfig());
      telegramBriefingLoop = startTelegramBriefingLoop({
        service: new TelegramBriefingService({
          google: container.googleWorkspace,
          sender,
          settings: briefing.settings,
        }),
        settings: briefing.settings,
        lifecycle,
        log: (level, event, meta) => operationalLog.child("telegram")[level](event, meta),
      });
    } catch (err) {
      // createTelegramConfig names the offending field, never its value.
      operationalLog.child("telegram")["warn"]("telegram_briefing_disabled", {
        reason: err instanceof Error ? err.message : "invalid Telegram configuration",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Learn integration health at startup, for users who already have a
  // connection stored.
  //
  // AFTER listen, never before: a provider that is slow or down must not delay
  // the port opening. Health is a thing to know, not a precondition for
  // serving — and a boot that hangs waiting on Google is a worse failure than
  // an unknown status.
  //
  // Scoped to users who actually have a Google connection, so this is one
  // cheap query on a fresh install and does nothing at all when nobody has
  // connected anything.
  // -------------------------------------------------------------------------
  void (async () => {
    if (!process.env.JARVIS_ENCRYPTION_KEY) return;
    try {
      const { prisma: db } = await import("@jarvis/db");
      const rows = await db.googleConnection.findMany({
        where: { revokedAt: null },
        select: { userId: true },
        distinct: ["userId"],
        take: 50,
      });

      for (const row of rows) {
        await integrationHealth.checkAll(row.userId, "startup");
      }

      console.log(JSON.stringify({
        level: "info",
        event: "integration_health_startup",
        usersChecked: rows.length,
      }));
    } catch {
      // Never fatal. Not knowing health at boot is the state this feature
      // improves on, not a reason to fail the process.
      console.log(JSON.stringify({
        level: "warn",
        event: "integration_health_startup",
        completed: false,
      }));
    }
  })();
});

export { app, io };
