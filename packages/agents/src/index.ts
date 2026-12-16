export { AgentRegistry, type AgentRegistryOptions } from "./registry.js";
export { BaseAgent } from "./base-agent.js";
export { DomainAgent, type DomainAgentConfig, type AgentAction } from "./domain-agent.js";
export { ConversationalAssistant } from "./agents/conversational-assistant.js";
export { MetaAdsAgent } from "./agents/meta-ads-agent.js";
export { KnowledgeAgent } from "./agents/knowledge-agent.js";
export { AnalyticsAgent } from "./agents/analytics-agent.js";
export {
  AutomationAgent,
  type AutomationAgentConfig,
  type WorkflowDirectory,
} from "./agents/automation-agent.js";
export {
  CommunicationAgent,
  type CommunicationAgentConfig,
  type ConversationDirectory,
  type ConversationDirectoryMessage,
} from "./agents/communication-agent.js";
export { GoogleAdsAgent } from "./agents/google-ads-agent.js";
export { BrowserAgent } from "./agents/browser-agent.js";
export { DesktopAgent } from "./agents/desktop-agent.js";
export { LocationAgent } from "./agents/location-agent.js";
// Phase 15 — the marketing workspace agent.
export { MarketingAgent, marketingPrompt, publishingOffered, type MarketingAgentConfig } from "./agents/marketing-agent.js";
export { Orchestrator, REFUSAL_RECOVERY_MESSAGE } from "./orchestrator.js";
export { MockAIProvider } from "./mock-ai-provider.js";
export { ToolPlanValidator, ToolPlanParser, ToolDescriptionBuilder } from "./tool-planner.js";
// S4 — multi-round tool context. One implementation of "what has this turn
// already found", shared by every agent that runs tools.
export {
  buildRoundMessages,
  budgetedEnvelopes,
  DEFAULT_TOOL_RESULT_BUDGET_CHARS,
  type ToolRound,
} from "./tool-rounds.js";
// P0 — how a turn opens: the user's words verbatim, server-gathered context in
// its own system message, and the transcript rules on every agent's prompt.
export {
  buildTurnMessages,
  FIRST_MESSAGE_NOTE,
  TRANSCRIPT_GROUNDING,
  TURN_CONTEXT_HEADER,
} from "./turn-messages.js";
export type { PlanValidationResult } from "./tool-planner.js";
export {
  PendingActionService,
  PendingActionConflictError,
  PENDING_ACTION_MISMATCH_MESSAGE,
  type PendingActionRefusal,
} from "./pending-action-service.js";
export { detectIntent, isPendingActionExpired, approvalStatusToPendingState, summarizePendingAction } from "./intent-detector.js";

// Sprint 6 — server-authoritative agent policy and routing.
export {
  AGENT_IDS,
  AGENT_POLICIES,
  META_READ_TOOLS,
  META_WRITE_TOOLS,
  GOOGLE_READ_TOOLS,
  ANALYSIS_TOOLS,
  MAPS_TOOLS,
  AMBIENT_TOOLS,
  TRADING_TOOLS,
  INTEGRATION_READ_TOOLS,
  INTEGRATION_WRITE_TOOLS,
  CAPABILITY_TOOLS,
  // Core V1 — self-description, and the task lifecycle grant.
  SELF_TOOLS,
  TASK_TOOLS,
  GOOGLE_WORKSPACE_TOOLS,
  GOOGLE_WRITE_PLAN_TOOLS,
  MEMORY_READ_TOOLS,
  // S8.4 — the reviewed MCP group (general assistant only), and what tasks may reach.
  MCP_READ_TOOLS,
  // Phase 15 — the four marketing groups. Publishing is held by one agent.
  MARKETING_READ_TOOLS,
  MARKETING_WORKSPACE_TOOLS,
  MARKETING_RESEARCH_TOOLS,
  MARKETING_PUBLISH_TOOLS,
  schedulableToolIds,
  getAgentPolicy,
  isToolAllowed,
  resolveAllowedToolId,
  sanitizeToolName,
  scopedToolRegistry,
} from "./agent-policy.js";
// UEE-3 — the deterministic execution router: a pure policy that picks which
// ONE capability a model's proposal may route to, from the UEE-2 catalogue. It
// runs nothing, grants nothing and decides no approval; the executor still does.
export {
  routeExecution,
  MAX_ROUTE_CANDIDATES,
  type ExecutionRouteDecision,
  type ExecutionRouteRequest,
  type RoutingCatalogue,
  type RoutingRefusalReason,
  type RoutingSurface,
  type RoutingVerdict,
} from "./execution-router.js";
// Task Planner V1.1 — is this turn a request to PERFORM work? Pure
// heuristic, no model call, same shape as the pending-action detector.
export { detectWorkRequest, type WorkRequest } from "./work-request-detector.js";
// VO-3.1 — which agent a task is assigned to, from the tool it runs. Pure.
// Attribution for the task record and the office, never execution authority.
export {
  assignAgentForTool,
  type TaskAssignment,
  type TaskAssignmentOptions,
  type TaskAssignmentReason,
} from "./task-assignment.js";
// S7.2 L5 — is this turn an explicit command about JARVIS's memory? Pure,
// closed patterns, default NONE; deleting still needs a confirmed pending action.
export { detectMemoryCommand } from "./memory-command-detector.js";
// Scheduler V1 — a closed grammar for explicit future times. Not a date parser.
export {
  parseSchedulePhrase,
  mentionsVagueTime,
  mentionsExplicitTime,
  SCHEDULE_ZONE,
  type SchedulePhrase,
} from "./schedule-phrase.js";

export {
  rankAgentCandidates,
  isAmbiguous,
  isMetaAdsQuery,
  looksLikeBrowsingRequest,
  type RouteCandidate,
} from "./agent-router.js";

export {
  shouldRetrieveKnowledge,
  selectKnowledgeChunks,
  formatKnowledgeBlock,
  describeSource,
  DEFAULT_MAX_KNOWLEDGE_CHUNKS,
  DEFAULT_KNOWLEDGE_MIN_SCORE,
  DEFAULT_KNOWLEDGE_BUDGET_CHARS,
} from "./knowledge-context.js";
