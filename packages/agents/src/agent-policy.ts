// ---------------------------------------------------------------------------
// Sprint 6.1 — Server-authoritative agent policies.
//
// This module is the ONLY place that decides which tools an agent may execute.
// It is static data compiled into the server: no model output, no request body
// and no database row can add an agent or widen an allowlist. The Orchestrator
// reads a policy from the registry — never from the agent instance — so an
// agent that misreports its own `tools` array changes nothing.
//
// Allowlists hold REGISTRY tool ids (`meta.insights`). The names handed to a
// model are sanitized (`meta-insights`, because OpenAI function names cannot
// contain dots), so every membership test resolves the sanitized spelling back
// to the registry id first. Skipping that step would let an agent reach a tool
// it does not own simply by returning the other spelling.
// ---------------------------------------------------------------------------

import type { AgentPolicy, ITool, ToolRegistry } from "@jarvis/core";
import {
  VOICE_REFUSED_TOOLS,
  BROWSER_READ_TOOL_IDS,
  BROWSER_ACTION_TOOL_IDS,
  DESKTOP_CHAT_TOOL_IDS,
  MARKETING_PUBLISH_TOOL_IDS,
  PROPOSAL_READ_TOOL_IDS,
  PROPOSAL_WORKSPACE_TOOL_IDS,
  MARKETING_READ_TOOL_IDS,
  MARKETING_RESEARCH_TOOL_IDS,
  MARKETING_SKILL_TOOL_IDS,
  MARKETING_WORKSPACE_TOOL_IDS,
  MCP_MANIFEST,
  mcpReadToolIds,
  WEB_RESEARCH_TOOL_IDS,
} from "@jarvis/core";

// ---------------------------------------------------------------------------
// Agent ids — the closed set. An id absent from here cannot be resolved.
// ---------------------------------------------------------------------------

export const AGENT_IDS = {
  general: "conversational-assistant",
  metaAds: "meta-ads-agent",
  googleAds: "google-ads-agent",
  knowledge: "knowledge-agent",
  analytics: "analytics-agent",
  automation: "automation-agent",
  communication: "communication-agent",
  browser: "browser-agent",
  location: "location-agent",
  // Phase 15 — the marketing workspace.
  marketing: "marketing-agent",
  // Phase 19.7 — a paired Windows computer.
  desktop: "desktop-agent",
} as const;

// ---------------------------------------------------------------------------
// Tool groups — named so a policy reads as a capability, not a string list.
// ---------------------------------------------------------------------------

/** Meta reads. Safe for any agent that only needs to observe ad state. */
export const META_READ_TOOLS = [
  "meta.accounts",
  "meta.campaigns",
  "meta.adsets",
  "meta.ads",
  "meta.insights",
  // Phase 11.10 — the on-demand analysis tool. READ_ONLY on the surface, but
  // it forwards through the shared AnalysisGenerator which itself executes the
  // reads above (same authorization) and only ever PERSISTS a bounded PROPOSED
  // recommendation. It is granted with the reads, never with the writes.
  "meta.analyze",
] as const;

/**
 * Meta writes. Every one is EXTERNAL_SIDE_EFFECT or higher and therefore
 * approval-gated by `ToolApprovalService`; the allowlist decides WHO may
 * propose them, the approval boundary decides whether they run.
 */
export const META_WRITE_TOOLS = [
  "meta.campaign.pause",
  "meta.campaign.resume",
  "meta.adset.pause",
  "meta.adset.resume",
  "meta.ad.pause",
  "meta.ad.resume",
  "meta.campaign.budget.update",
  "meta.adset.budget.update",
  "meta.campaign.create",
] as const;

/** Google Ads is read-only as of Sprint 5.2 — there is no write tool to grant. */
export const GOOGLE_READ_TOOLS = [
  "google.accounts",
  "google.campaigns",
  "google.insights",
] as const;

/** Local analysis helpers: no network, no side effect. */
export const ANALYSIS_TOOLS = ["data.csv.analyze"] as const;

/**
 * Maps reads. Every one is READ_ONLY — a map query changes nothing anywhere.
 *
 * Granted to the general assistant as well as the location agent, because
 * "how far is Gondia" arrives mid-conversation about something else at least
 * as often as it arrives on its own, and the fallback agent going tool-less
 * for it would just produce a guessed distance.
 */
export const MAPS_TOOLS = [
  "maps.search",
  "maps.nearby",
  "maps.geocode",
  "maps.reverse.geocode",
  "maps.current.location",
  "maps.route",
  "maps.distance",
  "maps.place",
] as const;

/**
 * Capability discovery.
 *
 * Granted to EVERY agent, without exception. "What can you do?" is not a
 * domain question — it arrives on whichever agent the router happened to pick,
 * and an agent without this tool answers it from its own system prompt. That is
 * precisely the failure this group exists to remove: the fallback agent's
 * prompt described one provider, so every capability question returned that
 * provider's feature list regardless of what was registered or connected.
 *
 * All READ_ONLY. Asking what you can do changes nothing, and none of these can
 * execute the capabilities they describe.
 */
export const CAPABILITY_TOOLS = [
  "capabilities.list",
  "capabilities.connected",
  "capabilities.integration",
  "capabilities.permissions",
] as const;

/**
 * Google Workspace READS — Phase 12.
 *
 * Real Gmail, Drive and Calendar access, all READ_ONLY. There is no write tool
 * in this group and no write scope behind it: this phase cannot send mail,
 * delete a file or create an event, and the absence is structural rather than
 * a policy choice made here.
 *
 * Granted to the general assistant (where "meri unread emails dikhao" lands,
 * since it matches no domain signal) and to the Google Ads agent (which is
 * where anything naming Google may route). Not granted to the Meta, WhatsApp,
 * n8n or browser agents: none of them has business reading the user's mail.
 */
export const GOOGLE_WORKSPACE_TOOLS = [
  "gmail.listUnread",
  "gmail.search",
  "gmail.getMessage",
  "gmail.getThread",
  "drive.searchFiles",
  "drive.listRecentFiles",
  "drive.getFileMetadata",
  "calendar.listUpcomingEvents",
  "calendar.getEvent",
  "analytics.listProperties",
  "analytics.runReport",
] as const;

/**
 * Google write PLANNING — Phase 13.
 *
 * These tools PLAN. None of them can perform a Google write: the port they
 * hold has no execute method, so granting them cannot grant the ability to
 * send an email, move a file or delete an event.
 *
 * Execution is not a tool at all. It happens when a human approves the row a
 * plan created, consumed atomically through the REST approval path — which is
 * why there is no `GOOGLE_WRITE_EXECUTE_TOOLS` group here to grant, and could
 * not be.
 *
 * Granted to the general assistant (where "Priya ko email likho" lands) and to
 * the Google Ads agent (where anything naming Google may route). NOT granted
 * to the Meta, WhatsApp, n8n, browser or knowledge agents: none of them has
 * business drafting the user's mail or touching their calendar.
 */
export const GOOGLE_WRITE_PLAN_TOOLS = [
  "google.plan.gmail.createDraft",
  "google.plan.gmail.updateDraft",
  "google.plan.gmail.sendDraft",
  "google.plan.drive.createFolder",
  "google.plan.drive.uploadFile",
  "google.plan.drive.moveFile",
  "google.plan.drive.renameFile",
  "google.plan.calendar.createEvent",
  "google.plan.calendar.updateEvent",
  "google.plan.calendar.deleteEvent",
] as const;

/**
 * Integration management READS.
 *
 * Every one is READ_ONLY and answers a question about JARVIS's own
 * configuration rather than about a provider's data. Granted broadly — to the
 * general assistant and to every domain agent — because "is Google still
 * connected?" arrives in the middle of a conversation about campaigns at least
 * as often as it arrives on its own, and an agent that cannot check will answer
 * from the conversation instead of from the system.
 *
 * `integration.test` is here despite reaching a provider: every connection test
 * in this system is a read that sends nothing and changes nothing, and putting
 * a diagnostic behind an approval would mean a user debugging a broken
 * connection needs a second person to let them look at it.
 */
export const INTEGRATION_READ_TOOLS = [
  "integration.list",
  "integration.status",
  "integration.health",
  "integration.permissions",
  "integration.audit",
  "integration.test",
  "integration.validate",
] as const;

/**
 * Integration management CHANGES.
 *
 * Granted narrowly — to the general assistant, which is where setup
 * conversations actually happen, and to the domain agents for their own
 * provider. A Meta agent has no business disconnecting Google.
 *
 * `integration.disconnect` is EXTERNAL_SIDE_EFFECT and approval-gated in its
 * own definition: this allowlist decides who may PROPOSE it, the approval
 * boundary decides whether it runs. The others write only to our own encrypted
 * store and reach no provider.
 */
export const INTEGRATION_WRITE_TOOLS = [
  "integration.connect",
  "integration.configure",
  "integration.reconnect",
  "integration.enable",
  "integration.disable",
  "integration.disconnect",
] as const;

/**
 * Ambient reads: the weather, a market price, this machine's telemetry.
 *
 * READ_ONLY, and granted to the general assistant for the same reason the maps
 * tools are: these questions arrive in the middle of other conversations. "aaj
 * Solana ka kya price hai?" is not a session with a market agent, it is one
 * sentence — and an assistant that cannot look the number up is an assistant
 * that answers from memory, which for a live price means answering wrongly.
 */
export const AMBIENT_TOOLS = [
  "weather.current",
  "market.quote",
  "system.status",
  "time.now",
  // Reads the CALLER's own tasks and nothing else — the owner is the
  // authenticated user, not a parameter. READ_ONLY: listing is granted here,
  // and creating or completing a task still goes through the write path and
  // its approval gate, exactly as it did before.
  "tasks.list",
] as const;

/**
 * Indian equity analysis: position size, risk-reward, charges, daily technicals.
 * One READ_ONLY tool. It places no order.
 */
export const TRADING_TOOLS = ["trading.analyze"] as const;

/**
 * Creating a to-do on the user's own list ("create three high-priority tasks").
 *
 * Granted to the GENERAL assistant only, for the reason `TASK_TOOLS` is: writing
 * to a person's list is a conversation with the assistant, not something a
 * specialist does mid-run. The router sends a task-management request there
 * (`TASK_MANAGEMENT_SIGNALS`) even when it also mentions marketing words, so a
 * specialist that has no such tool is never left to improvise with the nearest
 * one it does have. LOW_IMPACT, own store, no approval — like `task.create`.
 */
export const TODO_WRITE_TOOLS = ["tasks.create", "tasks.update"] as const;

/**
 * Phase B — which n8n workflows can run for this person, and whether n8n can be
 * used at all. Read-only and about the CALLER's own registered workflows, so it
 * is granted to the general assistant as well as the automation agent: a
 * question like "can you run my report workflow?" must get an honest answer
 * ("n8n is not set up", "you have no workflows") even where the automation
 * agent is not registered. It runs nothing — `n8n.trigger` stays with the
 * automation agent alone, behind approval.
 */
export const N8N_DISCOVERY_TOOLS = ["n8n.workflows.list"] as const;

/**
 * Core V1 — managing the work JARVIS has been asked to hold on to.
 *
 * Granted to the GENERAL assistant only, deliberately. "Remember this as a
 * task" is a conversation with the assistant, not a Meta Ads request or a
 * browsing session, and a specialist that could quietly create tasks mid-run
 * would be doing something the user never asked for. If a domain agent later
 * needs to record its own follow-up, that is a grant made on purpose, not one
 * inherited by default.
 *
 * The two writes reach JARVIS's own store only — no provider, no spend — so
 * they are LOW_IMPACT and ungated, the same treatment integration writes get.
 */
export const TASK_TOOLS = [
  "task.create",
  "task.list",
  "task.get",
  "task.updateStatus",
] as const;

/**
 * Core V1 — JARVIS describing itself: build, environment, model, and a count
 * of what it can currently do. Read-only, and granted to every agent for the
 * same reason CAPABILITY_TOOLS are: "what are you?" is a question any
 * conversation can reach, and an agent that cannot answer it will invent one.
 */
export const SELF_TOOLS = ["self.describe"] as const;

/**
 * S7.2 L5 — reading the user's own memories. READ_ONLY, and granted to the
 * general assistant only: "what do you remember about my captions?" is a
 * conversation with the assistant.
 *
 * The memory tools that DELETE (`memory.forget`, `memory.forget_all`) are
 * deliberately in no group and on no allowlist. No model can propose one:
 * they run only when the user confirms a pending action that the chat
 * route's memory-command path created from the user's own words.
 */
export const MEMORY_READ_TOOLS = ["memory.list"] as const;

/**
 * S8.4 — reviewed MCP tools. READ_ONLY and OWNER/ADMIN-only by S8.1's rules,
 * and granted to the general assistant alone.
 *
 * Never written out by hand: the group is exactly the enabled tools of the
 * reviewed manifest (`MCP_MANIFEST` in core), so a tool is grantable only by
 * being reviewed into it — and a manifest that is not valid grants nothing.
 * It holds the reviewed servers' tools (S8.8: dates and units). Registration
 * is separate and switched off by default (JARVIS_MCP_ENABLED); a granted tool
 * that is not registered can be offered to no model.
 */
export const MCP_READ_TOOLS: readonly string[] = mcpReadToolIds(MCP_MANIFEST);

/**
 * Phase 15 — the marketing workspace, in four groups that are granted
 * separately because they are not the same kind of thing.
 *
 * The ids themselves live in core (`types/marketing.ts`), beside the contracts
 * that define them, the same way the browser ids do; the groups are restated
 * here by name so a policy reads as a capability.
 *
 *   MARKETING_READ_TOOLS       reads of JARVIS's own marketing store.
 *   MARKETING_WORKSPACE_TOOLS  writes to that store — a draft saved, a date
 *                              moved, a report generated. LOW_IMPACT and
 *                              ungated, like `task.create`: nothing leaves
 *                              JARVIS, and saving is never publishing.
 *   MARKETING_RESEARCH_TOOLS   one bounded read of a public page each.
 *                              READ_ONLY. Registered only where the operator
 *                              has switched page reads on.
 *   MARKETING_PUBLISH_TOOLS    the publish check (a read) and the publish
 *                              itself — EXTERNAL_SIDE_EFFECT and approval-gated
 *                              in its own definition. Registered only where a
 *                              publisher exists.
 */
export const MARKETING_READ_TOOLS: readonly string[] = MARKETING_READ_TOOL_IDS;
export const MARKETING_WORKSPACE_TOOLS: readonly string[] = MARKETING_WORKSPACE_TOOL_IDS;
export const MARKETING_RESEARCH_TOOLS: readonly string[] = MARKETING_RESEARCH_TOOL_IDS;

/**
 * Reliability Fix 01 — public web research.
 *
 * The general assistant is the routing fallback: "look this up", "what does
 * their official site say" and every question the router cannot place arrive
 * here, so this is the agent that must be able to search. The marketing agent
 * gets it too because page research is its work. It is READ_ONLY and reaches
 * the web only through `PublicPageFetcher`, so the same navigation policy and
 * the same `BROWSER_ENABLED` switch apply. Registration is still conditional
 * on that switch (the container), which is why the id is also named in the
 * switched-off map there.
 */
export const WEB_RESEARCH_TOOLS: readonly string[] = WEB_RESEARCH_TOOL_IDS;
export const MARKETING_PUBLISH_TOOLS: readonly string[] = MARKETING_PUBLISH_TOOL_IDS;
/**
 * The written social, content and ad copy guides. READ_ONLY. Marketing agent
 * only: the general assistant has no room left in the model's tool budget.
 */
export const MARKETING_SKILL_TOOLS: readonly string[] = MARKETING_SKILL_TOOL_IDS;

/**
 * Proposals — client proposals. The reads and the one own-store write
 * (`proposal.create` saves a draft; nothing is sent to anyone). The page's
 * settings tools are on NO agent's allowlist: they carry bank details.
 */
export const PROPOSAL_TOOLS: readonly string[] = [...PROPOSAL_READ_TOOL_IDS, ...PROPOSAL_WORKSPACE_TOOL_IDS];

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

function policy(p: AgentPolicy): AgentPolicy {
  return Object.freeze({
    ...p,
    allowedTools: Object.freeze([...p.allowedTools]),
    requiredPermissions: Object.freeze([...p.requiredPermissions]),
  });
}

/**
 * The general assistant keeps the broad tool surface it has held since Sprint 1.
 *
 * Narrowing it is not the lever that buys safety here: it is the fallback for
 * every unrouted message, so anything removed simply becomes unreachable rather
 * than becoming safer, and every write in the list is approval-gated anyway.
 * The least-privilege gain in Sprint 6 comes from the SPECIALIZED agents being
 * narrow — a Meta request now runs on an agent that cannot touch WhatsApp or
 * n8n at all, which was not true before.
 */
const GENERAL_POLICY = policy({
  agentId: AGENT_IDS.general,
  domain: "general",
  allowedTools: [
    ...META_READ_TOOLS,
    ...META_WRITE_TOOLS,
    ...GOOGLE_READ_TOOLS,
    ...ANALYSIS_TOOLS,
    ...MAPS_TOOLS,
    ...AMBIENT_TOOLS,
    ...TRADING_TOOLS,
    // Setup conversations land here: "Google connect karo" matches no domain
    // signal, so the fallback is the agent that has to be able to do it.
    ...INTEGRATION_READ_TOOLS,
    ...INTEGRATION_WRITE_TOOLS,
    ...CAPABILITY_TOOLS,
    ...SELF_TOOLS,
    // Core V1 — only the general assistant may record work. "Remember this as
    // a task" is a conversation with the assistant, not a domain request.
    ...TASK_TOOLS,
    ...TODO_WRITE_TOOLS,
    ...N8N_DISCOVERY_TOOLS,
    ...GOOGLE_WORKSPACE_TOOLS,
    ...GOOGLE_WRITE_PLAN_TOOLS,
    // S7.2 L5 — read-only. Deleting a memory is never an agent's tool.
    ...MEMORY_READ_TOOLS,
    // S8.4 — reviewed MCP tools, read-only. No other agent receives them.
    ...MCP_READ_TOOLS,
    // Phase 15 — the marketing workspace, WITHOUT publishing. "What is on my
    // content calendar?" and "save that as a post idea" arrive on the fallback
    // agent whenever the router sees no marketing phrase, and an assistant
    // with no tool for them answers from nothing. The two publish tools are
    // deliberately absent: like `whatsapp.send` and `n8n.trigger`, posting in
    // public is held by one agent, so a request has to be recognisably about
    // publishing before a post can even be proposed.
    ...MARKETING_READ_TOOLS,
    ...MARKETING_WORKSPACE_TOOLS,
    ...MARKETING_RESEARCH_TOOLS,
    // Reliability Fix 01 — "look it up on the web" is an unrouted request, so
    // it lands on the fallback agent. Without this grant the tool could exist
    // in the registry and still be refused for the one agent that needs it.
    ...WEB_RESEARCH_TOOLS,
    // Proposals — "Legaacy ke liye Growth proposal banao" is a conversation
    // with the assistant as often as with the marketing agent.
    ...PROPOSAL_TOOLS,
  ],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "General conversational assistant, capability discovery, integration management, and routing fallback",
});

const META_ADS_POLICY = policy({
  agentId: AGENT_IDS.metaAds,
  domain: "meta-ads",
  allowedTools: [...META_READ_TOOLS, ...META_WRITE_TOOLS, ...INTEGRATION_READ_TOOLS, ...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Meta Ads domain expert: read, analyze, recommend, propose approval-gated writes",
});

const GOOGLE_ADS_POLICY = policy({
  agentId: AGENT_IDS.googleAds,
  domain: "google-ads",
  // "Google Ads reconnect karo" routes HERE, not to the general assistant, so
  // this agent needs the management verbs for its own provider or the request
  // dead-ends on an agent that can see the problem and not fix it.
  allowedTools: [
    ...GOOGLE_READ_TOOLS,
    ...INTEGRATION_READ_TOOLS,
    ...INTEGRATION_WRITE_TOOLS,
    ...CAPABILITY_TOOLS,
    ...SELF_TOOLS,
    ...GOOGLE_WORKSPACE_TOOLS,
    ...GOOGLE_WRITE_PLAN_TOOLS,
  ],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Google Ads domain agent over the Sprint 5.2 read-only provider, including its connection lifecycle",
});

/**
 * The knowledge agent holds NO tools on purpose.
 *
 * Retrieval already happened before the agent ran: the Orchestrator embeds the
 * query and injects the matching passages as context. Giving this agent a
 * retrieval tool would mean a second, model-chosen search over the same index
 * — a duplicate RAG path with no gate on what it asks for.
 */
const KNOWLEDGE_POLICY = policy({
  agentId: AGENT_IDS.knowledge,
  domain: "knowledge",
  // Capability discovery only. Retrieval already happened before this agent
  // ran, so it still owns no search tool — but a capability question landing
  // here must reach the registry rather than this agent's prompt.
  allowedTools: [...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Answers from the user's own indexed documents, with source attribution",
});

/**
 * Analytics reads across ad platforms but owns no writes at all — an insight
 * that needs an action hands off to the domain agent that owns the write.
 */
const ANALYTICS_POLICY = policy({
  agentId: AGENT_IDS.analytics,
  domain: "analytics",
  allowedTools: [
    ...META_READ_TOOLS,
    ...GOOGLE_READ_TOOLS,
    // GA4 reads: "analytics" and "trend" questions route here.
    "analytics.listProperties",
    "analytics.runReport",
    ...ANALYSIS_TOOLS,
    ...INTEGRATION_READ_TOOLS,
    ...CAPABILITY_TOOLS,
    ...SELF_TOOLS,
  ],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Cross-platform KPI analysis, period comparison and anomaly explanation (read-only)",
});

/**
 * `requiredPermissions` mirrors what `n8n.trigger` itself demands
 * (`read` + `write`), rather than exceeding it.
 *
 * An agent floor stricter than its own tools would not add safety — the tool
 * check still runs either way — it would just make the agent unreachable for
 * roles that are perfectly entitled to the underlying capability, and push
 * those users onto the general assistant instead.
 */
const AUTOMATION_POLICY = policy({
  agentId: AGENT_IDS.automation,
  domain: "automation",
  allowedTools: [
    "n8n.trigger",
    ...N8N_DISCOVERY_TOOLS,
    // n8n B.3 — who may use which workflow. The changes (add, review, revoke)
    // each wait for the actor's own confirmation.
    "n8n.access.available",
    "n8n.access.add",
    "n8n.access.request",
    "n8n.access.mine",
    "n8n.access.requests",
    "n8n.access.review",
    "n8n.access.assignments",
    "n8n.access.revoke",
    // Phase 18.2 — the workflow library, through the one AutomationLibraryService.
    // Observations only: none of them activates, edits or runs a workflow.
    "automation.library.search",
    "automation.library.status",
    "automation.library.sync",
    // Phase 18.3B — inspect one entry (read-only) and propose it for the
    // trigger allow-list (an approval; nothing changes). The change itself,
    // automation.library.allowlist.add, is on no agent's allowlist.
    "automation.library.inspect",
    "automation.library.allowlist.propose",
    // Phase 18.4 — planning: match a request against the library (read-only)
    // and keep drafts in JARVIS (its own store). None reaches n8n, none needs
    // an approval, and nothing deploys, activates or runs a draft.
    "automation.workflow.match",
    "automation.draft.create",
    "automation.draft.revise",
    "automation.draft.get",
    "automation.draft.list",
    ...INTEGRATION_READ_TOOLS,
    ...CAPABILITY_TOOLS,
    ...SELF_TOOLS,
  ],
  requiredPermissions: ["read", "write"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Triggers pre-registered n8n workflows behind the approval boundary",
});

const COMMUNICATION_POLICY = policy({
  agentId: AGENT_IDS.communication,
  domain: "communication",
  allowedTools: ["whatsapp.send", ...INTEGRATION_READ_TOOLS, ...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read", "write"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Handles inbound WhatsApp context and proposes approval-gated outbound replies",
});

/**
 * Sprint 7 — controlled browsing.
 *
 * The reads are open and the six actions are approval-gated, which is what the
 * `writesRequireApproval` flag below enforces a second time: even if a browser
 * tool were ever registered with `requiresApproval: false`, the Orchestrator
 * would refuse it for carrying a non-READ_ONLY risk.
 *
 * The permission floor is `["read", "write"]` like the other two agents that
 * can act on the outside world. It is not stricter than the tools it holds —
 * a stricter floor would not add safety, since the per-tool check runs anyway,
 * and would only push entitled users onto the general assistant.
 */
const BROWSER_POLICY = policy({
  agentId: AGENT_IDS.browser,
  domain: "browser",
  allowedTools: [...BROWSER_READ_TOOL_IDS, ...BROWSER_ACTION_TOOL_IDS, ...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read", "write"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Reads public web pages and proposes approval-gated interactions with them",
});

/**
 * Maps, places and routing.
 *
 * Read-only throughout, so `writesRequireApproval` has nothing to gate here —
 * it stays true because a policy that declares otherwise would silently widen
 * if a write tool were ever added to this domain.
 *
 * The permission floor is `["read"]`, matching the tools. Location is sensitive
 * but it is not a WRITE: reading where the user already told the browser they
 * are does not change anything, and requiring `write` would lock read-only
 * roles out of asking for a distance.
 *
 * Tenant isolation is NOT enforced here. It is enforced one level down, in the
 * tools: coordinates are resolved from `context.userId`, never from a model
 * parameter, so no allowlist decision can expose one user's position to another.
 */
const LOCATION_POLICY = policy({
  agentId: AGENT_IDS.location,
  domain: "location",
  allowedTools: [...MAPS_TOOLS, ...INTEGRATION_READ_TOOLS, ...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description: "Maps, place search, routing, distance and travel time over Google Maps Platform",
});

/**
 * Phase 15 — the marketing workspace.
 *
 * The only agent that holds `marketing.content.publish`. The grant decides who
 * may PROPOSE a post; the tool's own approval gate decides whether it runs, and
 * `writesRequireApproval` enforces that a second time — were the tool ever
 * registered ungated, the Orchestrator would still refuse it here.
 *
 * It reads the Meta ad account (a report and an analysis are asked for in the
 * same breath as a content plan) and holds NO Meta write: pausing an ad or
 * moving a budget belongs to the Meta Ads agent. An analysis that implies one
 * names it and stops.
 *
 * The permission floor is `["read"]`, matching its tools, not `["read",
 * "write"]`. Most of what this agent does is reading — a calendar, a report,
 * a page — and a viewer is entitled to all of it. Every write here checks
 * `write` for itself, so a stricter floor would add no safety and would only
 * send a viewer asking "what is going out this week?" to an agent with fewer
 * tools for the question.
 */
const MARKETING_POLICY = policy({
  agentId: AGENT_IDS.marketing,
  domain: "marketing",
  allowedTools: [
    ...MARKETING_READ_TOOLS,
    ...MARKETING_WORKSPACE_TOOLS,
    ...MARKETING_RESEARCH_TOOLS,
    ...WEB_RESEARCH_TOOLS,
    ...MARKETING_PUBLISH_TOOLS,
    ...MARKETING_SKILL_TOOLS,
    ...PROPOSAL_TOOLS,
    ...META_READ_TOOLS,
    ...INTEGRATION_READ_TOOLS,
    ...CAPABILITY_TOOLS,
    ...SELF_TOOLS,
  ],
  requiredPermissions: ["read"],
  writesRequireApproval: true,
  clientSelectable: true,
  description:
    "Marketing workspace: campaign planning, the content calendar, page research, reporting, recommendations and approval-gated publishing",
});

/**
 * Phase 19.7 — the owner's paired Windows computer.
 *
 * Only this agent holds a desktop tool, and it holds nothing that reads the
 * outside world: no browser, no knowledge, no integration read. The capability
 * tools every agent has describe JARVIS itself, and bring in nobody's words.
 * What can act on a real computer and what can read a stranger's words are kept
 * in different agents, so a page cannot talk the agent that has the tools. No
 * client may select it: it is reached only by what the owner's message says.
 *
 * Both tools are approval-gated, and the orchestrator holds each proposal to
 * the owner's own message before an approval exists. The Computer Control
 * page's clicks and named keys have no tool at all.
 */
const DESKTOP_POLICY = policy({
  agentId: AGENT_IDS.desktop,
  domain: "desktop",
  allowedTools: [...DESKTOP_CHAT_TOOL_IDS, ...CAPABILITY_TOOLS, ...SELF_TOOLS],
  requiredPermissions: ["read", "write"],
  writesRequireApproval: true,
  clientSelectable: false,
  description: "Proposes opening approved applications and typing approved text on the owner's paired Windows computer",
});

/** The complete, immutable policy set. */
export const AGENT_POLICIES: Readonly<Record<string, AgentPolicy>> = Object.freeze({
  [AGENT_IDS.general]: GENERAL_POLICY,
  [AGENT_IDS.metaAds]: META_ADS_POLICY,
  [AGENT_IDS.googleAds]: GOOGLE_ADS_POLICY,
  [AGENT_IDS.knowledge]: KNOWLEDGE_POLICY,
  [AGENT_IDS.analytics]: ANALYTICS_POLICY,
  [AGENT_IDS.automation]: AUTOMATION_POLICY,
  [AGENT_IDS.communication]: COMMUNICATION_POLICY,
  [AGENT_IDS.browser]: BROWSER_POLICY,
  [AGENT_IDS.location]: LOCATION_POLICY,
  [AGENT_IDS.marketing]: MARKETING_POLICY,
  [AGENT_IDS.desktop]: DESKTOP_POLICY,
});

/** A3 — tools only a person's Confirm on an approval card may start. */
const CARD_ONLY_TOOLS: ReadonlySet<string> = new Set(["n8n.trigger"]);

/**
 * S8.4 — the tools a background task may plan and run: everything any agent
 * may call, except the MCP group. An MCP tool is granted for a conversation
 * with the general assistant, with a person present; S8 v1 keeps it out of
 * unattended, scheduled work.
 *
 * Phase 18.3A — and except the tools speech may not start
 * (`VOICE_REFUSED_TOOLS`). A task can be scheduled by a spoken turn and run
 * later, when that turn — and its input mode — is gone; such a tool must not
 * be reachable through a path that cannot carry the mode with it. They stay
 * reachable from their own surfaces, where the mode is present.
 */
export function schedulableToolIds(): ReadonlySet<string> {
  // A3 — a workflow runs only from its approval card's Confirm, so it is no
  // task's work: not planned, not run from the Tasks page, not scheduled.
  const mcp = new Set(MCP_READ_TOOLS);
  const spokenNever = new Set(Object.keys(VOICE_REFUSED_TOOLS));
  return new Set(
    Object.values(AGENT_POLICIES)
      .flatMap((policy) => [...policy.allowedTools])
      .filter((id) => !mcp.has(id) && !spokenNever.has(id) && !CARD_ONLY_TOOLS.has(id))
  );
}

export function getAgentPolicy(agentId: string): AgentPolicy | undefined {
  return Object.prototype.hasOwnProperty.call(AGENT_POLICIES, agentId)
    ? AGENT_POLICIES[agentId]
    : undefined;
}

// ---------------------------------------------------------------------------
// Tool-name resolution
// ---------------------------------------------------------------------------

/**
 * Mirrors the sanitisation the API applies before handing tools to a model.
 * Kept here as well so allowlist checks never depend on the caller having
 * threaded a reverse map through.
 */
export function sanitizeToolName(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "-");
}

/**
 * Whether `requestedToolId` — in either spelling — names a tool on `allowed`.
 *
 * Both directions are checked: the registry id as-is, and the sanitized form of
 * each allowed id compared against the request. A tool id that sanitizes into
 * another allowed id cannot be exploited, because the comparison is against the
 * allowlist rather than against the whole registry.
 */
export function isToolAllowed(
  requestedToolId: string,
  allowed: readonly string[]
): boolean {
  if (allowed.includes(requestedToolId)) return true;
  return allowed.some((id) => sanitizeToolName(id) === requestedToolId);
}

/** Resolves either spelling to the registry id, or null when not allowed. */
export function resolveAllowedToolId(
  requestedToolId: string,
  allowed: readonly string[]
): string | null {
  if (allowed.includes(requestedToolId)) return requestedToolId;
  return allowed.find((id) => sanitizeToolName(id) === requestedToolId) ?? null;
}

// ---------------------------------------------------------------------------
// Scoped registry — Sprint 6.9, least privilege for the agent's own lookups
// ---------------------------------------------------------------------------

/**
 * A `ToolRegistry` view restricted to one policy's allowlist.
 *
 * The Meta Ads agent calls `toolRegistry.get("meta.accounts")` directly during
 * `process()` to build its server-authoritative account context, so handing
 * agents the full registry would hand every agent every provider. This wrapper
 * is what an agent receives in its `AgentContext`: `get` returns undefined for
 * anything off-policy and `getAll` lists only what the agent owns, so an agent
 * cannot even enumerate the tools it is not allowed to use.
 */
export function scopedToolRegistry(
  registry: ToolRegistry,
  allowed: readonly string[],
  /**
   * Integration Reliability Stage 2 — registry ids to leave out of THIS view
   * because the user's switch for their integration is off or unverifiable.
   * `get` answers undefined for them, which is how the two agents that look a
   * tool up directly (they run it past the executor) are kept from reaching a
   * provider; `getAll` omits them so the model is not offered them either. The
   * set is computed per turn by the orchestrator. Absent: nothing is withheld.
   */
  withheld?: ReadonlySet<string>
): ToolRegistry {
  return {
    get(toolId: string): ITool | undefined {
      const resolved = resolveAllowedToolId(toolId, allowed);
      if (resolved === null) return undefined;
      if (withheld?.has(resolved)) return undefined;
      return registry.get(resolved);
    },
    getAll(): ITool[] {
      return registry
        .getAll()
        .filter((t) => isToolAllowed(t.id, allowed) && !withheld?.has(t.id));
    },
  };
}
