import { createHash } from "node:crypto";
import type {
  IOrchestrator,
  OrchestratorConfig,
  JarvisRequest,
  JarvisResponse,
  SessionContext,
  IAgent,
  AgentInput,
  AgentOutput,
  ToolExecutionRequest,
  IToolExecutor,
  AuditLogger,
  ToolExecutionResult,
  ToolExecutionSummary,
  ToolExecutionEntry,
  ToolExecutionStatus,
  IMemoryExtractor,
  IEmbeddingProvider,
  IToolApprovalService,
  MemoryRecallResult,
  MemoryContextConfig,
  ITool,
  IKnowledgeRetriever,
  KnowledgeContextConfig,
  IPermissionChecker,
  RetrievedChunk,
  MemoryRecallPort,
  MemoryLearningControl,
  ToolAccessGate,
  OrchestrationOptions,
  OrchestrationDiagnostics,
} from "@jarvis/core";
import { integrationStateTargetOf, integrationStateUnavailableReason, type IntegrationId } from "@jarvis/core";
import { JarvisError, decideSurface, classifyToolFailures, toClientErrorDetails, rankMemories, scoreMemoryRelevance, isMemoryRecallable, memorySubjectWords, memoryWordMatch, memorySearchText, MEMORY_SIMILARITY_FLOOR } from "@jarvis/core";
// P0 — the bounded turn. The turn has a deadline, the pre-model prelude has a
// shorter one, and the caller may stop the turn with its own signal.
import {
  ChatDeadlineError,
  DEFAULT_CHAT_PRELUDE_TIMEOUT_MS,
  DEFAULT_CHAT_TURN_TIMEOUT_MS,
  raceWithDeadline,
  resolveChatPreludeTimeoutMs,
  resolveChatTurnTimeoutMs,
} from "@jarvis/core";
import { DESKTOP_CHAT_REFUSALS, DESKTOP_CHAT_TOOL_IDS, VOICE_TOOL_REFUSED_CODE, voiceToolRefusal, N8N_TRIGGER_TOOL_ID, N8nApprovalAlreadyWaitingError } from "@jarvis/core";
import type { DesktopChatPort, DesktopChatProposal } from "@jarvis/core";
import type { ExecutionReport, SurfaceDecision, UnifiedExecutionOutcome } from "@jarvis/core";
import type { AgentPolicy, AgentResolution, ISkillContextProvider } from "@jarvis/core";
import { renderSkillContext } from "@jarvis/core";
import { buildExecutionReport, capabilityRefForTool, outcomeFromToolExecution, reconcileToolExecutionSummary } from "@jarvis/core";
import type { AgentRegistry } from "./registry.js";
import { rankAgentCandidates, isAmbiguous, looksLikeBrowsingRequest } from "./agent-router.js";
import { AGENT_IDS, isToolAllowed, resolveAllowedToolId, sanitizeToolName, scopedToolRegistry } from "./agent-policy.js";
import { ToolDescriptionBuilder, ToolPlanValidator, ToolPlanParser } from "./tool-planner.js";
import { classifyWriteIntent } from "./write-intent-gate.js";
import {
  DEFAULT_KNOWLEDGE_BUDGET_CHARS,
  DEFAULT_KNOWLEDGE_MIN_SCORE,
  DEFAULT_MAX_KNOWLEDGE_CHUNKS,
  formatKnowledgeBlock,
  selectKnowledgeChunks,
  shouldRetrieveKnowledge,
} from "./knowledge-context.js";

/**
 * What knowledge retrieval produced for one turn.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS REPLACED A BARE `string`.
 *
 * Knowledge injection used to return the augmented prompt and nothing
 * else, which meant the retrieved passages existed for exactly as long as it
 * took to concatenate them into a string and were then unrecoverable. A
 * Knowledge surface needs the SAME passages as structured rows — document,
 * chunk, page, score — and the only two ways to get them were to parse them
 * back out of the prompt, or to run retrieval a second time. Parsing generated
 * text is brittle; a second retrieval is a second embedding call and a second
 * chance for the two to disagree about what was cited.
 *
 * So the method now returns both. `message` is byte-identical to what it
 * returned before — every existing RAG test pins that string, and they all
 * still pass — and `chunks` is the same array the block was built from, which
 * is what makes a citation on screen provably the passage the model was shown.
 *
 * `outcome` distinguishes the four ways this can produce no passages, because
 * "the retriever is off", "this message was not worth searching for", "nothing
 * matched" and "retrieval threw" are four different things and only the last
 * is a problem.
 * ---------------------------------------------------------------------------
 */
export interface KnowledgeInjection {
  /**
   * What it was applied to, with the knowledge block prepended when there was
   * one. Since P0 that is the turn's context, never the user's message.
   */
  message: string;
  /** The passages the block was built from, in the order they were used. */
  chunks: RetrievedChunk[];
  outcome: "retrieved" | "empty" | "skipped" | "disabled" | "failed";
  /** ISO timestamp of the retrieval, or null when none ran. */
  retrievedAt: string | null;
}

const DEFAULT_MAX_TOOL_EXECUTIONS = 10;
const DEFAULT_MAX_ORCHESTRATION_DEPTH = 5;
const DEFAULT_RELEVANCE_THRESHOLD = MEMORY_SIMILARITY_FLOOR;
const DEFAULT_MAX_MEMORIES = 5;
const DEFAULT_CONTEXT_BUDGET_CHARS = 2000;

/**
 * How long a memory-subsystem health answer is trusted.
 *
 * Short enough that an outage is noticed within a conversational beat, long
 * enough that a burst of turns does not re-probe a remote provider for each
 * one. Failures expire sooner than successes so recovery is picked up quickly.
 */
const MEMORY_AVAILABILITY_TTL_MS = 60_000;
const MEMORY_UNAVAILABILITY_TTL_MS = 10_000;

// ---------------------------------------------------------------------------
// Bounded rejection recovery.
//
// THE DEFECT. A refusal (the write-intent gate, a permission, a switched-off
// tool) is handed back to the model as an ordinary tool result, and a non-empty
// action list always schedules another model turn. A model that ignores the
// refusal and proposes the same call again therefore looped until the fixed
// depth of 5 and the turn ended as an HTTP 500, having executed nothing.
//
// THE RULE. Within ONE request, after a round in which every call was refused:
//   - the model gets at most one more turn;
//   - if that turn proposes only calls already refused with the same effective
//     arguments, nothing is dispatched and the turn ends with a fixed server
//     sentence — the model is not trusted to obey the refusal;
//   - a call that differs materially is a new call and goes through every
//     existing check again; a second all-refused round ends the turn too.
// Nothing here widens a gate: it only stops asking for the same refused thing.
// The memory of what was refused lives in the request and is never kept.
// ---------------------------------------------------------------------------

/** Outcomes that mean "this was not done, and asking again will not change that". */
const REFUSAL_STATUSES: ReadonlySet<ToolExecutionStatus> = new Set<ToolExecutionStatus>([
  "not_requested",
  "clarification_required",
  "permission_denied",
  "unavailable",
]);

function isRefusalStatus(status: ToolExecutionStatus): boolean {
  return REFUSAL_STATUSES.has(status);
}

/** What the person is told when the turn is ended because refusals kept repeating. Fixed, never model text. */
export const REFUSAL_RECOVERY_MESSAGE =
  "I could not carry that out, and nothing was changed. The action I tried was not clearly asked for in your message, is not permitted, or is not available here. " +
  "If you want it done, tell me directly what to do — for example, \"create the campaign workspace named …\" — or ask me a question and I will answer it.";

/** Stable JSON: keys sorted, `undefined` dropped, depth bounded. Never logged. */
function canonicalJson(value: unknown, depth = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (depth >= 8) return '"[deep]"';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const body = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k], depth + 1)}`);
  return `{${body.join(",")}}`;
}

/**
 * Identity of a call for the duration of one request: the tool and its
 * normalized arguments, hashed. The hash is compared in memory and is never
 * written to a log or an audit row, so argument values cannot leave through it.
 */
function callFingerprint(toolId: string, params: Record<string, unknown> | undefined): string {
  return createHash("sha256").update(`${toolId}\n${canonicalJson(params ?? {})}`).digest("hex");
}

/** Parameter NAMES only, and only well-formed ones. Values and odd keys never reach an audit row. */
function safeParameterKeys(params: Record<string, unknown> | undefined): string[] {
  return Object.keys(params ?? {})
    .map((k) => (/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(k) ? k : "(unrecognised)"))
    .filter((k, i, all) => all.indexOf(k) === i)
    .sort()
    .slice(0, 20);
}

/**
 * S7 — an error's machine code, only when it looks like one (e.g. Prisma's
 * "P2010"). Never the message: that can carry query text or connection details.
 */
function safeErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/** P0 — the phases a turn passes through, for a failure's classification. */
type TurnStage = "selection" | "prelude" | "agent" | "tools" | "unknown";

/**
 * P0 — the reason a caller's signal gives, as something throwable.
 *
 * `AbortController.abort()` without an argument reasons a DOMException named
 * "AbortError"; a caller that aborts with its own Error has that instead. Both
 * end the turn; neither is a failure to report.
 */
function abortReason(signal: AbortSignal | undefined): unknown {
  const reason = signal?.reason;
  if (reason !== undefined) return reason;
  const error = new Error("The request was cancelled");
  error.name = "AbortError";
  return error;
}

/** P0 — whether a failure is the caller's own cancellation, not a fault. */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

interface ProposedToolCall {
  toolId: string;
  params: Record<string, unknown>;
}

/** A stable signature over parameters. Used only to compare rounds, never shown. */
function stableSignature(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableSignature).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSignature(obj[key])}`)
    .join(",")}}`;
}

/** The identity of a tool round: same tools, same parameters, same order. */
function toolRoundSignature(actions: readonly ProposedToolCall[]): string {
  return actions.map((a) => `${a.toolId}(${stableSignature(a.params)})`).join("|");
}

export class Orchestrator implements IOrchestrator {
  private readonly maxToolExecutions: number;
  private readonly maxOrchestrationDepth: number;
  /** P0 — how long one turn may take end to end, checked between phases. */
  private readonly turnTimeoutMs: number;
  /** P0 — how much of the turn the pre-model prelude may spend. */
  private readonly preludeTimeoutMs: number;
  /** P0 — where a bounded turn reports what happened to it. */
  private readonly diagnostics: OrchestrationDiagnostics | null;
  private readonly memoryStore: MemoryRecallPort | null;
  private readonly memoryControl: { get(userId: string): Promise<MemoryLearningControl> } | null;
  private readonly memoryExtractor: IMemoryExtractor | null;
  private readonly embeddingProvider: IEmbeddingProvider | null;
  private readonly memoryConfig: Required<MemoryContextConfig>;
  private readonly knowledgeRetriever: IKnowledgeRetriever | null;
  private readonly knowledgeConfig: Required<KnowledgeContextConfig>;
  private readonly toolRegistry: { get(toolId: string): ITool | undefined; getAll(): ITool[] } | null;
  private readonly toolApprovalService: IToolApprovalService | null;
  private readonly permissionChecker: IPermissionChecker | null;
  /** Phase 17 — who may use a tool at all, asked before a pending action exists. */
  private readonly accessGate: ToolAccessGate | null;
  /** Stage 2 — the integration-state gate alone, asked once per integration per turn. */
  private readonly integrationStateGate: ToolAccessGate | null;
  private readonly pendingActionService: import("./pending-action-service.js").PendingActionService | null;
  /** S3 — semantic planning context. Null keeps the prompt exactly as it was. */
  private readonly skillContextProvider: ISkillContextProvider | null;
  /** Phase 15 — tools this server switched off, by registry id, with the reason in a person's words. */
  private readonly switchedOffTools: Readonly<Record<string, string>>;
  /** Phase 19 — why this server cannot open web pages, given only where the Browser Agent is absent. */
  private readonly browsingUnavailableReason: string | null;
  /** Phase 19.7 — holds a desktop proposal to the owner's own words. Absent, every one is refused. */
  private readonly desktopChat: Pick<DesktopChatPort, "propose"> | null;
  private readonly toolDescriptionBuilder: ToolDescriptionBuilder;
  private readonly toolPlanValidator: ToolPlanValidator;
  private readonly toolPlanParser: ToolPlanParser;

  constructor(
    private agentRegistry: AgentRegistry,
    private toolExecutor: IToolExecutor,
    private auditLogger: AuditLogger,
    config: OrchestratorConfig = {}
  ) {
    this.maxToolExecutions = config.maxToolExecutions ?? DEFAULT_MAX_TOOL_EXECUTIONS;
    this.maxOrchestrationDepth = config.maxOrchestrationDepth ?? DEFAULT_MAX_ORCHESTRATION_DEPTH;
    // P0 — a declared-but-unread config key becomes the turn's bound. The
    // resolver keeps an out-of-range value from producing an instant or an
    // infinite deadline; the prelude can never outlast the turn it belongs to.
    this.turnTimeoutMs = resolveChatTurnTimeoutMs(
      config.defaultTimeoutMs ?? DEFAULT_CHAT_TURN_TIMEOUT_MS
    );
    this.preludeTimeoutMs = Math.min(
      this.turnTimeoutMs,
      resolveChatPreludeTimeoutMs(
        config.preludeTimeoutMs ?? DEFAULT_CHAT_PRELUDE_TIMEOUT_MS
      )
    );
    this.diagnostics = config.diagnostics ?? null;
    this.memoryStore = config.memoryStore ?? null;
    this.memoryControl = config.memoryControl ?? null;
    this.memoryExtractor = config.memoryExtractor ?? null;
    this.embeddingProvider = config.embeddingProvider ?? null;
    this.memoryConfig = {
      relevanceThreshold: config.memory?.relevanceThreshold ?? DEFAULT_RELEVANCE_THRESHOLD,
      maxMemories: config.memory?.maxMemories ?? DEFAULT_MAX_MEMORIES,
      contextBudgetChars: config.memory?.contextBudgetChars ?? DEFAULT_CONTEXT_BUDGET_CHARS,
      extractionEnabled: config.memory?.extractionEnabled ?? true,
      extractionExpiryDays: config.memory?.extractionExpiryDays ?? 90,
    };
    this.knowledgeRetriever = config.knowledgeRetriever ?? null;
    this.knowledgeConfig = {
      enabled: config.knowledge?.enabled ?? true,
      maxChunks: config.knowledge?.maxChunks ?? DEFAULT_MAX_KNOWLEDGE_CHUNKS,
      minScore: config.knowledge?.minScore ?? DEFAULT_KNOWLEDGE_MIN_SCORE,
      contextBudgetChars:
        config.knowledge?.contextBudgetChars ?? DEFAULT_KNOWLEDGE_BUDGET_CHARS,
    };
    this.toolRegistry = config.toolRegistry ?? null;
    this.toolApprovalService = config.toolApprovalService ?? null;
    this.permissionChecker = config.permissionChecker ?? null;
    this.accessGate = config.accessGate ?? null;
    this.integrationStateGate = config.integrationStateGate ?? null;
    this.pendingActionService = (config as unknown as { pendingActionService?: import("./pending-action-service.js").PendingActionService }).pendingActionService ?? null;
    this.skillContextProvider = config.skillContext ?? null;
    this.switchedOffTools = { ...(config.switchedOffTools ?? {}) };
    this.browsingUnavailableReason = config.browsingUnavailableReason ?? null;
    this.desktopChat = config.desktopChat ?? null;
    this.toolDescriptionBuilder = new ToolDescriptionBuilder();
    this.toolPlanValidator = new ToolPlanValidator();
    this.toolPlanParser = new ToolPlanParser();
  }

  async process(
    request: JarvisRequest,
    context: SessionContext,
    options: OrchestrationOptions = {}
  ): Promise<JarvisResponse> {
    const traceId = context.traceId;
    const startedAt = new Date();
    const signal = options.signal;
    const deadlineAt = startedAt.getTime() + this.turnTimeoutMs;
    /** P0 — where the turn was when it failed, for its diagnostic line. */
    let stage: TurnStage = "selection";

    try {
      // Phase 19 — a request to open, read or capture a page, on a server with
      // no Browser Agent. The router would skip the missing agent and hand the
      // turn to one with no browser, which could only guess at the page. It is
      // answered here instead, in the server's words: no model, no tool.
      const browsingUnavailable = this.browsingUnavailableAnswer(request);
      if (browsingUnavailable !== null) {
        await this.auditLogger.log({
          userId: context.auth.userId,
          agentId: AGENT_IDS.browser,
          action: "agent.unavailable",
          result: "rejected",
          traceId: context.traceId,
          ipAddress: context.ipAddress,
          metadata: { domain: "browser", reason: "browsing is unavailable on this server" },
        });
        return this.buildSuccessResponse(browsingUnavailable, traceId, context, { unavailable: "browser" });
      }

      const { agent, policy, resolution } = this.selectAgent(request, context);
      context.agentId = agent.id;

      // P0 — selection is cheap, but a turn already stopped must not go on to
      // initialise an agent and retrieve context for an answer nobody waits for.
      this.assertTurnActive(signal, deadlineAt);
      stage = "prelude";
      // Stage 2 — what the user's integration switches take away this turn, read
      // fresh every turn. Before the agent is initialised: an agent preloads
      // account context through a lookup that bypasses the executor's gate.
      const { withheld, reasons: unavailableTools } = await this.resolveWithheldTools(policy, context.auth.userId);
      await this.initializeAgent(agent, context, policy, withheld);

      const agentContext = {
        userId: context.auth.userId,
        conversationId: context.conversationId,
        traceId: context.traceId,
        // Phase 14 — no memory store: an agent gets recalled memory as turn
        // context and reads its user's memories only through `memory.list`.
        // Sprint 6.9 — least privilege. The agent sees only the tools its
        // policy grants, so an agent that looks a tool up directly (the Meta
        // and Google agents both preload account context this way) cannot
        // reach a provider it does not own.
        toolRegistry: this.scopeRegistryForAgent(policy, withheld),
        ...(withheld.size > 0 ? { unavailableTools } : {}),
        auditLogger: this.auditLogger,
      };

      await agent.initialize(agentContext);

      // P0 — the agent is ready; the turn may still have been stopped while
      // initialisation was in flight.
      this.assertTurnActive(signal, deadlineAt);

      if (process.env.NODE_ENV === "development") {
        console.log(JSON.stringify({
          level: "debug",
          event: "agent_resolution",
          conversationId: context.conversationId,
          agentId: agent.id,
          domain: resolution.domain,
          status: resolution.status,
          confidence: resolution.confidence,
          reason: resolution.reason,
          ...(resolution.candidates ? { candidates: resolution.candidates } : {}),
        }));
      }

      // ---------------------------------------------------------------------
      // Memory and knowledge, CONCURRENTLY.
      //
      // Both take the ORIGINAL message as their query — recalled memories are
      // about the user, and folding them into the retrieval vector would pull
      // the search away from what was actually asked — so neither depends on
      // the other's result. Only the final string depends on both. Run in
      // series they cost two sequential embedding calls plus two sequential
      // database round trips in front of every single turn, on the critical
      // path of a person waiting for an answer out loud.
      //
      // The composed context is BYTE-IDENTICAL to what serial execution
      // produced: knowledge block, then memory block.
      // ---------------------------------------------------------------------
      //
      // P0 — EACH RETRIEVAL IS BOUNDED SEPARATELY. The prelude has its own
      // deadline, and a retrieval that runs past it is abandoned while the
      // turn continues with the other two. Removing retrieval to make turns
      // fast is not the goal; bounding it is. What was found is still used,
      // what was not is recorded (`preludeTimedOut`) rather than dropped in
      // silence, and a caller that stopped the turn stops here instead.
      let preludeTimedOut = false;
      const bounded = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
        const outcome = await raceWithDeadline(work, {
          timeoutMs: this.preludeTimeoutMs,
          signal,
        });
        if (outcome.kind === "aborted") throw abortReason(signal);
        if (outcome.kind === "timeout") {
          preludeTimedOut = true;
          return fallback;
        }
        return outcome.value;
      };

      const [memory, knowledgeResult, skillBlock] = await Promise.all([
        bounded(
          this.recallMemoryBlock(request.message, context.auth.userId, context.projectId ?? null),
          { block: "", memoryIds: [] as string[] }
        ),
        bounded(this.retrieveKnowledgeContext(request.message, context.auth.userId), {
          applyTo: (message: string): KnowledgeInjection => ({
            message,
            chunks: [],
            outcome: "failed" as const,
            retrievedAt: null,
          }),
        }),
        bounded(this.buildSkillBlock(context.auth.userId, policy), ""),
      ]);

      if (preludeTimedOut) {
        this.diagnostics?.preludeTimedOut?.({
          traceId,
          ...(context.conversationId ? { conversationId: context.conversationId } : {}),
          timeoutMs: this.preludeTimeoutMs,
        });
      }

      // P0 — the prelude owed the answer its context; the answer itself gets a
      // fresh check, because the bound that just expired may have been the
      // caller's own cancellation.
      this.assertTurnActive(signal, deadlineAt);

      const knowledge = knowledgeResult.applyTo(memory.block);
      // S3 — the skill block is the OUTERMOST prefix, ahead of knowledge and
      // memory. Those two are about this request; this is standing orientation
      // about what works right now, and reads as a preamble to both.
      //
      // P0 — NONE OF THIS IS THE USER'S MESSAGE. The three blocks used to be
      // concatenated in front of it, and a model asked to quote the user's
      // previous message quoted them. They now travel as `turnContext`, which
      // the agent sends as its own system message, and `message` is what the
      // user sent and nothing else. "" when there is nothing to add.
      const turnContext = (skillBlock + knowledge.message).trim();

      if (process.env.NODE_ENV === "development") {
        console.log(JSON.stringify({
          level: "debug",
          event: "context_resolution",
          conversationId: context.conversationId,
          hasHistory: (request.conversationHistory?.length ?? 0) > 0,
          historyLength: request.conversationHistory?.length ?? 0,
          messagePreview: request.message.substring(0, 120),
          agentId: agent.id,
        }));
      }

      let currentInput: AgentInput = {
        message: request.message,
        conversationId: context.conversationId,
        conversationHistory: request.conversationHistory ?? [],
        ...(turnContext ? { turnContext } : {}),
        metadata: request.metadata,
      };

      let allToolResults: ToolExecutionResult[] = [];
      let totalToolExecutions = 0;
      let depth = 0;
      let pendingActionData: Record<string, unknown> | undefined;
      /** The tool rounds already executed. Repeating one with no new outcome ends the turn. */
      const seenToolRounds = new Set<string>();

      // Bounded rejection recovery — see the block above `REFUSAL_STATUSES`.
      // What was refused in THIS request, by call fingerprint. Local to the
      // request: nothing is remembered for the next one.
      const refusedCalls = new Map<string, { status: ToolExecutionStatus; error: string | undefined }>();
      let consecutiveRefusalRounds = 0;
      // Set when the turn must end with the fixed sentence instead of asking the
      // model again. The loop then runs once more WITHOUT a model call, so the
      // normal response path builds the answer and the depth limit is untouched.
      let recoveryStop: AgentOutput | null = null;

      while (depth < this.maxOrchestrationDepth || recoveryStop !== null) {
        // P0 — one checkpoint per model call. A stopped turn stops here rather
        // than asking a model for a word that will be thrown away. A recovery
        // stop makes no model call, so it has nothing to check.
        if (!recoveryStop) {
          stage = "agent";
          this.assertTurnActive(signal, deadlineAt);
        }
        let output: AgentOutput = recoveryStop ?? (await agent.process(currentInput));

        if (!recoveryStop && output.actions && output.actions.length > 0 && refusedCalls.size > 0) {
          // The model was told no and is asking for exactly the same things.
          const allRepeats = output.actions.every((a) =>
            refusedCalls.has(callFingerprint(this.canonicalToolId(a.toolId, policy), a.params))
          );
          if (allRepeats) {
            await this.auditLogger.log({
              userId: context.auth.userId,
              agentId: policy?.agentId ?? context.agentId,
              action: "agent.refusal_recovery_stopped",
              result: "rejected",
              traceId: context.traceId,
              ipAddress: context.ipAddress,
              metadata: { reason: "repeated_refused_call", refusedCalls: refusedCalls.size, rounds: depth + 1, domain: policy?.domain },
            });
            output = { ...output, message: REFUSAL_RECOVERY_MESSAGE, actions: [] };
          }
        }

        if (!output.actions || output.actions.length === 0) {
          const toolSummary = this.buildToolExecutionSummary(allToolResults);
          // UEE-4.1 — one authoritative report, derived from the normalized
          // outcomes before the response shape or the model's prose is chosen.
          const executionReport = toolSummary.total > 0 ? buildExecutionReport(toolSummary) : null;

          if (toolSummary.total > 0 && toolSummary.allFailed) {
            const failedTools = toolSummary.executions
              .filter((e) => !e.success)
              .map((e) => `${e.toolId}: ${e.error ?? e.status}`)
              .join("; ");

            await this.auditRequest(context, "failure", startedAt, `All tool executions failed: ${failedTools}`);

            this.logStructuredToolExecution(context, toolSummary, startedAt);

            // ---------------------------------------------------------------
            // A surface even on the failure path.
            //
            // §32: when a provider cannot answer, say so — do not fall back to
            // silence. Without this, a maps search that failed because the user
            // has not shared their location produced a bare error and no panel,
            // so the one thing that could have told them what to DO about it
            // never appeared.
            // ---------------------------------------------------------------
            const failureSurface = decideSurface({
              message: request.message,
              toolResults: allToolResults,
              activeContextKeys: readActiveContextKeys(request.metadata),
            });
            await this.auditSurfaceDecision(context, failureSurface);

            // -------------------------------------------------------------
            // SAY WHAT ACTUALLY FAILED.
            //
            // This used to return one fixed sentence, "Data retrieval failed.",
            // with the real cause in `details.reason` — which no client reads.
            // A Gmail draft rejected for having no recipient, a Google account
            // that was never connected, and a genuine outage all reached the
            // user as the same four words, none of which say what to do.
            //
            // The fixed sentence was itself a fix for something worse (it used
            // to blame Meta Ads on every path), and the lesson taken then was
            // "say less" when it should have been "classify, then say". The
            // classifier only recognises failures whose remedy is known and
            // refuses to surface anything that does not look like prose
            // written for a person, so an unrecognised failure still collapses
            // to the old generic message rather than leaking a payload.
            // -------------------------------------------------------------
            const classified = classifyToolFailures(
              toolSummary.executions
                .filter((e) => !e.success)
                .map((e) => ({
                  toolId: e.toolId,
                  ...(e.error ? { error: e.error } : {}),
                  ...(e.status ? { status: String(e.status) } : {}),
                }))
            );

            return this.buildErrorResponse(
              new JarvisError(
                "TOOL_EXECUTION_FAILED",
                classified.message,
                {
                  toolExecution: toolSummary,
                  executionReport,
                  reason: failedTools,
                  // The stable code a client may branch on, kept separate from
                  // the prose so the wording can change without breaking it.
                  failureCode: classified.code,
                  actionable: classified.actionable,
                  ...(failureSurface.directive ? { surface: failureSurface.directive } : {}),
                }
              ),
              traceId,
              context
            );
          }

          await this.auditRequest(context, "success", startedAt);

          this.logStructuredToolExecution(context, toolSummary, startedAt);

          if (!signal?.aborted) {
            this.extractMemoryAsync(
              request.message,
              output.message,
              context,
            ).catch(() => {});
          }

          const responseMetadata: Record<string, unknown> = {
            ...output.metadata,
          };
          // UEE-4.1 — the model may return metadata, but it may never supply
          // the execution summary or the report. Both are server-derived, and
          // a turn with no tools has neither.
          delete responseMetadata.toolExecution;
          delete responseMetadata.executionReport;
          // A3 — nor a card: only one the server made may be shown.
          delete responseMetadata.pendingAction;
          if (executionReport) {
            responseMetadata.toolExecution = toolSummary;
            responseMetadata.executionReport = executionReport;
          }
          // S7.2 L5 — the memories this reply was built on, by id, so "that's
          // wrong" can name its target instead of guessing. Never in the prompt.
          if (memory.memoryIds.length > 0) {
            responseMetadata.recalledMemoryIds = memory.memoryIds;
          }
          if (pendingActionData) {
            responseMetadata.pendingAction = pendingActionData;
          }

          // ---------------------------------------------------------------
          // Contextual surface.
          //
          // Decided from the ORIGINAL message and the tool results that
          // actually came back — never from `output.message`, which is the
          // model's prose and is exactly the thing a surface must not be
          // built out of. `decideSurface` returns null far more often than
          // not, and a null is the normal, correct outcome.
          //
          // It rides `metadata` because `pendingAction` already does: the
          // client, the route and the persistence layer all forward this
          // object unchanged, so a surface needs no new transport.
          // ---------------------------------------------------------------
          const surfaceDecision = decideSurface({
            message: request.message,
            toolResults: allToolResults,
            activeContextKeys: readActiveContextKeys(request.metadata),
            // The last few things the USER said, for follow-ups that carry no
            // subject of their own ("Tokyo bhi").
            recentUserMessages: (request.conversationHistory ?? [])
              .filter((m) => m.role === "user")
              .slice(-6)
              .map((m) => m.content),
            // The passages the model was actually shown, so a Knowledge
            // surface cites what was retrieved rather than what was written.
            knowledge: {
              chunks: knowledge.chunks,
              retrievedAt: knowledge.retrievedAt,
              outcome: knowledge.outcome,
            },
          });

          if (surfaceDecision.directive) {
            responseMetadata.surface = surfaceDecision.directive;
          }

          // Audited whichever way it went. "Why did a panel appear" and "why
          // did one NOT appear" are both questions worth being able to answer,
          // and the rationale carries no user data — only the intent label,
          // the confidence and a one-line outcome.
          await this.auditSurfaceDecision(context, surfaceDecision);

          // UEE-4.1 — a model may write the answer only when every execution was
          // confirmed, or when nothing ran (a refusal or a prevented call still
          // needs a human explanation). Pending, uncertain and mixed turns get
          // the server's fixed report, so "completed successfully" can never
          // stand in for a trigger that was only accepted.
          return this.buildSuccessResponse(
            executionReport?.message ?? output.message,
            traceId,
            context,
            responseMetadata
          );
        }

        // No-progress detection. The SAME tools with the SAME parameters are
        // not a new attempt at the objective: if the model proposes them again,
        // stop before executing them and say the turn was not verified. Nothing
        // is retried and the depth cap is untouched.
        const roundSignature = toolRoundSignature(output.actions);
        if (seenToolRounds.has(roundSignature)) {
          return await this.finishIncompleteTurn(
            "NO_PROGRESS",
            traceId,
            context,
            startedAt,
            allToolResults,
            { repeatedToolCount: output.actions.length, completedToolCount: totalToolExecutions }
          );
        }
        seenToolRounds.add(roundSignature);

        // A call refused earlier in this request, with the same effective
        // arguments, is answered with that refusal and NOT sent through the
        // gates again. Every other call in the round — including one that
        // merely sits beside a repeat — is dispatched exactly as before.
        const proposed = output.actions;
        const fingerprints = proposed.map((a) => callFingerprint(this.canonicalToolId(a.toolId, policy), a.params));
        const freshIndexes = proposed.map((_, i) => i).filter((i) => !refusedCalls.has(fingerprints[i]!));
        const freshActions = freshIndexes.map((i) => proposed[i]!);

        if (totalToolExecutions + freshActions.length > this.maxToolExecutions) {
          throw new JarvisError(
            "INTERNAL_ERROR",
            "Tool execution limit exceeded",
            { maxToolExecutions: this.maxToolExecutions, requested: freshActions.length }
          );
        }

        // P0 — one checkpoint per tool round, before anything leaves the
        // process. A stopped turn never starts an external write it would then
        // have to explain.
        stage = "tools";
        this.assertTurnActive(signal, deadlineAt);
        const executed =
          freshActions.length > 0
            ? await this.executeTools(freshActions, context, policy, request.message)
            : { results: [] as ToolExecutionResult[], pendingAction: undefined, dispatched: [] as boolean[] };
        const pendingAction = executed.pendingAction;

        // Back into the model's own order, which is the order its call ids
        // appear in. A repeat gets its recorded refusal; nothing is run for it.
        const toolResults: ToolExecutionResult[] = [];
        for (let i = 0; i < proposed.length; i++) {
          const freshAt = freshIndexes.indexOf(i);
          if (freshAt >= 0) {
            toolResults.push(executed.results[freshAt]!);
            continue;
          }
          const earlier = refusedCalls.get(fingerprints[i]!)!;
          const now = new Date();
          toolResults.push({
            executionId: crypto.randomUUID(),
            toolId: proposed[i]!.toolId,
            toolCallId: proposed[i]!.toolCallId,
            status: earlier.status,
            ...(earlier.error ? { error: earlier.error } : {}),
            startedAt: now,
            completedAt: now,
            durationMs: 0,
          });
          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            toolId: proposed[i]!.toolId,
            action: "agent.tool_refusal_repeated",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: { status: earlier.status, parameterKeys: safeParameterKeys(proposed[i]!.params), domain: policy?.domain, stepIndex: i },
          });
        }

        // Remember what was refused this time.
        freshIndexes.forEach((original, k) => {
          const r = executed.results[k];
          if (r && isRefusalStatus(r.status)) {
            refusedCalls.set(fingerprints[original]!, { status: r.status, error: r.error });
          }
        });

        allToolResults.push(...toolResults);
        if (pendingAction) {
          pendingActionData = pendingAction;
        }

        // The execution budget is for work that was DISPATCHED. A call the
        // orchestrator refused before the executor ran nothing and spent nothing;
        // a call that reached the executor, or that created a pending action or
        // an approval, counts exactly as it always did.
        totalToolExecutions += executed.results.filter((r, k) => executed.dispatched[k] === true || !isRefusalStatus(r.status)).length;

        // Progress check: a round in which EVERY call was refused is not progress.
        const everyCallRefused = toolResults.length > 0 && toolResults.every((r) => isRefusalStatus(r.status));
        consecutiveRefusalRounds = everyCallRefused ? consecutiveRefusalRounds + 1 : 0;
        if (consecutiveRefusalRounds >= 2) {
          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            action: "agent.refusal_recovery_stopped",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: { reason: "consecutive_refusal_rounds", refusedCalls: refusedCalls.size, rounds: depth + 1, domain: policy?.domain },
          });
          recoveryStop = { ...output, message: REFUSAL_RECOVERY_MESSAGE, actions: [] };
        }

        if (process.env.NODE_ENV === "development") {
          console.log(JSON.stringify({
            level: "debug",
            event: "tool_execution_round",
            conversationId: context.conversationId,
            depth: depth + 1,
            toolsCalled: output.actions.map((a) => a.toolId),
            results: toolResults.map((r) => ({
              toolId: r.toolId,
              status: r.status,
              hasApprovalId: !!r.approvalId,
            })),
          }));
        }

        currentInput = {
          message: output.message,
          conversationId: context.conversationId,
          conversationHistory: request.conversationHistory ?? [],
          ...(turnContext ? { turnContext } : {}),
          metadata: {
            ...request.metadata,
            toolResults,
            depth: depth + 1,
          },
        };

        depth++;
      }

      // The fifth round ended without an answer. Say so; never turn a bounded
      // turn into a bare error or let a model's earlier words imply completion.
      return await this.finishIncompleteTurn(
        "DEPTH_LIMIT",
        traceId,
        context,
        startedAt,
        allToolResults,
        { maxDepth: this.maxOrchestrationDepth, completedToolCount: totalToolExecutions }
      );
    } catch (error) {
      // P0 — the caller stopped the turn. It asked for no answer, so there is
      // no failure to record and no response to manufacture. The rejection
      // propagates to the caller's own deadline race, which is already
      // decided and observes it.
      if (isAbortError(error)) {
        throw error;
      }

      // P0 — one diagnostic wherever a turn failed, correlated by the trace id
      // the chat route already minted. Identifiers and stable classifications
      // only: never the message, the prompt, a parameter or a credential.
      this.diagnostics?.turnFailed?.({
        traceId,
        ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        ...(context.agentId ? { agentId: context.agentId } : {}),
        stage,
        errorClass:
          error instanceof JarvisError
            ? error.code
            : (safeErrorCode(error) ?? "unexpected"),
        ...(error instanceof Error ? { errorName: error.name } : {}),
        aborted: false,
      });

      if (error instanceof JarvisError) {
        await this.auditRequest(context, "failure", startedAt, error.message);
        return this.buildErrorResponse(error, traceId, context);
      }

      const message = error instanceof Error ? error.message : "Unexpected error";
      await this.auditRequest(context, "failure", startedAt, message);
      return this.buildErrorResponse(
        new JarvisError("INTERNAL_ERROR", "Internal processing error"),
        traceId,
        context
      );
    }
  }

  /**
   * P0 — the checkpoint every phase passes through.
   *
   * A promise cannot be cancelled from outside, so a turn stops at its next
   * checkpoint: after selection, after initialisation, after the prelude,
   * before each model call and before each tool round. That is what makes a
   * deadline or a cancellation END the work instead of merely ending the wait
   * for it. Work already inside a provider call when the signal fires finishes;
   * its result is discarded (see `OrchestrationOptions`).
   */
  private assertTurnActive(signal: AbortSignal | undefined, deadlineAt: number): void {
    if (signal?.aborted) throw abortReason(signal);
    if (Date.now() >= deadlineAt) throw new ChatDeadlineError(this.turnTimeoutMs);
  }

  // -----------------------------------------------------------------------
  // Memory recall + context injection
  // -----------------------------------------------------------------------

  /**
   * Whether memory can be used, without paying for the answer every turn.
   *
   * `memoryStore.isAvailable()` is not a local check: it probes the embedding
   * provider, which for OpenAI is a live `GET /v1/models` over the network.
   * Measured from this deployment, that call costs ~1.3 seconds — and the
   * orchestrator was making it TWICE per turn, once here and once again inside
   * `recallMemories`, for ~2.7 seconds of dead time in front of every answer,
   * spoken or typed. That was the largest single component of chat latency.
   *
   * A health answer is not stale after one second, so it is cached briefly.
   * Positives are held longer than negatives: a system that has just come back
   * should be used again promptly, whereas one that was fine a moment ago
   * almost certainly still is — and if it is not, every path below this is
   * fail-open and the turn proceeds without memory rather than breaking.
   */
  private memoryAvailability: { value: boolean; until: number } | null = null;

  private async isMemoryAvailable(): Promise<boolean> {
    if (!this.memoryStore) return false;

    const now = Date.now();
    if (this.memoryAvailability && now < this.memoryAvailability.until) {
      return this.memoryAvailability.value;
    }

    try {
      const value = await this.memoryStore.isAvailable();
      this.memoryAvailability = {
        value,
        until: now + (value ? MEMORY_AVAILABILITY_TTL_MS : MEMORY_UNAVAILABILITY_TTL_MS),
      };
      return value;
    } catch {
      this.memoryAvailability = { value: false, until: now + MEMORY_UNAVAILABILITY_TTL_MS };
      return false;
    }
  }

  /**
   * The `<user_memories>` block for this message, or "" when nothing was recalled.
   *
   * Phase 14 — `projectId` is the project of this turn's conversation, read by
   * the chat route from the conversation row. Personal memories are recalled
   * in every conversation; a project's memories only in that project's.
   */
  private async recallMemoryBlock(
    userMessage: string,
    userId: string,
    projectId: string | null = null,
  ): Promise<{ block: string; memoryIds: string[] }> {
    const none = { block: "", memoryIds: [] };
    if (!this.memoryStore) return none;

    try {
      const isAvailable = await this.isMemoryAvailable();
      if (!isAvailable) return none;

      // The recall and the user's controls, together: neither waits for the other.
      const [recalled, vetoed] = await Promise.all([
        this.recallMemories(userMessage, userId, projectId),
        this.vetoedSources(userId),
      ]);
      // Phase 14 — controls that cannot be read recall nothing (fail closed).
      if (vetoed === null) return none;
      // A memory learned from a message the user said not to learn from is
      // not used, even before they confirm forgetting it.
      const memories = recalled.filter((r) => !r.memory.sourceMessageId || !vetoed.has(r.memory.sourceMessageId));
      if (memories.length === 0) return none;

      const block = this.formatMemoryBlock(memories);
      return { block: block.text, memoryIds: block.ids };
    } catch {
      return none;
    }
  }

  /** The source messages the user vetoed; an empty set without controls; null when they cannot be read. */
  private async vetoedSources(userId: string): Promise<ReadonlySet<string> | null> {
    if (!this.memoryControl) return new Set();
    try {
      return new Set((await this.memoryControl.get(userId)).vetoedSourceMessageIds);
    } catch {
      console.log(JSON.stringify({ level: "warn", event: "memory_recall_blocked", reason: "CONTROLS_UNREADABLE" }));
      return null;
    }
  }

  private async recallMemories(
    userMessage: string,
    userId: string,
    projectId: string | null = null,
  ): Promise<MemoryRecallResult[]> {
    if (!this.memoryStore) return [];
    const query = memorySearchText(userMessage);

    try {
      const isAvailable = await this.isMemoryAvailable();
      if (!isAvailable) return [];

      const queryEmbedding = await this.getQueryEmbedding(query);
      if (queryEmbedding && queryEmbedding.length > 0) {
        try {
          // Phase 14 — the store returns its results already ranked by the
          // one relevance score (core, memory-relevance.ts).
          const results = await this.memoryStore.recall({
            userId,
            query,
            embedding: queryEmbedding,
            limit: this.memoryConfig.maxMemories,
            // S7 — the relevance threshold is a SIMILARITY floor, the same one
            // the fallback below applies. It is not an importance floor.
            minSimilarity: this.memoryConfig.relevanceThreshold,
            projectId,
          });
          if (results && results.length > 0) {
            return results;
          }
        } catch (error) {
          // Fall through to manual list-and-loop logic on DB recall failure —
          // logged rather than silently swallowed, like knowledge retrieval, so
          // a persistently failing vector path is visible. Only safe, structured
          // fields: the error's message can carry query text or connection
          // details, so it is never logged or shown to the user.
          console.log(JSON.stringify({
            level: "warn",
            event: "memory_recall_failed",
            userId,
            stage: "vector_recall",
            fallback: "recent_memory_scan",
            errorName: error instanceof Error ? error.name : typeof error,
            ...(safeErrorCode(error) ? { errorCode: safeErrorCode(error) } : {}),
          }));
        }
      }

      // The fallback: the newest 50, in the same scope, scored the same way.
      // It is what still serves rows that have an embedding only in metadata.
      const listResult = await this.memoryStore.list({
        userId,
        limit: 50,
        includeExpired: false,
        scope: { kind: "VISIBLE_IN", projectId },
      });

      if (listResult.memories.length === 0) return [];

      const now = new Date();
      const subjectWords = memorySubjectWords(query);
      const results: MemoryRecallResult[] = [];
      for (const memory of listResult.memories) {
        const embedding = (memory.metadata?.embedding as number[]) ?? null;
        if (!embedding || embedding.length === 0) continue;

        if (!queryEmbedding) continue;

        // A store that ignored the scope must still never leak a project's memory.
        if (memory.projectId && memory.projectId !== projectId) continue;

        let dot = 0;
        for (let i = 0; i < Math.min(queryEmbedding.length, embedding.length); i++) {
          dot += queryEmbedding[i] * embedding[i];
        }

        const wordMatch = memoryWordMatch(subjectWords, memory.content);
        if (isMemoryRecallable(dot, wordMatch, this.memoryConfig.relevanceThreshold)) {
          results.push(scoreMemoryRelevance(memory, dot, now, undefined, wordMatch));
        }
      }

      return rankMemories(results, this.memoryConfig.maxMemories);
    } catch {
      return [];
    }
  }

  private async getQueryEmbedding(query: string): Promise<number[] | null> {
    if (!this.embeddingProvider) return null;
    try {
      const result = await this.embeddingProvider.embed({ input: query });
      return result.embeddings[0] ?? null;
    } catch {
      return null;
    }
  }

  private formatMemoryBlock(
    memories:   MemoryRecallResult[],
  ): { text: string; ids: string[] } {
    const lines: string[] = ["<user_memories>"];
    const ids: string[] = [];
    let totalChars = 0;

    for (const item of memories) {
      const m = item.memory;
      const line = `[${m.type}] ${m.content}`;
      if (totalChars + line.length > this.memoryConfig.contextBudgetChars) break;
      lines.push(line);
      ids.push(m.id);
      totalChars += line.length;
    }

    lines.push("</user_memories>");
    return { text: lines.join("\n"), ids };
  }


  // -----------------------------------------------------------------------
  // Sprint 3.7 — Knowledge (RAG) retrieval + context injection
  // -----------------------------------------------------------------------

  /**
   * Prepends a knowledge block when the user's own documents have something
   * relevant to say about the request.
   *
   * Fail-open throughout, exactly like memory injection: a retriever that is
   * absent, a query that is not worth retrieving, an empty result, a provider
   * outage or a database error all return the message untouched. Knowledge is
   * an enhancement, and no failure in it may take down a conversation that
   * would otherwise have worked.
   *
   * @param message  the context to prepend onto — the memory block, or ""
   * @param query    the original user text, used as the retrieval query
   */
  /**
   * Retrieval, separated from the string it will eventually be prepended to.
   *
   * The split exists so retrieval can run CONCURRENTLY with memory recall: the
   * search depends only on the user's original words, while the composition
   * depends on both. `applyTo` is pure and synchronous, so the prompt is built
   * the moment both halves are in hand — and built in the same order as before,
   * which is what keeps the prompt byte-identical.
   */
  /**
   * The skill block for this turn, or "" — Skill System V1, S3.
   *
   * SEMANTIC CONTEXT ONLY. What comes back is prose for the turn's context
   * message — never the user's own. It does not touch `providerTools`, which
   * the agent still receives in full,
   * and it is not consulted by `executeTools`, which re-checks every call
   * against `policy.allowedTools` regardless of what this said. A skill named
   * here is not thereby authorized; a tool absent from here is not thereby
   * forbidden.
   *
   * NO POLICY, NO CONTEXT. Without a policy there is no allowlist to intersect
   * against, so there is no way to promise the agent can reach what the block
   * would describe. Silence is the honest answer, and it is also what the
   * Sprint 1-5 registries (which carry no policies) already get.
   *
   * FAILURE IS NOT THE USER'S PROBLEM. A capability report needs live
   * integration state, which can be slow or down. Every failure mode returns
   * "" and the turn proceeds exactly as it does today; none of them aborts a
   * conversation over missing ORIENTATION.
   */
  private async buildSkillBlock(
    userId: string,
    policy: AgentPolicy | undefined
  ): Promise<string> {
    if (!this.skillContextProvider || !policy) return "";

    const startedAt = Date.now();
    try {
      const contexts = await this.skillContextProvider.forAgent(
        userId,
        new Set(policy.allowedTools)
      );
      const block = renderSkillContext(contexts);

      // Logged because this is the one place S3 adds work to the critical
      // path of every turn. A regression here is a regression everyone feels,
      // and it should be visible before it is felt.
      if (process.env.NODE_ENV === "development") {
        console.log(JSON.stringify({
          level: "debug",
          event: "skill_context_built",
          agentId: policy.agentId,
          skills: contexts.length,
          durationMs: Date.now() - startedAt,
        }));
      }

      return block ? block + "\n\n" : "";
    } catch (error) {
      console.log(JSON.stringify({
        level: "warn",
        event: "skill_context_failed",
        agentId: policy.agentId,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      }));
      return "";
    }
  }

  private async retrieveKnowledgeContext(
    query: string,
    userId: string,
  ): Promise<{ applyTo: (message: string) => KnowledgeInjection }> {
    /** The unchanged-prompt outcome, in every shape it can occur. */
    const untouched = (why: KnowledgeInjection["outcome"]) => ({
      applyTo: (message: string): KnowledgeInjection => ({
        message,
        chunks: [],
        outcome: why,
        retrievedAt: null,
      }),
    });

    if (!this.knowledgeRetriever || !this.knowledgeConfig.enabled) return untouched("disabled");

    // Cheap gate first: acknowledgements and greetings carry nothing to search
    // for, and skipping them avoids an embedding call per confirmation turn.
    if (!shouldRetrieveKnowledge(query)) return untouched("skipped");

    try {
      const result = await this.knowledgeRetriever.retrieve(userId, query, {
        topK: this.knowledgeConfig.maxChunks,
        similarityThreshold: this.knowledgeConfig.minScore,
      });

      const selected = selectKnowledgeChunks(
        result?.results ?? [],
        this.knowledgeConfig.minScore,
        this.knowledgeConfig.maxChunks,
      );

      // Nothing relevant: leave the prompt alone rather than inject an empty
      // block. An empty block invites the model to explain an absence it was
      // never asked about.
      if (selected.length === 0) return untouched("empty");

      const block = formatKnowledgeBlock(
        selected,
        this.knowledgeConfig.contextBudgetChars,
      );
      if (!block) return untouched("empty");

      const retrievedAt = new Date().toISOString();
      return {
        applyTo: (message: string): KnowledgeInjection => ({
          // BYTE-IDENTICAL to what this method returned before it was given a
          // typed contract. The prompt is the thing every existing RAG test
          // pins, and the structured evidence beside it must cost the answer
          // nothing.
          message: block + "\n\n" + message,
          chunks: selected,
          outcome: "retrieved",
          retrievedAt,
        }),
      };
    } catch (error) {
      // Logged rather than silently swallowed: a persistently failing retriever
      // should be visible in the logs even though it never breaks a request.
      console.log(JSON.stringify({
        level: "warn",
        event: "knowledge_retrieval_failed",
        userId,
        error: error instanceof Error ? error.message : String(error),
      }));
      return untouched("failed");
    }
  }

  // -----------------------------------------------------------------------
  // Async memory extraction
  // -----------------------------------------------------------------------

  private async extractMemoryAsync(
    userMessage: string,
    assistantMessage: string,
    context: SessionContext,
  ): Promise<void> {
    if (!this.memoryExtractor || !this.memoryConfig.extractionEnabled) return;

    try {
      const isAvailable = await this.memoryExtractor.isAvailable();
      if (!isAvailable) return;

      await this.memoryExtractor.extract({
        userId: context.auth.userId,
        messages: [
          // S7.2 L2 — the user's message carries its saved id and this turn's
          // trace, so a memory can point at it. JARVIS's reply is context
          // only: role and content, no id, never a source.
          {
            role: "user",
            content: userMessage,
            ...(context.userMessageId ? { messageId: context.userMessageId } : {}),
            traceId: context.traceId,
          },
          { role: "assistant", content: assistantMessage },
        ],
        conversationId: context.conversationId,
        expiryDays: this.memoryConfig.extractionExpiryDays,
        // Phase 14 — what this turn teaches belongs to its conversation's project.
        ...(context.projectId ? { projectId: context.projectId } : {}),
      });
    } catch {
      // Extraction failure must not affect the response
    }
  }

  // -----------------------------------------------------------------------
  // Existing methods (unchanged)
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // Sprint 6.8 — server-controlled agent resolution
  // -----------------------------------------------------------------------

  /**
   * Chooses the agent for this request. The decision is the server's.
   *
   * A client MAY name an agent, but the name is treated as a request and not
   * as an instruction: the agent must exist, be healthy, be marked
   * `clientSelectable`, and the caller's role must clear the agent's permission
   * floor. That matters more after Sprint 6 than it did before, because the
   * agent choice now selects a TOOL ALLOWLIST — without these checks, naming an
   * agent would be a way to pick your own privileges.
   *
   * Otherwise the deterministic router ranks candidates and the first one that
   * is registered, healthy and permitted wins. Ranked candidates rather than a
   * single answer is what lets a deployment with WhatsApp or n8n unconfigured
   * fall through to the general assistant instead of failing.
   */
  /**
   * Phase 19 — the sentence for a browsing request this server cannot serve,
   * or null to route the turn as usual.
   *
   * Only when all of these hold:
   * - the composition root said why browsing is unavailable;
   * - the client named no agent (a named agent is the client's choice);
   * - no Browser Agent is registered;
   * - the message asks for a page (`looksLikeBrowsingRequest`);
   * - the router ranks the Browser Agent first. "Check the SEO of https://…"
   *   is marketing's, and still reaches marketing.
   */
  private browsingUnavailableAnswer(request: JarvisRequest): string | null {
    if (this.browsingUnavailableReason === null || request.agentId) return null;
    if (this.agentRegistry.get(AGENT_IDS.browser)) return null;
    const message = request.message ?? "";
    if (!looksLikeBrowsingRequest(message)) return null;
    const first = rankAgentCandidates(message, request.conversationHistory)[0];
    return first?.agentId === AGENT_IDS.browser ? this.browsingUnavailableReason : null;
  }

  private selectAgent(
    request: JarvisRequest,
    context: SessionContext
  ): { agent: IAgent; policy: AgentPolicy | undefined; resolution: AgentResolution } {
    const requestedId = request.agentId;

    if (requestedId) {
      const agent = this.agentRegistry.get(requestedId);
      if (!agent) {
        throw new JarvisError("AGENT_NOT_FOUND", `Agent not found: ${requestedId}`);
      }
      if (agent.getStatus() === "disabled") {
        throw new JarvisError("AGENT_ERROR", `Agent is disabled: ${requestedId}`);
      }
      if (agent.getStatus() === "error") {
        throw new JarvisError("AGENT_ERROR", `Agent is in error state: ${requestedId}`);
      }

      const policy = this.agentRegistry.getPolicy(requestedId);

      if (policy && !policy.clientSelectable) {
        throw new JarvisError(
          "AUTHORIZATION_FAILED",
          `Agent "${requestedId}" cannot be selected directly`
        );
      }

      if (policy && !this.isRolePermitted(policy, context)) {
        throw new JarvisError(
          "AUTHORIZATION_FAILED",
          `Your role is not permitted to use agent "${requestedId}"`
        );
      }

      return {
        agent,
        policy,
        resolution: {
          status: "resolved",
          agentId: agent.id,
          domain: policy?.domain,
          confidence: 1,
          reason: "explicitly requested by client and permitted by policy",
        },
      };
    }

    const candidates = rankAgentCandidates(
      request.message ?? "",
      request.conversationHistory
    );
    const ambiguous = isAmbiguous(candidates);

    for (const candidate of candidates) {
      const agent = this.agentRegistry.get(candidate.agentId);
      if (!agent) continue;

      const status = agent.getStatus();
      if (status === "disabled" || status === "error") continue;

      const policy = this.agentRegistry.getPolicy(candidate.agentId);
      // A role that cannot use this agent is not an error — the next candidate,
      // and ultimately the general assistant, is the right destination.
      if (policy && !this.isRolePermitted(policy, context)) continue;

      return {
        agent,
        policy,
        resolution: {
          status: ambiguous ? "ambiguous" : "resolved",
          agentId: agent.id,
          domain: candidate.domain,
          confidence: candidate.confidence,
          reason: candidate.reason,
          ...(ambiguous
            ? {
                candidates: candidates
                  .filter((c) => c.domain !== "general")
                  .map((c) => c.agentId),
              }
            : {}),
        },
      };
    }

    // R-30 — the router named agents that ARE registered, and none of them can
    // serve this request (the general assistant is always among them). Taking
    // whichever other agent happens to be ready here answered plain requests
    // with the Meta Ads agent, its prompt and its tools, and told nobody.
    if (candidates.some((candidate) => this.agentRegistry.get(candidate.agentId))) {
      throw new JarvisError("AGENT_ERROR", "No available agents");
    }

    // Nothing the router named is registered. This is the Sprint 1-5 path and
    // the path any registry built without the standard agent ids takes.
    const available = this.agentRegistry
      .getAll()
      .find((a) => a.getStatus() === "ready" || a.getStatus() === "idle");
    if (!available) {
      throw new JarvisError("AGENT_ERROR", "No available agents");
    }

    return {
      agent: available,
      policy: this.agentRegistry.getPolicy(available.id),
      resolution: {
        status: "resolved",
        agentId: available.id,
        confidence: 0.1,
        reason: "no routed agent was registered; first available agent used",
      },
    };
  }

  /**
   * Whether the caller's role clears the agent's permission floor.
   *
   * Reuses the tool permission model rather than inventing a second one: an
   * agent requiring `execute` is asking for exactly the permission its tools
   * would demand, so an agent can never be a way around what a role may reach.
   * With no permission checker wired the check is skipped — the tool layer
   * still performs its own, so this is a narrowing gate, never the only one.
   */
  private isRolePermitted(policy: AgentPolicy, context: SessionContext): boolean {
    if (!this.permissionChecker) return true;
    return policy.requiredPermissions.every((perm) =>
      this.permissionChecker!.hasPermission(context.auth.role, "tools", perm)
    );
  }

  /** The tool view an agent is given, narrowed to its policy and, this turn, to what its user's integration switches allow. */
  private scopeRegistryForAgent(
    policy: AgentPolicy | undefined,
    withheld?: ReadonlySet<string>
  ): {
    get(toolId: string): ITool | undefined;
    getAll(): ITool[];
  } {
    const base = this.toolRegistry ?? {
      get: () => undefined,
      getAll: () => [],
    };
    if (!policy) return base;
    return scopedToolRegistry(base, policy.allowedTools, withheld);
  }

  /**
   * Integration Reliability Stage 2 — which of this agent's tools the user's
   * integration switches take away THIS TURN.
   *
   * The Meta Ads and Google Ads agents look a few tools up in their registry
   * view and run them past `ToolExecutor` to preload account context, so the
   * executor's gate never sees those calls. Withholding the tool from the view
   * is what keeps them from reaching a provider: `get` answers undefined and the
   * agent says why (`unavailableTools`) instead of calling anything. No call is
   * added here — this only asks the state gate.
   *
   * - One question per integration, not per tool: the answer is the user's
   *   switch for that integration, the same for every tool on it.
   * - Computed fresh every turn and never remembered, so switching an
   *   integration back on takes effect on the next turn.
   * - Fails closed: a gate that throws withholds the integration's tools.
   * - Only STATE refusals withhold. This asks the state gate alone, so a role
   *   or ownership refusal can never remove a tool from an agent's view.
   */
  private async resolveWithheldTools(
    policy: AgentPolicy | undefined,
    userId: string
  ): Promise<{ withheld: Set<string>; reasons: Record<string, string> }> {
    const withheld = new Set<string>();
    const reasons: Record<string, string> = {};
    if (!policy || !this.integrationStateGate) return { withheld, reasons };

    const byIntegration = new Map<IntegrationId, string[]>();
    for (const toolId of policy.allowedTools) {
      const integration = integrationStateTargetOf(toolId);
      if (!integration) continue;
      byIntegration.set(integration, [...(byIntegration.get(integration) ?? []), toolId]);
    }

    const gate = this.integrationStateGate;
    // The questions are independent (one small read each), so they are asked together.
    const answers = await Promise.all(
      [...byIntegration].map(async ([integration, toolIds]) => {
        try {
          const answer = await gate.check({ toolId: toolIds[0]!, userId });
          return { toolIds, reason: answer.allowed ? null : answer.reason };
        } catch {
          return { toolIds, reason: integrationStateUnavailableReason(integration) };
        }
      })
    );
    for (const { toolIds, reason } of answers) {
      if (reason === null) continue;
      for (const toolId of toolIds) {
        withheld.add(toolId);
        reasons[toolId] = reason;
      }
    }
    return { withheld, reasons };
  }

  private async initializeAgent(
    agent: IAgent,
    context: SessionContext,
    policy: AgentPolicy | undefined,
    withheld?: ReadonlySet<string>
  ): Promise<void> {
    if (agent.getStatus() === "idle") {
      await agent.initialize({
        userId: context.auth.userId,
        conversationId: context.conversationId,
        traceId: context.traceId,
        toolRegistry: this.scopeRegistryForAgent(policy, withheld),
        auditLogger: this.auditLogger,
      });
    }
  }

  private async executeTools(
    actions: Array<{ toolId: string; toolCallId?: string; params: Record<string, unknown> }>,
    context: SessionContext,
    policy: AgentPolicy | undefined,
    /**
     * The ORIGINAL user turn, verbatim. Used by the write-intent gate, which
     * must judge the message the user actually sent — never the context the
     * server gathered for the turn and never text the model generated mid-turn.
     */
    userMessage: string
  ): Promise<{ results: ToolExecutionResult[]; pendingAction?: Record<string, unknown> | undefined; dispatched: boolean[] }> {
    const results: ToolExecutionResult[] = [];
    /** Per action: did it reach `ToolExecutor`? Everything refused earlier did not. */
    const dispatched: boolean[] = new Array<boolean>(actions.length).fill(false);
    const executionId = crypto.randomUUID();
    let capturedPendingAction: Record<string, unknown> | undefined;

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      const stepStartedAt = new Date();

      // ---------------------------------------------------------------------
      // Sprint 6.10 — allowlist gate.
      //
      // FIRST, before the pending-action branch, before the approval check and
      // before the executor. A tool outside the agent's policy is not "an
      // action awaiting approval" — it is an action this agent may never take,
      // and creating an approval for it would put a request in front of a human
      // that should never have been asked. Denials are audited so an agent
      // repeatedly reaching outside its policy is visible.
      //
      // The policy is read from the REGISTRY, never from `agent.tools`: the
      // instance is ordinary code and could report anything.
      // ---------------------------------------------------------------------
      if (policy && !isToolAllowed(action.toolId, policy.allowedTools)) {
        const reason = `Agent "${policy.agentId}" is not authorized to use tool "${action.toolId}" — that tool is not one this assistant has, so nothing was done. This is not a limit on the user's own permissions.`;

        results.push({
          executionId,
          toolId: action.toolId,
          toolCallId: action.toolCallId,
          status: "permission_denied",
          error: reason,
          startedAt: stepStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - stepStartedAt.getTime(),
        });

        await this.auditLogger.log({
          userId: context.auth.userId,
          agentId: policy.agentId,
          toolId: action.toolId,
          action: "agent.tool_denied",
          result: "rejected",
          traceId: context.traceId,
          ipAddress: context.ipAddress,
          metadata: {
            reason,
            domain: policy.domain,
            executionId,
            stepIndex: i,
          },
        });

        continue;
      }

      // Both spellings of a tool name reach the same registry id, so the rest
      // of the loop works on the canonical one.
      if (policy) {
        const canonical = resolveAllowedToolId(action.toolId, policy.allowedTools);
        if (canonical) action.toolId = canonical;
      }

      // Check if this is a write tool that needs pending-action flow
      const tool = this.toolRegistry?.get(action.toolId);
      const needsConfirmation = tool?.requiresApproval === true;

      // ---------------------------------------------------------------------
      // Phase 15 — a tool this server has switched off.
      //
      // The agent's policy allows it, so the allowlist gate above let it
      // through; the server did not register it, so there is nothing to run.
      // Handed to the executor it comes back "Tool not found", and a turn
      // whose only call failed is answered as an error — "Data retrieval
      // failed." and HTTP 500 — for what is a setting, not a fault.
      //
      // So it is answered here, in the server's own words for why it is off
      // and how an operator switches it on. The model is given that as the
      // tool's result and tells the user. NOTHING is created on this path:
      // the executor is not asked, so there is no execution, and no approval
      // or pending action can come to exist for a tool that is not there.
      //
      // Only for a tool the composition root NAMED as switched off. Any other
      // unregistered tool is handled exactly as before.
      // ---------------------------------------------------------------------
      if (this.toolRegistry && !tool && Object.prototype.hasOwnProperty.call(this.switchedOffTools, action.toolId)) {
        const reason = this.switchedOffTools[action.toolId]!;

        results.push({
          executionId,
          toolId: action.toolId,
          toolCallId: action.toolCallId,
          status: "unavailable",
          error: `${reason} Nothing was done.`,
          startedAt: stepStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - stepStartedAt.getTime(),
        });

        await this.auditLogger.log({
          userId: context.auth.userId,
          agentId: policy?.agentId ?? context.agentId,
          toolId: action.toolId,
          action: "agent.tool_unavailable",
          result: "rejected",
          traceId: context.traceId,
          ipAddress: context.ipAddress,
          metadata: { reason: "switched off on this server", domain: policy?.domain, executionId, stepIndex: i },
        });

        continue;
      }

      // ---------------------------------------------------------------------
      // Phase 18.2 — what speech may not start.
      //
      // A spoken turn (the chat route marks it) asking for a tool on the voice
      // list is answered here, before any gate, pending action or execution:
      // the model is given the fixed sentence and tells the user to use the
      // on-screen control. The executor refuses the same tool for the same
      // turn again, so this is an early answer, not the only check.
      // ---------------------------------------------------------------------
      const spoken = voiceToolRefusal(tool?.id ?? action.toolId, context.inputMode);
      if (spoken) {
        results.push({
          executionId,
          toolId: action.toolId,
          toolCallId: action.toolCallId,
          status: "permission_denied",
          result: { success: false, error: spoken, metadata: { toolId: action.toolId, code: VOICE_TOOL_REFUSED_CODE, status: 403 } },
          error: spoken,
          startedAt: stepStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - stepStartedAt.getTime(),
        });

        await this.auditLogger.log({
          userId: context.auth.userId,
          agentId: policy?.agentId ?? context.agentId,
          toolId: action.toolId,
          action: "agent.tool_voice_refused",
          result: "rejected",
          traceId: context.traceId,
          ipAddress: context.ipAddress,
          metadata: { inputMode: "voice", domain: policy?.domain, executionId, stepIndex: i },
        });

        continue;
      }

      // ---------------------------------------------------------------------
      // Phase 19.7 — a desktop action is the owner's, in the owner's own words.
      //
      // Between the model deciding a tool and any approval. `userMessage` is
      // the authenticated person's message as it arrived, never the prompt the
      // model was given, so a page, a document, a memory or a tool result that
      // told the model to open or type something has no way to pass. The
      // proposal also finds the computer: the parameters that go on are the
      // server's, and whatever else the model sent is gone. One at a time: a
      // second action would replace the one the person is reading, so whatever
      // is already waiting in this conversation holds it back, from this turn
      // or an earlier one.
      //
      // Refused here, a desktop action reaches nothing: no approval, no pending
      // action, no execution. The model is given the fixed sentence and tells
      // the owner. The general write-intent gate below does not apply: this one
      // is stricter, and that one reads "Open Notepad." as underspecified.
      //
      // Either spelling of the name is the same action: a model sends the
      // sanitized one, and only a policy turns it into the registry's. This
      // gate does not depend on there being one.
      // ---------------------------------------------------------------------
      const desktopAction = DESKTOP_CHAT_TOOL_IDS.find((id) => id === (tool?.id ?? action.toolId) || sanitizeToolName(id) === action.toolId);
      if (desktopAction) {
        const refusal = (code: "ONE_AT_A_TIME" | "UNAVAILABLE"): DesktopChatProposal => ({ ok: false, code, message: DESKTOP_CHAT_REFUSALS[code] });
        let proposal: DesktopChatProposal;
        try {
          const waiting =
            capturedPendingAction ??
            (this.pendingActionService && context.conversationId
              ? await this.pendingActionService.getActivePendingAction(context.conversationId, context.auth.userId)
              : null);
          if (waiting) proposal = refusal("ONE_AT_A_TIME");
          else if (!this.desktopChat) proposal = refusal("UNAVAILABLE");
          else proposal = await this.desktopChat.propose({ userId: context.auth.userId, action: desktopAction, params: action.params, ownerMessage: userMessage });
        } catch {
          proposal = refusal("UNAVAILABLE");
        }

        if (!proposal.ok) {
          results.push({
            executionId,
            toolId: action.toolId,
            toolCallId: action.toolCallId,
            status: "not_requested",
            error: proposal.message,
            startedAt: stepStartedAt,
            completedAt: new Date(),
            durationMs: Date.now() - stepStartedAt.getTime(),
          });

          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            toolId: action.toolId,
            action: "agent.tool_desktop_refused",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: { code: proposal.code, domain: policy?.domain, executionId, stepIndex: i },
          });

          continue;
        }
        action.params = proposal.params;
      }

      // ---------------------------------------------------------------------
      // Write-intent gate — BUG-INTENT-001 / BUG-SAFETY-001.
      //
      // Between the model deciding a tool and the pending-action branch. A
      // contextual statement ("My project budget is ₹50,000") must never
      // become a pending action or an approval request; the LLM inside the
      // agent is the one that decides tool calls, and that exact input has
      // been observed to summon `budget.update` with no request behind it.
      //
      // READ_ONLY tools are untouched — analysis and recommendations keep
      // working. The gate evaluates the ORIGINAL user message, so a write the
      // agent decided mid-turn without being asked is stopped even though the
      // round loop re-fed it composed prompts. A refused write renders back
      // to the model as a normal tool-result envelope (the agent answers
      // conversationally — the frontend and API contract do not change) and
      // is audited, because a refused write is worth explaining later.
      // Nothing executes and no pending action/approval is ever created here.
      // ---------------------------------------------------------------------
      if (tool && tool.risk !== "READ_ONLY" && !desktopAction) {
        // The tool is named so a mixed message ("create a task, then show me my
        // campaigns") authorizes only a write that is ABOUT what was ordered.
        const verdict = classifyWriteIntent(userMessage, { toolId: tool.id ?? action.toolId });

        if (verdict.verdict !== "ACTION") {
          const ambiguous = verdict.verdict === "AMBIGUOUS";
          const status: ToolExecutionStatus = ambiguous
            ? "clarification_required"
            : "not_requested";
          const reason =
            verdict.verdict === "INFO" ? `an unrequested (${verdict.reason}) turn` : "an ambiguous request";

          const error = ambiguous
            ? `The user's message was ambiguous about requesting "${action.toolId}" — the action was NOT executed. Ask the user to confirm exactly what they want before proceeding.`
            : verdict.reason === "planning"
              ? `The user asked for a plan or preparation, not for "${action.toolId}" — nothing was executed. Present the recommendation/analysis flow instead of acting.`
              : `The user's message did not request "${action.toolId}" (${verdict.reason}). Nothing was executed — answer conversationally.`;

          results.push({
            executionId,
            toolId: action.toolId,
            toolCallId: action.toolCallId,
            status,
            error,
            startedAt: stepStartedAt,
            completedAt: new Date(),
            durationMs: Date.now() - stepStartedAt.getTime(),
          });

          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            toolId: action.toolId,
            action: ambiguous ? "agent.tool_clarification_required" : "agent.tool_not_requested",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: {
              reason,
              verdict: verdict.verdict,
              gapReason: verdict.verdict === "AMBIGUOUS" ? verdict.reason : undefined,
              infoReason: verdict.verdict === "INFO" ? verdict.reason : undefined,
              // NAMES of the parameters the model sent, never their values. The
              // audit row's own `parameters` column is empty for this event, and
              // that is not evidence the model sent nothing.
              parameterKeys: safeParameterKeys(action.params),
              domain: policy?.domain,
              executionId,
              stepIndex: i,
            },
          });

          continue;
        }
      }

      // ---------------------------------------------------------------------
      // Sprint 6.10 — fail closed when nothing is left to gate a write.
      //
      // Normally either the pending-action flow or ToolApprovalService stands
      // between a side-effecting tool and the provider. If a container is wired
      // with neither, that gap would silently turn every agent into an
      // autonomous writer. A policy that says writes need approval is taken at
      // its word instead: with no gate available, the write does not happen.
      // ---------------------------------------------------------------------
      if (
        policy?.writesRequireApproval &&
        tool &&
        tool.risk !== "READ_ONLY" &&
        !this.toolApprovalService &&
        !(needsConfirmation && this.pendingActionService && context.conversationId)
      ) {
        const reason = `Tool "${action.toolId}" requires approval but no approval service is configured`;

        results.push({
          executionId,
          toolId: action.toolId,
          toolCallId: action.toolCallId,
          status: "permission_denied",
          error: reason,
          startedAt: stepStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - stepStartedAt.getTime(),
        });

        await this.auditLogger.log({
          userId: context.auth.userId,
          agentId: policy.agentId,
          toolId: action.toolId,
          action: "agent.approval_gate_missing",
          result: "rejected",
          traceId: context.traceId,
          ipAddress: context.ipAddress,
          metadata: { reason, risk: tool.risk, executionId, stepIndex: i },
        });

        continue;
      }

      // ---------------------------------------------------------------------
      // Phase 15 — the caller's role, before a pending action exists.
      //
      // The direct path below asks ToolApprovalService whether this role may
      // run the tool, and the executor asks again when it runs. The
      // pending-action branch asked nobody: a viewer who asked for an
      // approval-gated write was given a pending action and an approval row,
      // was told to reply "yes", and was refused only when they did. Nothing
      // ran — the executor saw to that — but a request nobody could act on had
      // been put in front of a person, which is exactly what the allowlist gate
      // above exists to prevent.
      //
      // The same question, of the same table, asked one step earlier. It can
      // only refuse what the executor would refuse anyway, so it narrows and
      // never widens. With no permission checker wired it is skipped, as the
      // agent floor is: the executor still performs its own check.
      // ---------------------------------------------------------------------
      if (needsConfirmation && tool && this.permissionChecker && this.pendingActionService && context.conversationId) {
        const permitted = tool.requiredPermissions.every((perm) =>
          this.permissionChecker!.hasPermission(context.auth.role, "tools", perm)
        );
        if (!permitted) {
          // The wording ToolApprovalService uses for the same refusal.
          const reason = `Missing permissions: ${tool.requiredPermissions.join(", ")}`;

          results.push({
            executionId,
            toolId: action.toolId,
            toolCallId: action.toolCallId,
            status: "permission_denied",
            error: reason,
            startedAt: stepStartedAt,
            completedAt: new Date(),
            durationMs: Date.now() - stepStartedAt.getTime(),
          });

          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            toolId: action.toolId,
            action: "agent.tool_role_denied",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: { reason, risk: tool.risk, domain: policy?.domain, executionId, stepIndex: i },
          });

          continue;
        }
      }

      // ---------------------------------------------------------------------
      // Phase 17 — the caller's Organization, before a pending action exists.
      //
      // A write through a shared connection (a Meta change) is for an
      // Organization's owners and admins, and is approved by another of them.
      // Asked here, one step before the pending action, for the reason the
      // role check above is: a request the caller could never be allowed to
      // make is refused now, not shown with a Confirm button and put in front
      // of an approver. It narrows and never widens: the executor, the tool
      // and the approval store still check. A gate that cannot answer refuses.
      // ---------------------------------------------------------------------
      if (needsConfirmation && tool && this.accessGate && this.pendingActionService && context.conversationId) {
        let gate: { allowed: true } | { allowed: false; reason: string };
        try {
          gate = await this.accessGate.check({ toolId: tool.id ?? action.toolId, userId: context.auth.userId });
        } catch {
          gate = { allowed: false, reason: "Organization access could not be verified, so nothing was done." };
        }
        if (!gate.allowed) {
          results.push({
            executionId,
            toolId: action.toolId,
            toolCallId: action.toolCallId,
            status: "permission_denied",
            error: gate.reason,
            startedAt: stepStartedAt,
            completedAt: new Date(),
            durationMs: Date.now() - stepStartedAt.getTime(),
          });

          await this.auditLogger.log({
            userId: context.auth.userId,
            agentId: policy?.agentId ?? context.agentId,
            toolId: action.toolId,
            action: "agent.tool_access_denied",
            result: "rejected",
            traceId: context.traceId,
            ipAddress: context.ipAddress,
            metadata: { risk: tool.risk, domain: policy?.domain, executionId, stepIndex: i },
          });

          continue;
        }
      }

      if (needsConfirmation && this.pendingActionService && context.conversationId) {
        // Create a pending action instead of executing directly
        const pendingService = this.pendingActionService as import("./pending-action-service.js").PendingActionService;
        try {
          const { pendingAction, message } = await pendingService.createPendingAction({
            conversationId: context.conversationId,
            userId: context.auth.userId,
            toolId: action.toolId,
            action: action.toolId,
            params: action.params,
            riskLevel: (tool?.risk ?? "EXTERNAL_SIDE_EFFECT") as import("@jarvis/core").RiskLevel,
          });

          // Return a result that tells the agent to present the pending action
          const pendingResult: ToolExecutionResult = {
            executionId,
            toolId: action.toolId,
            toolCallId: action.toolCallId,
            status: "approval_required",
            approvalId: pendingAction.approvalId,
            error: message,
            startedAt: stepStartedAt,
            completedAt: new Date(),
            durationMs: Date.now() - stepStartedAt.getTime(),
          };
          results.push(pendingResult);
          // A3 — kept on the turn, so the route can state it even if what
          // follows fails.
          if (pendingAction.toolId === N8N_TRIGGER_TOOL_ID) context.n8nPendingAction = pendingAction;
          capturedPendingAction = {
            id: pendingAction.id,
            toolId: pendingAction.toolId,
            action: pendingAction.action,
            params: pendingAction.params,
            riskLevel: pendingAction.riskLevel,
            state: pendingAction.state,
            approvalId: pendingAction.approvalId,
            expiresAt: pendingAction.expiresAt,
            summary: message,
            // Phase 17 — so the chat card says it waits for another owner or
            // admin. Presentation only: the approval store enforces it.
            ...(pendingAction.needsIndependentApproval ? { needsIndependentApproval: true } : {}),
            ...(pendingAction.n8nRun ? { n8nRun: pendingAction.n8nRun } : {}),
          };
          continue;
        } catch (error) {
          // A3 — refused because of what is already waiting, or a workflow run
          // that could not be set up: neither falls through, since the other
          // path would record an approval no conversation shows, or run it.
          const blocked = error instanceof N8nApprovalAlreadyWaitingError ? error : null;
          if (blocked || action.toolId === N8N_TRIGGER_TOOL_ID) {
            if (blocked) context.n8nSecondRunRefused = true;
            results.push({
              executionId,
              toolId: action.toolId,
              toolCallId: action.toolCallId,
              status: "not_requested",
              error: blocked ? blocked.message : "The workflow run could not be set up for your confirmation, so nothing was requested or run.",
              startedAt: stepStartedAt,
              completedAt: new Date(),
              durationMs: Date.now() - stepStartedAt.getTime(),
            });
            await this.auditLogger.log({
              userId: context.auth.userId,
              agentId: policy?.agentId ?? context.agentId,
              toolId: action.toolId,
              action: "agent.tool_pending_refused",
              result: "rejected",
              traceId: context.traceId,
              ipAddress: context.ipAddress,
              metadata: { code: blocked ? "ALREADY_WAITING" : "NOT_SET_UP", domain: policy?.domain, executionId, stepIndex: i },
            });
            continue;
          }
          // Fall through to normal execution if pending action creation fails
        }
      }

      // A3 — where cards are made (every deployment of the chat), a turn never
      // runs a workflow itself: it runs from a card's Confirm button, and where
      // no card can be made, not at all.
      if (this.pendingActionService && (tool?.id ?? action.toolId) === N8N_TRIGGER_TOOL_ID) {
        results.push({
          executionId,
          toolId: action.toolId,
          toolCallId: action.toolCallId,
          status: "not_requested",
          error: "A workflow runs only from the Confirm button of its approval card, which could not be made here, so nothing was run.",
          startedAt: stepStartedAt,
          completedAt: new Date(),
          durationMs: Date.now() - stepStartedAt.getTime(),
        });
        continue;
      }

      const request: ToolExecutionRequest = {
        toolId: action.toolId,
        toolCallId: action.toolCallId,
        params: action.params,
        userId: context.auth.userId,
        role: context.auth.role,
        agentId: context.agentId,
        conversationId: context.conversationId,
        traceId: context.traceId,
        ipAddress: context.ipAddress,
        executionId,
        stepIndex: i,
        ...(context.inputMode ? { inputMode: context.inputMode } : {}),
      };

      if (this.toolApprovalService && this.toolRegistry) {
        const toolForApproval = this.toolRegistry.get(action.toolId);
        if (toolForApproval) {
          const check = await this.toolApprovalService.checkPreExecution(
            toolForApproval,
            action.params,
            {
              userId: context.auth.userId,
              role: context.auth.role,
              executionId,
              stepIndex: i,
              traceId: context.traceId,
              conversationId: context.conversationId,
            }
          );

          if (!check.allowed && check.requiresApproval) {
            const approvalResult: ToolExecutionResult = {
              executionId,
              toolId: action.toolId,
              toolCallId: action.toolCallId,
              status: "approval_required",
              approvalId: check.approvalId,
              error: check.reason,
              startedAt: stepStartedAt,
              completedAt: new Date(),
              durationMs: Date.now() - stepStartedAt.getTime(),
            };
            results.push(approvalResult);
            continue;
          }

          if (!check.allowed) {
            const deniedResult: ToolExecutionResult = {
              executionId,
              toolId: action.toolId,
              toolCallId: action.toolCallId,
              status: "permission_denied",
              error: check.reason,
              startedAt: stepStartedAt,
              completedAt: new Date(),
              durationMs: Date.now() - stepStartedAt.getTime(),
            };
            results.push(deniedResult);
            continue;
          }
        }
      }

      dispatched[i] = true;
      const result = await this.toolExecutor.execute(request);
      result.toolCallId = action.toolCallId;
      results.push(result);
    }

    return { results, pendingAction: capturedPendingAction, dispatched };
  }

  /**
   * The registry spelling of a tool name, for comparing calls. A model sends
   * either spelling and `executeTools` resolves it the same way, so a repeat in
   * the other spelling is still the same call.
   */
  private canonicalToolId(toolId: string, policy: AgentPolicy | undefined): string {
    return policy ? (resolveAllowedToolId(toolId, policy.allowedTools) ?? toolId) : toolId;
  }

  // -----------------------------------------------------------------------
  // Tool execution summary & structured logging
  // -----------------------------------------------------------------------

  private buildToolExecutionSummary(results: ToolExecutionResult[]): ToolExecutionSummary {
    const executions: ToolExecutionEntry[] = results.map((r) => ({
      toolId: r.toolId,
      toolCallId: r.toolCallId,
      status: r.status,
      success: r.status === "completed",
      error: r.error,
      durationMs: r.durationMs,
      // UEE-4 — what happened, normalized. `success` above is unchanged: it says the
      // tool RETURNED success, which for an accepted workflow trigger is not completion.
      ...this.normalizedOutcomeFor(r),
    }));

    const succeeded = executions.filter((e) => e.status === "completed").length;
    const failed = executions.filter((e) =>
      ["failed", "timed_out"].includes(e.status)
    ).length;
    const denied = executions.filter((e) =>
      ["permission_denied", "approval_required", "approval_pending", "approval_denied"].includes(e.status)
    ).length;

    return reconcileToolExecutionSummary({
      total: executions.length,
      succeeded,
      failed,
      denied,
      allSucceeded: executions.length > 0 && succeeded === executions.length,
      allFailed: executions.length > 0 && (succeeded + denied) === 0 && failed > 0,
      executions,
    });
  }

  /**
   * UEE-4 — the unified outcome for one execution result, for the response.
   *
   * Decided by the result's own status and flags and the tool's own declared
   * risk — never by what a model went on to say. A tool the registry does not
   * know is read as the most cautious kind, a write, so a timeout on it is
   * uncertain rather than a clean failure. Nothing here can fail an execution
   * summary: if an outcome cannot be derived the entry simply has none.
   * Reporting only — it routes nothing and changes no count.
   */
  private normalizedOutcomeFor(result: ToolExecutionResult): { outcome?: UnifiedExecutionOutcome } {
    try {
      const tool = this.toolRegistry?.get(result.toolId);
      const ref = capabilityRefForTool(tool ? { id: tool.id ?? result.toolId, risk: tool.risk } : { id: result.toolId, risk: "EXTERNAL_SIDE_EFFECT" });
      return { outcome: outcomeFromToolExecution(result, ref) };
    } catch {
      return {};
    }
  }

  private logStructuredToolExecution(
    context: SessionContext,
    summary: ToolExecutionSummary,
    startedAt: Date
  ): void {
    const totalDurationMs = Date.now() - startedAt.getTime();
    const redactedExecutions = summary.executions.map((e) => ({
      tool: e.toolId,
      status: e.status,
      success: e.success,
      error: e.error,
      durationMs: e.durationMs,
    }));

    console.log(JSON.stringify({
      level: "info",
      event: "tool_execution_summary",
      traceId: context.traceId,
      userId: context.auth.userId,
      totalTools: summary.total,
      succeeded: summary.succeeded,
      failed: summary.failed,
      denied: summary.denied,
      allSucceeded: summary.allSucceeded,
      allFailed: summary.allFailed,
      totalDurationMs,
      executions: redactedExecutions,
    }));
  }

  // -----------------------------------------------------------------------
  // Tool intelligence — description injection & plan validation
  // -----------------------------------------------------------------------

  buildToolSystemPrompt(): string {
    if (!this.toolRegistry) return "";
    const tools = this.toolRegistry.getAll();
    return this.toolDescriptionBuilder.formatForSystemPrompt(tools);
  }

  validateToolPlan(
    plan: { intent: string; requiresTools: boolean; steps: Array<{ tool: string; params: Record<string, unknown>; dependsOn?: number }> }
  ): { valid: boolean; errors: string[] } {
    if (!this.toolRegistry) {
      return { valid: false, errors: ["No tool registry configured"] };
    }
    const tools = this.toolRegistry.getAll();
    return this.toolPlanValidator.validate(plan, tools);
  }

  parseToolPlan(modelOutput: string): ReturnType<ToolPlanParser["parse"]> {
    return this.toolPlanParser.parse(modelOutput);
  }

  private buildSuccessResponse(
    message: string,
    traceId: string,
    context: SessionContext,
    metadata?: Record<string, unknown>
  ): JarvisResponse {
    return {
      success: true,
      data: {
        message,
        conversationId: context.conversationId ?? "",
        agentId: context.agentId,
        metadata,
      },
      traceId,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * A bounded turn that cannot finish is a failure, but it is also a message the
   * person must see and the chat route must keep. Only counts and a fixed reason
   * travel with it: no prompt, parameters, tool output or guessed completion.
   */
  private async finishIncompleteTurn(
    reason: "NO_PROGRESS" | "DEPTH_LIMIT",
    traceId: string,
    context: SessionContext,
    startedAt: Date,
    toolResults: ToolExecutionResult[],
    details: Record<string, unknown>
  ): Promise<JarvisResponse> {
    const summary = this.buildToolExecutionSummary(toolResults);
    const executionReport: ExecutionReport = buildExecutionReport(summary);
    const toolCounts = {
      ...executionReport.counts,
    };

    this.logStructuredToolExecution(context, summary, startedAt);
    await this.auditRequest(context, "failure", startedAt, `Incomplete turn: ${reason}`);

    const message =
      reason === "NO_PROGRESS"
        ? "I stopped before final verification because the last tool round repeated an earlier call without progress. I have not verified that every requested action completed."
        : "I stopped before final verification because this turn reached its five-round limit. I have not verified that every requested action completed.";

    return this.buildErrorResponse(
      new JarvisError("INTERNAL_ERROR", "Turn stopped before final verification", {
        reason,
        toolCounts,
        executionReport,
        ...details,
      }),
      traceId,
      context,
      {
        message,
        metadata: {
          incompleteTurn: true,
          reason,
          toolCounts,
          executionReport,
          ...details,
        },
      }
    );
  }

  private buildErrorResponse(
    error: JarvisError,
    traceId: string,
    context: SessionContext,
    partial?: { message: string; metadata: Record<string, unknown> }
  ): JarvisResponse {
    return {
      success: false,
      ...(partial
        ? {
            data: {
              message: partial.message,
              conversationId: context.conversationId ?? "",
              agentId: context.agentId,
              metadata: partial.metadata,
            },
          }
        : {}),
      error: {
        code: error.code,
        message: error.message,
        // R-31 — `details.cause` goes to the browser only as an error code.
        details: toClientErrorDetails(error.details),
      },
      traceId,
      timestamp: new Date().toISOString(),
    };
  }

  private async auditRequest(
    context: SessionContext,
    result: "success" | "failure",
    startedAt: Date,
    errorMessage?: string
  ): Promise<void> {
    await this.auditLogger.log({
      userId: context.auth.userId,
      agentId: context.agentId,
      action: "orchestrator.process",
      result,
      traceId: context.traceId,
      ipAddress: context.ipAddress,
      metadata: {
        durationMs: new Date().getTime() - startedAt.getTime(),
        ...(errorMessage && { error: errorMessage }),
      },
    });
  }

  /**
   * Records that JARVIS decided to show — or not to show — a surface.
   *
   * Both outcomes are logged. "Why did a map appear" and "why did nothing
   * appear when I asked for a route" are the same class of question, and only
   * one of them is answerable if the null case is silent.
   *
   * Deliberately carries NO user content: the intent label, the confidence and
   * a one-line outcome, plus the surface type when there is one. The message
   * itself is already audited by `auditRequest`; repeating it here would put a
   * second copy of everything the user says into the audit trail for no gain.
   */
  private async auditSurfaceDecision(
    context: SessionContext,
    decision: SurfaceDecision
  ): Promise<void> {
    const directive = decision.directive;
    try {
      await this.auditLogger.log({
        userId: context.auth.userId,
        agentId: context.agentId,
        action: directive ? `surface.${directive.op}` : "surface.none",
        result: "success",
        traceId: context.traceId,
        ipAddress: context.ipAddress,
        metadata: {
          intent: decision.rationale.intent,
          confidence: decision.rationale.confidence,
          outcome: decision.rationale.outcome,
          ...(directive?.op === "open" ? { surfaceType: directive.surface.type } : {}),
        },
      });
    } catch {
      // A surface is a convenience. Failing the user's whole request because
      // the audit sink was briefly unavailable would not be.
    }
  }
}

/**
 * Which surfaces the client says are already on screen.
 *
 * Sent by the browser on each turn, because only the browser knows: a surface
 * may have closed itself on an idle timer since the last message. Validated
 * strictly and silently dropped if malformed — a bad hint costs a reuse, which
 * is a duplicate panel, not a wrong answer.
 */
function readActiveContextKeys(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.activeSurfaceKeys;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((k): k is string => typeof k === "string" && k.length > 0 && k.length <= 160)
    .slice(0, 4);
}
