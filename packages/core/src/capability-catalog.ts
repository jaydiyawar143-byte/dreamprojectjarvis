// ---------------------------------------------------------------------------
// Capability metadata: how a registry tool id becomes something a person reads.
//
// THIS IS NOT A FEATURE LIST. The set of capabilities is whatever is registered
// in the running process; this file only supplies the human-facing label, the
// grouping and the gating integration for ids it recognises. A tool with no
// entry here still appears — grouped by its id prefix and labelled from its own
// description — because the failure being fixed was a hand-written list that
// disagreed with reality, and a lookup table that must be edited for a new tool
// to be visible would reproduce exactly that.
//
// The one thing genuinely declared here is PLANNED capability: a Google service
// with no provider client yet. That cannot be derived from the registry,
// because the whole point is that nothing is registered for it — and leaving it
// out entirely would be its own lie, since the OAuth foundation really does
// exist and the user really can connect it.
// ---------------------------------------------------------------------------

import type { CapabilityGroup } from "./types/capability.js";
import { GOOGLE_SERVICES } from "./integration-catalog.js";

export interface CapabilityMetadata {
  label: string;
  description: string;
  group: CapabilityGroup;
  /** The integration whose connection gates it, or null when nothing does. */
  integration: string | null;
  /** The Google sub-service whose granted scope additionally gates it. */
  googleService?: "gmail" | "drive" | "calendar" | "analytics" | "ads";
}

/**
 * Prefix → grouping and gating integration.
 *
 * Ordered longest-first at lookup time so `integration.` cannot be shadowed by
 * a shorter prefix. Everything in the repository's tool namespace is covered;
 * an unrecognised prefix falls through to `system` with no gate, which is the
 * conservative reading — ungated and unremarkable rather than falsely
 * attributed to a provider.
 */
const PREFIX_RULES: Array<{
  prefix: string;
  group: CapabilityGroup;
  integration: string | null;
  /**
   * The Google SUB-SERVICE whose scope gates this capability.
   *
   * Needed because "Google is connected" is not "Gmail is authorized": a user
   * can connect Google for Ads alone, and Gmail reads would then 403. The
   * capability report has to gate on the granted scope for the specific
   * service, not on the integration as a whole.
   */
  googleService?: "gmail" | "drive" | "calendar" | "analytics" | "ads";
}> = [
  { prefix: "integration.", group: "system", integration: null },
  // S8.4 — reviewed MCP tools: ungated reads, filed with JARVIS's own system tools.
  { prefix: "mcp.", group: "system", integration: null },
  // Phase 13 — write PLANNING. Longest prefix, so it is matched before the
  // bare `gmail.`/`drive.`/`calendar.` read rules below. Each is gated on the
  // same sub-service scope as its read counterpart, because a plan that
  // cannot be executed is not a capability.
  { prefix: "google.plan.gmail.", group: "google", integration: "google", googleService: "gmail" },
  { prefix: "google.plan.drive.", group: "google", integration: "google", googleService: "drive" },
  { prefix: "google.plan.calendar.", group: "google", integration: "google", googleService: "calendar" },
  // Phase 12 — real Workspace reads, each gated on its own granted scope.
  { prefix: "gmail.", group: "google", integration: "google", googleService: "gmail" },
  { prefix: "drive.", group: "google", integration: "google", googleService: "drive" },
  { prefix: "calendar.", group: "google", integration: "google", googleService: "calendar" },
  { prefix: "analytics.", group: "google", integration: "google", googleService: "analytics" },
  { prefix: "meta.", group: "advertising", integration: "meta" },
  { prefix: "google.", group: "google", integration: "google", googleService: "ads" },
  { prefix: "maps.", group: "maps", integration: "google-maps" },
  { prefix: "whatsapp.", group: "communication", integration: "whatsapp" },
  { prefix: "n8n.", group: "automation", integration: "n8n" },
  // Phase 18.2 — the n8n workflow library: observed through the same n8n connection.
  { prefix: "automation.library.", group: "automation", integration: "n8n" },
  // Phase 18.4 — planning against that library, and drafts kept in JARVIS.
  { prefix: "automation.workflow.", group: "automation", integration: "n8n" },
  { prefix: "automation.draft.", group: "automation", integration: "n8n" },
  { prefix: "browser.", group: "browser", integration: null },
  { prefix: "knowledge.", group: "knowledge", integration: null },
  { prefix: "data.", group: "system", integration: null },
  { prefix: "weather.", group: "ambient", integration: null },
  { prefix: "market.", group: "ambient", integration: null },
  { prefix: "system.", group: "ambient", integration: null },
  { prefix: "time.", group: "ambient", integration: null },
  { prefix: "tasks.", group: "ambient", integration: null },
  { prefix: "pdf.", group: "system", integration: null },
  { prefix: "document.", group: "knowledge", integration: null },
  { prefix: "web.", group: "browser", integration: null },
  // Phase 15 — the marketing workspace. Campaigns, content, research and
  // reports live in JARVIS's own store, so they are gated on nothing. The two
  // publishing ids are longer prefixes and so are matched first: a publish
  // posts through the Meta connection, and is exactly as available as that is.
  { prefix: "marketing.content.publish", group: "advertising", integration: "meta" },
  { prefix: "marketing.publish.", group: "advertising", integration: "meta" },
  { prefix: "marketing.", group: "advertising", integration: null },
];

/** Human labels for ids worth wording better than their raw description. */
const LABEL_OVERRIDES: Record<string, string> = {
  "meta.accounts": "List Meta ad accounts",
  "meta.campaigns": "List Meta campaigns",
  "meta.adsets": "List Meta ad sets",
  "meta.ads": "List Meta ads",
  "meta.insights": "Read Meta performance insights",
  "google.accounts": "List Google Ads accounts",
  "google.campaigns": "List Google Ads campaigns",
  "google.insights": "Read Google Ads insights",
  "maps.search": "Search places",
  "maps.nearby": "Find places near a location",
  "maps.geocode": "Resolve an address to coordinates",
  "maps.reverse.geocode": "Resolve coordinates to an address",
  "maps.current.location": "Read your current location",
  "maps.route": "Compute a route",
  "maps.distance": "Distance and travel time",
  "maps.place": "Look up place details",
  "whatsapp.send": "Send a WhatsApp message",
  "n8n.trigger": "Trigger an n8n workflow",
  "n8n.workflows.list": "See which n8n workflows you can run",
  "n8n.access.available": "See the workflows on your organization's n8n",
  "n8n.access.add": "Add a workflow to your own automations",
  "n8n.access.request": "Request access to a workflow",
  "n8n.access.mine": "See your workflow access",
  "n8n.access.requests": "See pending workflow access requests",
  "n8n.access.review": "Approve or reject a workflow access request",
  "n8n.access.assignments": "See members' workflows",
  "n8n.access.revoke": "Remove a member's workflow",
  "automation.library.search": "Search the n8n workflow library",
  "automation.library.status": "Check the n8n workflow library's sync status",
  "automation.library.sync": "Synchronize the n8n workflow library",
  "automation.workflow.match": "Find existing n8n workflows for an automation",
  "automation.draft.create": "Save a workflow draft",
  "automation.draft.revise": "Save a new version of a workflow draft",
  "automation.draft.get": "Read a workflow draft",
  "automation.draft.list": "List workflow drafts",
  "weather.current": "Current weather",
  "market.quote": "Market and crypto prices",
  "system.status": "This machine's telemetry",
  "trading.analyze": "NSE/BSE analysis, position size and charges",
  "time.now": "Current date and time",
  "tasks.list": "List your tasks",
  "tasks.create": "Add a to-do to your list",
  "tasks.update": "Update, complete or reopen a to-do",
  "data.csv.analyze": "Analyse a CSV file",
  // Integration management. These were the ids that leaked verbatim into
  // "What can you do?" — every one of them fell through to `?? toolId`, so the
  // answer literally read "integration.list, integration.status, …". They are
  // real, ungated capabilities and always registered, so the fix is to give
  // them the label they never had rather than to hide them.
  "integration.list": "See what is connected",
  "integration.status": "Check one integration's status",
  "integration.health": "Run an integration health check",
  "integration.permissions": "Review granted permissions",
  "integration.audit": "Read the integration audit trail",
  "integration.test": "Test an integration connection",
  "integration.validate": "Validate integration credentials",
  "integration.connect": "Connect an account",
  "integration.configure": "Configure an integration",
  "integration.reconnect": "Reconnect an expired integration",
  "integration.enable": "Switch an integration on",
  "integration.disable": "Switch an integration off",
  "integration.disconnect": "Disconnect an account",
  // Capability discovery itself.
  "capabilities.list": "Report what I can currently do",
  "capabilities.connected": "List connected integrations",
  "capabilities.integration": "Describe one integration's capabilities",
  "capabilities.permissions": "Summarise permissions",
  // UEE Phase 1E — a tool with no label here was shown by its registry id, which
  // a person must never be shown as a capability's name.
  "self.describe": "Describe JARVIS itself",
  "memory.list": "List what I remember about you",
  "task.create": "Create a task",
  "task.get": "Look up a task",
  "task.list": "List your tasks",
  "task.updateStatus": "Update a task's status",
  "meta.analyze": "Analyze Meta Ads performance",
  "meta.campaign.create": "Create a Meta campaign",
  "meta.campaign.pause": "Pause a Meta campaign",
  "meta.campaign.resume": "Resume a Meta campaign",
  "meta.campaign.budget.update": "Change a Meta campaign budget",
  "meta.adset.pause": "Pause a Meta ad set",
  "meta.adset.resume": "Resume a Meta ad set",
  "meta.adset.budget.update": "Change a Meta ad set budget",
  "meta.ad.pause": "Pause a Meta ad",
  "meta.ad.resume": "Resume a Meta ad",
  "browser.navigate": "Open a web page",
  "browser.inspect": "Inspect a web page",
  "browser.extract": "Extract text from a web page",
  "browser.screenshot": "Take a screenshot of a web page",
  "browser.click": "Click on a web page",
  "browser.type": "Type into a web page",
  "browser.select": "Choose an option on a web page",
  "browser.download": "Download a file from a web page",
  "browser.submit": "Submit a form on a web page",
  "browser.upload": "Upload a file to a web page",
  "desktop.app.launch": "Open an application on your computer",
  "desktop.input.type": "Type text on your computer",
  "automation.library.inspect": "Inspect a workflow in the library",
  "automation.library.allowlist.propose": "Propose adding a workflow to the trigger allow-list",
  // Phase 12
  "gmail.listUnread": "List unread Gmail",
  "gmail.search": "Search Gmail",
  "gmail.getMessage": "Read a Gmail message",
  "gmail.getThread": "Read a Gmail thread",
  "drive.searchFiles": "Search Google Drive",
  "drive.listRecentFiles": "List recent Drive files",
  "drive.getFileMetadata": "Get Drive file details",
  "calendar.listUpcomingEvents": "List upcoming calendar events",
  "calendar.getEvent": "Get calendar event details",
  "analytics.listProperties": "List Google Analytics properties",
  "analytics.runReport": "Read a Google Analytics report",
  // Phase 13 — every label says PREPARE or REQUEST, never the bare verb. A
  // capability list reading "Send an email" would imply JARVIS can send one on
  // request; it cannot, and the label is where that is first communicated.
  "google.plan.gmail.createDraft": "Prepare a Gmail draft (needs approval)",
  "google.plan.gmail.updateDraft": "Prepare a draft update (needs approval)",
  "google.plan.gmail.sendDraft": "Request approval to send an email",
  "google.plan.drive.createFolder": "Prepare a new Drive folder (needs approval)",
  "google.plan.drive.uploadFile": "Prepare a Drive upload (needs approval)",
  "google.plan.drive.moveFile": "Request approval to move a Drive file",
  "google.plan.drive.renameFile": "Request approval to rename a Drive file",
  "google.plan.calendar.createEvent": "Prepare a calendar event (needs approval)",
  "google.plan.calendar.updateEvent": "Prepare an event change (needs approval)",
  "google.plan.calendar.deleteEvent": "Request approval to delete an event",
  // Phase 15 — the marketing workspace. The publish label says what stands
  // between a request and a post, for the reason the Phase 13 labels do.
  "marketing.campaign.create": "Create a campaign workspace",
  "marketing.campaign.update": "Update a campaign workspace",
  "marketing.campaign.list": "List your campaign workspaces",
  "marketing.campaign.get": "Open a campaign workspace",
  "marketing.content.plan": "Save planned content to the calendar",
  "marketing.content.update": "Edit or reschedule a content item",
  "marketing.content.list": "Read the content calendar",
  "marketing.content.mark_published": "Record a post you published yourself",
  "marketing.publish.prepare": "Check whether a content item can be published",
  "marketing.content.publish": "Publish a content item (needs approval)",
  "marketing.publish.resolve": "Settle a publish whose outcome is not known (on the Marketing page)",
  "marketing.seo.audit": "Audit a web page's on-page SEO",
  "marketing.competitor.analyze": "Compare a competitor's web page",
  "marketing.research.list": "List saved SEO and competitor research",
  "marketing.report.generate": "Generate a performance or client report",
  "marketing.report.list": "List saved reports",
  "marketing.report.get": "Open a saved report",
  "marketing.recommendations": "Recommend what to do next in a workspace",
  "marketing.skill.guide": "Use the social media, content and ad copy guides",
};

export function groupForToolId(toolId: string): {
  group: CapabilityGroup;
  integration: string | null;
  googleService?: "gmail" | "drive" | "calendar" | "analytics" | "ads";
} {
  const match = [...PREFIX_RULES]
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find((rule) => toolId.startsWith(rule.prefix));

  if (!match) return { group: "system", integration: null };

  return {
    group: match.group,
    integration: match.integration,
    ...(match.googleService ? { googleService: match.googleService } : {}),
  };
}

/**
 * S8.4 — an MCP tool is shown by its reviewed tool name in words
 * (`mcp.docs.search_notes` → "Search notes"), never by its id.
 */
function mcpLabel(toolId: string): string | undefined {
  if (!toolId.startsWith("mcp.")) return undefined;
  const words = toolId.slice(toolId.lastIndexOf(".") + 1).replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : undefined;
}

/**
 * Metadata for one registered tool.
 *
 * `description` falls back to the tool's OWN description, which is why a new
 * tool needs no edit here to be discoverable — it just reads slightly more
 * technically until someone writes a friendlier label.
 */
export function describeCapability(
  toolId: string,
  toolDescription: string
): CapabilityMetadata {
  const { group, integration, googleService } = groupForToolId(toolId);
  return {
    ...(googleService ? { googleService } : {}),
    label: LABEL_OVERRIDES[toolId] ?? mcpLabel(toolId) ?? toolId,
    // Bounded: a tool description is authored in this repo, but the capability
    // report is shown to users and read by a model, and neither benefits from
    // three paragraphs.
    description: toolDescription.slice(0, 240),
    group,
    integration,
  };
}

// ---------------------------------------------------------------------------
// Planned capability
// ---------------------------------------------------------------------------

export interface PlannedCapability {
  id: string;
  label: string;
  description: string;
  group: CapabilityGroup;
  integration: string;
  access: "read" | "write";
}

/**
 * Google services whose OAuth foundation exists but whose provider client does
 * not. Derived from `GOOGLE_SERVICES[].implemented`, so marking a service
 * implemented in one place removes it from here automatically.
 *
 * Reported as PLANNED rather than omitted, because the user CAN connect these
 * and will reasonably ask what happens next; and reported as planned rather
 * than available, because JARVIS cannot actually read their mail.
 */
export function plannedCapabilities(): PlannedCapability[] {
  return GOOGLE_SERVICES.filter((service) => !service.implemented).map((service) => ({
    id: `google.${service.id}`,
    label: `${service.label} (planned)`,
    description: `${service.description} The OAuth scope model exists and the account can be connected, but this build has no ${service.label} client yet, so no action can run.`,
    group: "google" as CapabilityGroup,
    integration: "google",
    access: "read" as const,
  }));
}
