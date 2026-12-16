import type { JarvisRequest, JarvisResponse } from "./request.js";
import type { SkillContext } from "./skill.js";
import type { SessionContext } from "./context.js";
import type { MemoryRecallPort } from "./memory.js";
import type { MemoryLearningControl } from "../memory-management.js";
import type { IMemoryExtractor } from "./memory.js";
import type { IEmbeddingProvider } from "./embedding-provider.js";
import type { ITool, ToolAccessGate } from "./tool.js";
import type { IKnowledgeRetriever } from "./knowledge-retrieval.js";
import type { IPermissionChecker } from "./common.js";

// ---------------------------------------------------------------------------
// Memory Context Config — controls memory recall + extraction behavior
// ---------------------------------------------------------------------------

export interface MemoryContextConfig {
  /** Minimum semantic score threshold for memory relevance (0-1). Default: 0.3 */
  relevanceThreshold?: number;
  /** Maximum number of memories to inject into context. Default: 5 */
  maxMemories?: number;
  /** Maximum token-equivalent character budget for memory block. Default: 2000 */
  contextBudgetChars?: number;
  /** Enable async memory extraction after response. Default: true */
  extractionEnabled?: boolean;
  /** Expiry days for extracted memories. Default: 90 */
  extractionExpiryDays?: number;
}

// ---------------------------------------------------------------------------
// Knowledge Context Config (Sprint 3.7) — controls RAG retrieval + injection
// ---------------------------------------------------------------------------

export interface KnowledgeContextConfig {
  /** Master switch. Default: true whenever a retriever is configured. */
  enabled?: boolean;
  /** Maximum passages injected into the prompt. Default: 3 */
  maxChunks?: number;
  /**
   * Minimum cosine similarity for a passage to be injected (0-1). Default: 0.3
   *
   * Separate from the retrieval layer own floor: retrieval returns the nearest
   * chunks whatever they are, and this is the decision about whether the
   * nearest one is close enough to be worth showing the model.
   */
  minScore?: number;
  /** Character budget for the injected knowledge block. Default: 4000 */
  contextBudgetChars?: number;
}

// ---------------------------------------------------------------------------
// Tool Approval Service — gates tool execution behind approval
// ---------------------------------------------------------------------------

export interface IToolApprovalService {
  checkPreExecution(
    tool: ITool,
    params: Record<string, unknown>,
    request: {
      userId: string;
      role: string;
      executionId?: string;
      stepIndex?: number;
      traceId: string;
      conversationId?: string;
    }
  ): Promise<{
    allowed: boolean;
    requiresApproval: boolean;
    approvalId?: string;
    reason?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Orchestrator Config
// ---------------------------------------------------------------------------

export interface OrchestratorConfig {
  maxToolExecutions?: number;
  maxOrchestrationDepth?: number;
  /**
   * P0 — how long one turn may take, end to end.
   *
   * Declared since the first version and never read: the turn had no bound at
   * all. It is now the orchestrator's own bound, checked between phases, and it
   * is what turns a stalled dependency into a `CHAT_TIMEOUT` a person can act
   * on. Defaults to `DEFAULT_CHAT_TURN_TIMEOUT_MS`.
   */
  defaultTimeoutMs?: number;
  /**
   * P0 — how much of the turn the pre-model prelude may spend.
   *
   * Separate from the turn bound because the two failures are different: a slow
   * prelude should cost retrieved context, not the answer. Defaults to
   * `DEFAULT_CHAT_PRELUDE_TIMEOUT_MS`.
   */
  preludeTimeoutMs?: number;
  /**
   * P0 — where a bounded turn reports what happened to it. Absent: nothing is
   * recorded, which is exactly how this behaved before.
   */
  diagnostics?: OrchestrationDiagnostics;
  /**
   * Memory for recall. If undefined, memory is disabled.
   *
   * Phase 14 — a READ-ONLY surface. The orchestrator recalls; it never
   * stores, updates or deletes, and it hands agents no memory object at all.
   */
  memoryStore?: MemoryRecallPort;
  /**
   * Phase 14 — the user's own memory controls. When given, a memory learned
   * from a message the user vetoed is never recalled, and controls that
   * cannot be read recall nothing. Absent: recall is exactly as before.
   */
  memoryControl?: { get(userId: string): Promise<MemoryLearningControl> };
  /** Memory extractor for async extraction after response. If undefined, extraction is disabled. */
  memoryExtractor?: IMemoryExtractor;
  /** Embedding provider for query embedding during recall. Required if memoryStore is provided. */
  embeddingProvider?: IEmbeddingProvider;
  /** Memory configuration. Only used if memoryStore is provided. */
  memory?: MemoryContextConfig;
  /** Tool registry for description injection and validation. */
  toolRegistry?: { get(toolId: string): ITool | undefined; getAll(): ITool[] };
  /** Tool approval service for pre-execution gates. */
  toolApprovalService?: IToolApprovalService;
  /**
   * Sprint 3.7 — knowledge retriever for RAG context injection.
   * If undefined, knowledge retrieval is disabled and the Orchestrator behaves
   * exactly as it did before.
   */
  knowledgeRetriever?: IKnowledgeRetriever;
  /** Knowledge configuration. Only used if knowledgeRetriever is provided. */
  knowledge?: KnowledgeContextConfig;
  /** Pending action service for write-tool confirmation flow. */
  pendingActionService?: unknown;
  /**
   * Sprint 6 — role checker used to enforce an agent's permission floor during
   * resolution. Reuses the same checker the tool layer uses, so an agent can
   * never grant access a role does not already have. When absent, agent-level
   * permission narrowing is skipped and the tool layer remains the only gate.
   */
  permissionChecker?: IPermissionChecker;
  /**
   * Skill System V1, S3 — semantic planning context for the selected agent.
   *
   * A PORT, not a service: `packages/agents` cannot import `apps/api`, where
   * `CapabilityService` lives, so the composition root supplies this narrow
   * function instead. Same shape and same optionality as `knowledgeRetriever`
   * above, and the same consequence when absent — the Orchestrator composes no
   * skill block and behaves byte-identically to before S3.
   *
   * It receives the agent's allowlist so the context it returns can never name
   * a tool that agent may not call. It grants nothing: the returned value is
   * rendered into the prompt and is never consulted when a call is authorized.
   */
  skillContext?: ISkillContextProvider;
  /**
   * Phase 15 — tools this server has deliberately switched off, by registry
   * id, each with the reason in words for a person (what is off, and how an
   * operator switches it on).
   *
   * An agent's grant is compile-time, so a model can still name a tool its
   * policy allows and this server did not register. Sent to the executor that
   * is "Tool not found", and a turn whose only tool call failed is answered as
   * an error — for something that is not an error at all, but a setting. A
   * call to a tool named here that is NOT in the registry is answered before
   * the executor instead: `unavailable`, with this reason, audited. Nothing
   * runs and no approval or pending action is created.
   *
   * It grants nothing and hides nothing: the allowlist gate runs first, a tool
   * that IS registered is never looked up here, and a tool that is neither
   * registered nor named here is handled exactly as before.
   */
  switchedOffTools?: Readonly<Record<string, string>>;
  /**
   * Phase 19 — why this server cannot open web pages, in a person's words.
   * Given only where the Browser Agent is not registered.
   *
   * A message that asks for a page to be opened, read or captured
   * (`looksLikeBrowsingRequest`), and that the router would give to the
   * Browser Agent first, is answered with this sentence and audited
   * (`agent.unavailable`). It does not fall through to an agent with no
   * browser, which could only guess at the page. No model is asked and
   * nothing runs. Absent: such a message falls through as before.
   */
  browsingUnavailableReason?: string;
  /**
   * Phase 19.7 — holds a proposed desktop action to the owner's own words and
   * finds the computer it is for, before any approval exists. With none wired,
   * every desktop action is refused.
   */
  desktopChat?: Pick<import("../desktop-chat.js").DesktopChatPort, "propose">;
  /**
   * Phase 17 — who may use a tool at all (`ToolAccessGate`), asked before a
   * pending action is created for it, exactly as the executor asks before an
   * approval: a write the caller's Organization role could never allow is
   * refused at once, instead of being shown with a Confirm button and put in
   * front of an approver. It narrows and never widens — the executor and the
   * tool still check. Absent: not asked.
   */
  accessGate?: ToolAccessGate;
  /**
   * Integration Reliability Stage 2 — the integration-STATE gate alone (the
   * same one `accessGate` composes after the shared-connection gate), asked once
   * per integration per turn to learn which tools an agent's view must leave
   * out because the user switched their integration off, or its state could not
   * be verified. Kept separate so a role or ownership refusal is never mistaken
   * for a switch. Absent: no tool is withheld from an agent's view (the
   * executor's own check still applies to everything the model proposes).
   */
  integrationStateGate?: ToolAccessGate;
}

/**
 * Supplies the skills a given agent can serve for a given user, right now.
 *
 * Deliberately one method and no state. An implementation derives from the
 * live capability report per request — never from a cache, because an
 * availability that outlives its token is a lie the model would then repeat.
 */
export interface ISkillContextProvider {
  forAgent(userId: string, allowedToolIds: ReadonlySet<string>): Promise<SkillContext[]>;
}

// ---------------------------------------------------------------------------
// IOrchestrator
// ---------------------------------------------------------------------------

/**
 * P0 — the per-turn options the chat route passes in.
 *
 * `signal` lets the caller stop the turn. The orchestrator checks it between
 * phases rather than mid-call, because the model and provider clients it drives
 * are not all cancellation-aware: what CAN be stopped is the next model call,
 * the next tool round and the post-turn memory extraction. Anything already
 * in flight when the signal fires finishes, and its result is discarded — that
 * is the documented limit, not an oversight.
 */
export interface OrchestrationOptions {
  signal?: AbortSignal;
}

/**
 * P0 — where a bounded turn reports what happened to it.
 *
 * A port rather than a logger: `@jarvis/agents` must not know how this
 * deployment writes a log line. The API implements this over its operational
 * log, so a turn's failure reaches the same place as every other operational
 * event, correlated by the `traceId` the chat route already minted.
 *
 * Every field here is an identifier or a stable classification. No message, no
 * prompt, no parameter and no credential is passed, because the caller cannot
 * be trusted to keep one out of a log line it never sees.
 */
export interface OrchestrationDiagnostics {
  /** The prelude ran past its bound and the turn continued without it. */
  preludeTimedOut?(input: {
    traceId: string;
    conversationId?: string;
    timeoutMs: number;
  }): void;
  /** The turn failed. `errorClass` is a stable classification, never prose. */
  turnFailed?(input: {
    traceId: string;
    conversationId?: string;
    agentId?: string;
    stage: "selection" | "prelude" | "agent" | "tools" | "unknown";
    errorClass: string;
    errorName?: string;
    aborted: boolean;
  }): void;
}

export interface IOrchestrator {
  process(
    request: JarvisRequest,
    context: SessionContext,
    /** P0 — optional so every existing caller and test double still type-checks. */
    options?: OrchestrationOptions
  ): Promise<JarvisResponse>;
}
