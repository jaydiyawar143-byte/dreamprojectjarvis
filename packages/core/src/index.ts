export * from "./types/agent.js";
export * from "./types/tool.js";
export * from "./types/common.js";
export * from "./types/events.js";
export * from "./types/context.js";
export * from "./types/conversation.js";
export * from "./types/request.js";
// Contextual surfaces. The schema in types/surface.ts is the security
// boundary: it is what stops a model emitting markup instead of a decision.
export * from "./types/surface.js";
export * from "./surface-registry.js";
export * from "./surface-intent.js";
export * from "./surface-decision.js";
export * from "./types/errors.js";
// P0 — the bounded chat turn: defaults, the outcome of a deadline, the race.
export * from "./chat-deadline.js";
// R-26 / R-27 — shared by the model-provider adapters.
export * from "./provider-retry.js";
export * from "./provider-circuit-breaker.js";
// R-30 — the explicit provider chain the API wires every agent to.
export * from "./provider-fallback.js";
// R-31 — provider failures: fixed messages out, the provider's account logged.
export * from "./provider-error-safety.js";
// R-32 — raw provider insight rows -> normalised performance records.
export * from "./insight-rows.js";
export * from "./types/streaming.js";
export * from "./types/execution.js";
export * from "./types/orchestrator.js";
export * from "./types/auth.js";
export * from "./types/ai-provider.js";
export * from "./types/memory.js";
export * from "./types/embedding-provider.js";
export * from "./types/meta-ads.js";
export * from "./types/google-ads.js";
export * from "./types/whatsapp.js";
export * from "./types/n8n.js";
export * from "./types/n8n-grants.js";
export * from "./types/n8n-access.js";
export * from "./types/tool-execution.js";
export * from "./types/reconciliation.js";
export * from "./lifecycle.js";
export * from "./startup-recovery.js";
export * from "./kpi-engine.js";
export * from "./types/performance-aggregation.js";
export * from "./performance-aggregator.js";
export * from "./types/anomaly-detection.js";
export * from "./anomaly-engine.js";
export * from "./types/diagnosis.js";
export * from "./evidence-builder.js";
export * from "./diagnosis-prompt.js";
export * from "./diagnosis-verification.js";
export * from "./diagnosis-engine.js";
export * from "./types/recommendation.js";
export * from "./recommendation-engine.js";
export * from "./types/outcome.js";
export * from "./outcome-engine.js";
export * from "./outcome-worker.js";
export * from "./historical-outcome-engine.js";
export * from "./recommendation-confidence.js";
export * from "./opportunity-scoring.js";
export * from "./opportunity-queue-service.js";
export * from "./utils/params-hash.js";
export * from "./types/knowledge.js";
export * from "./types/document-extraction.js";
export * from "./types/document-chunking.js";
export * from "./types/document-embedding.js";
export * from "./types/knowledge-retrieval.js";
// Sprint 8.0 — voice interaction-layer contracts.
export * from "./types/voice.js";
// Sprint 7.0 — browser agent contracts.
export * from "./types/browser.js";
// Phase 19, Stage 19.1 — Computer & Browser Control contracts and policy.
// Types, bounds and pure rules only; nothing here starts a browser or an agent.
export * from "./computer-control.js";
// Phase 19, Stage 19.6 — the Windows desktop agent protocol: messages, the
// signed strings both ends derive, pairing codes and the consent wording.
export * from "./desktop-agent.js";
export * from "./desktop-chat.js";
export * from "./utils/redact-secrets.js";
export * from "./utils/untrusted-content.js";

// Re-export deprecated memory-provider types under unique names for backward compat
export type {
  MemoryStoreRequest as LegacyMemoryStoreRequest,
  MemoryRecallRequest as LegacyMemoryRecallRequest,
  MemoryEntry as LegacyMemoryEntry,
  IMemoryProvider as LegacyIMemoryProvider,
} from "./types/memory-provider.js";
// Universal integration contract — the vocabulary the frontend, the JARVIS
// tools and the API all speak, so one command service can serve both paths.
export * from "./types/integration.js";
export * from "./integration-catalog.js";
// The Automation Registry — one normalized view over everything JARVIS can
// reach through a connector (n8n REST and n8n MCP today), with deduplication
// and operation-based routing. Pure: connectors collect, this decides.
export * from "./automation-registry.js";
// Phase 18, Stage 18.1 — the persistent Automation Library's rules and ports.
export * from "./automation-library.js";
export * from "./automation-inspection.js";
export * from "./automation-vocabulary.js";
export * from "./automation-planning.js";
export * from "./automation-draft.js";
// Phase 18, Stage 18.5 — the trusted n8n node-schema snapshot: its rules, and
// what a draft's settings may say about it.
export * from "./automation-node-schema.js";
export * from "./voice-tool-policy.js";
// Phase 17 Stage 3A — tenants (Organizations): roles, the membership context
// and the two read ports. Contract only; the reads live in @jarvis/db.
export * from "./types/tenant.js";

// Capability discovery — what this build can do, and what can actually run now.
// Derived from the live tool registry, agent policies and integration state;
// never a hand-written feature list.
export * from "./types/capability.js";
// Phase 12 — real read-only Gmail, Drive and Calendar task contracts.
export * from "./types/google-workspace.js";
// Phase 13 — approval-gated Google write actions.
export * from "./types/google-write.js";
// Core V1 — the task lifecycle (the single definition of legal transitions).
export * from "./types/task.js";
// VO-2 — the Virtual Office's live stream: its event names, payload allowlist
// and the two projections that are the only way an audit row or a task row
// becomes an office event.
export * from "./office-stream.js";
export * from "./capability-catalog.js";
// Integration Reliability Stage 2 — which tools an integration's Enabled /
// Disabled switch governs, and the strict reading of that switch.
export * from "./tool-integration-state.js";
// Skill System V1 — the outcome layer. Metadata only: a skill names an outcome
// and the tools behind it, and is executed the way everything else is, through
// the planner and ToolExecutor. There is deliberately no skill runtime.
export * from "./types/skill.js";
export * from "./capability-presentation.js";
// UEE Phase 1E — the customer-safe answer to a specific capability question.
export * from "./capability-answer.js";
// n8n workflow discovery: the states, the safe summary, the input contract and the mapping of a request.
export * from "./n8n-workflow-discovery.js";
// n8n Phase B.2 — connection identity, version review and permission names.
export * from "./n8n-workflow-identity.js";
// Which addresses and host names may be reached: shared by the browser and n8n.
export * from "./net/ip-rules.js";
export * from "./net/host-rules.js";
// Phase 2A — one classification of an integration view, for every screen.
export * from "./integration-status.js";
// S5 — Execution Outcome & Evaluation. An OBSERVER: a pure projection over
// audit rows that already exist, plus the one explicit user signal. It
// executes nothing and feeds nothing back into planning.
export * from "./execution-outcome.js";
// UEE-1 — execution capability descriptors and the unified execution outcome.
// Pure vocabulary and pure functions (`deriveCapabilities`,
// `outcomeFromToolExecution`): nothing here executes, routes or reaches
// anything. The orchestrator's execution summary calls the normalizer, and
// UEE-4.1 turns that summary into counts and a fixed report. The outcome is
// `UnifiedExecutionOutcome` because `ExecutionOutcome` above is S5's.
export * from "./execution-capability.js";
// UEE-4.1 — the pure bridge from a normalized outcome to aggregate counts and
// the fixed sentence a client may show. It never reads a payload or a model
// message, and it changes no execution.
export * from "./execution-report.js";
// UEE-4.2A — the one result-to-report helper for an APPROVED action, used by the
// chat CONFIRM branch and the Confirm endpoint alike.
export * from "./approved-execution-report.js";
// S6 — Objective Evaluation, Phase 1: objective extraction. A fixed-rule
// reader of the user's own request, for a READ-ONLY evaluation after the fact.
// No model, no I/O; it decides, authorizes and plans nothing.
export * from "./objective-extraction.js";
// S6 — Phase 2: the pure evaluation builder. Joins those objectives to the
// server-written evidence of the same request under fixed rules. Read-only:
// it holds no executor, registry, policy, gate, planner, memory or model.
export * from "./objective-evaluation.js";
// S7.2 L1 — the learning-candidate contract. Pure fixed rules: what may never
// be learned (REJECT), what is not a candidate, what is clearly stable
// (ACCEPT = eligible, never a write) and what is UNDECIDED. Its only runtime
// consumer is MemoryExtractionService, in shadow mode (L1c-1).
export {
  decideLearningCandidate,
  LEARNING_RULES,
  type LearningCandidateInput,
  type LearningDecision,
  type LearningDecisionKind,
  type LearningRule,
  type LearningStatedBy,
} from "./learning-candidate.js";
// S7.2 L2 — learning provenance. Pure: a USER memory gets USER provenance
// (conversation, message, trace) from the service's own record of the cited
// message, or is refused. Its only runtime consumer is MemoryExtractionService.
export {
  PROVENANCE_REJECTIONS,
  PROVENANCE_SOURCE_TYPES,
  resolveUserProvenance,
  type LearningProvenance,
  type ProvenanceCitation,
  type ProvenanceRejection,
  type ProvenanceResolution,
  type ProvenanceSource,
  type ProvenanceSourceType,
} from "./learning-provenance.js";
// S7.2 L3 — learning validation and scope. Pure: does the user's own evidence
// establish a DURABLE memory? VALID + MEMORY is the only result ever stored;
// HOLD, INVALID and the GOAL/TASK/PROJECT/DECISION/TEMPORARY scopes never are.
// Its only runtime consumer is MemoryExtractionService.
export {
  isLearningValidationResult,
  LEARNING_CATEGORIES,
  LEARNING_SCOPES,
  LEARNING_VALIDATION_DECISIONS,
  LEARNING_VALIDATION_RULES,
  validateLearningCandidate,
  type LearningCategory,
  type LearningScope,
  type LearningValidationDecision,
  type LearningValidationInput,
  type LearningValidationResult,
  type LearningValidationRule,
} from "./learning-validation.js";
// S7.2 L4 — learning evidence. Pure: which genuine USER statements stand
// behind a durable memory (ids and times only), the confidence derived from
// them, and when expiry is refreshed. Its only runtime consumer is
// MemoryExtractionService.
export {
  hasNegationConflict,
  isLearningEvidence,
  LEARNING_EVIDENCE_KINDS,
  LEARNING_EVIDENCE_LIMIT,
  resolveLearningEvidence,
  type LearningEvidence,
  type LearningEvidenceContext,
  type LearningEvidenceEvent,
  type LearningEvidenceKind,
  type LearningEvidenceResult,
  type LearningEvidenceSource,
} from "./learning-evidence.js";
// S7.2 L5 — memory management. Pure: the user's commands about their
// memories, the safe view, what each command needs before anything is
// deleted, and the learning controls (pause, per-message veto).
export * from "./memory-management.js";
// Phase 14 — memory reliability and personalization. Pure: the relevance score
// and confidence levels, the correction contract's names, the retention
// policy, and projects with the owner's view of a memory.
export * from "./memory-relevance.js";
export * from "./memory-word-match.js";
export * from "./user-name.js";
export * from "./memory-correction.js";
export * from "./memory-retention.js";
export * from "./memory-detail.js";
// S8.1 — the MCP contract. Pure: the reviewed manifest of MCP servers and
// tools (empty, so MCP is off), the fingerprint that pins a reviewed listing,
// and the fail-closed validator. Nothing registers an MCP tool yet.
export * from "./types/mcp.js";
export * from "./mcp-manifest.js";
// Phase 15 — the Marketing Operating System. Pure: the vocabulary and input
// schemas, the content lifecycle and calendar, the on-page SEO audit and page
// comparison, the report builder and its renderers, and the recommendation
// rules. No model and no I/O anywhere in it: a page is audited from HTML it is
// handed, and a report is arithmetic over rows that were already read.
export * from "./types/marketing.js";
export * from "./marketing-content.js";
export * from "./seo-audit.js";
export * from "./marketing-report.js";
export * from "./marketing-recommendations.js";
export * from "./proposal.js";
export * from "./speech-preparation.js";
export * from "./tool-failure-classifier.js";
// Reliability Fix 01 — the public web research tool's name and its honest
// switched-off sentence. Pure data: no registration and no network here.
export * from "./web-research.js";
export * from "./integration-health-snapshot.js";
export * from "./log-hash.js";
export * from "./utils/mask-identifier.js";
// A3 — what an n8n.trigger approval is bound to beyond its parameters.
export {
  N8N_TRIGGER_TOOL_ID,
  N8nApprovalBindingSchema,
  n8nApprovalBinding,
  sameN8nDestination,
  n8nApprovedRun,
  n8nApprovedRunLines,
  n8nTriggerStatement,
  N8nApprovalAlreadyWaitingError,
  type N8nApprovalBinding,
  type N8nApprovedRun,
} from "./n8n-approval-binding.js";
export { n8nPayloadForms, type N8nPayloadForms } from "./n8n-payload.js";

export * from "./trading.js";
export * from "./trading-format.js";
export * from "./trading-learning.js";
