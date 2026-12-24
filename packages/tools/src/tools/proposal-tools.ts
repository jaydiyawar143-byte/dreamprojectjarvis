// ---------------------------------------------------------------------------
// Proposals — client proposals, from a sentence or from the Proposals page.
//
//   READS (READ_ONLY)
//     proposal.list            the caller's saved proposals
//     proposal.get             one saved proposal: services, totals, and the
//                              builder state the page opens it with
//
//   WRITES TO JARVIS'S OWN STORE (LOW_IMPACT, no approval)
//     proposal.create          price and save a proposal. Nothing is sent to
//                              anyone: the owner opens it on the Proposals
//                              page and downloads the PDF or Word file.
//
//   THE PAGE'S OWN (on NO agent's allowlist)
//     proposal.settings.get    rates, team, social links and the payment
//                              details printed on proposals
//     proposal.settings.update a person's change to them
//
// THE PORT IS THE WHOLE BOUNDARY, as for the marketing tools: these classes
// hold one object — implemented over ProposalService at the composition root —
// and nothing else. `context.userId` IS THE OWNER; no schema below has a user
// id, so no sentence can reach someone else's proposals or settings.
//
// PRICES COME FROM THE CATALOGUE AND THE OWNER'S SETTINGS, never from a model.
// A model names services by id; a negotiated price is accepted only as a
// number the user stated. An id that is not in the catalogue is refused and
// listed back, never guessed at.
// ---------------------------------------------------------------------------

import {
  PROPOSAL_CATALOG,
  PROPOSAL_INDUSTRIES,
  PROPOSAL_PACKAGES,
  PROPOSAL_RATE_UNSET,
  PROPOSAL_STATUSES,
  PROPOSAL_TOOL_IDS,
  formatProposalMoney,
  type ProposalResult,
  type ProposalSettings,
  type ProposalSummaryView,
  type ProposalView,
  type RiskLevel,
  type ToolContext,
  type ToolParameter,
  type ToolPermission,
  type ToolResult,
} from "@jarvis/core";
import { BaseTool } from "../base-tool.js";

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/** What a call carries besides its parameters. None of it is model-supplied. */
export interface ProposalCallContext {
  traceId?: string;
  /** An agent acting in a conversation, or a person at the page. */
  actor: "jarvis" | "user";
}

/** What the tools may do. Implemented over ProposalService at the composition root. */
export interface ProposalPort {
  getSettings(userId: string, ctx: ProposalCallContext): Promise<ProposalResult<{ role: "admin"; settings: ProposalSettings }>>;
  updateSettings(userId: string, settings: unknown, ctx: ProposalCallContext): Promise<ProposalResult<{ settings: ProposalSettings }>>;
  create(userId: string, input: Record<string, unknown>, ctx: ProposalCallContext): Promise<ProposalResult<ProposalView>>;
  list(userId: string, ctx: ProposalCallContext): Promise<ProposalResult<{ proposals: ProposalSummaryView[] }>>;
  get(userId: string, proposalId: string, ctx: ProposalCallContext): Promise<ProposalResult<ProposalView>>;
}

function callContext(context: ToolContext): ProposalCallContext {
  return {
    ...(context.traceId ? { traceId: context.traceId } : {}),
    actor: context.agentId || context.conversationId ? "jarvis" : "user",
  };
}

abstract class ProposalTool extends BaseTool {
  constructor(
    id: string,
    name: string,
    description: string,
    parameters: ToolParameter[],
    protected readonly proposals: ProposalPort,
    options: { risk?: RiskLevel; permissions?: ToolPermission[] } = {}
  ) {
    super(id, name, description, "marketing", parameters, false, options.permissions ?? ["read"], options.risk ?? "READ_ONLY", "1.0.0", true);
  }

  /** A refusal, in the service's own words. They are written to be shown. */
  protected refused(result: { code: string; message: string }): ToolResult {
    return { success: false, error: result.message, metadata: { toolId: this.id, code: result.code } };
  }

  protected ok(data: unknown, extra: Record<string, unknown> = {}): ToolResult {
    return this.success(data, { toolId: this.id, risk: this.risk, ...extra });
  }
}

const OWN_STORE = { risk: "LOW_IMPACT", permissions: ["read", "write"] } as const satisfies {
  risk: RiskLevel;
  permissions: ToolPermission[];
};

const SAVED_NOT_SENT = "Saved in JARVIS. Nothing was sent to the client. Open it on the Proposals page to download the PDF or Word file.";

// ---------------------------------------------------------------------------
// The catalogue, as a model reads it
// ---------------------------------------------------------------------------

function catalogueLine(): string {
  return PROPOSAL_CATALOG.map((s) => {
    const per = s.billing === "month" ? "/month" : s.billing === "year" ? "/year" : s.per ? ` per ${s.per} ${s.unit}s, qty = total ${s.unit}s` : s.unit ? `/${s.unit}` : " one-time";
    const rate = s.rateRequired && !s.price ? "rate set by the owner" : formatProposalMoney(s.price, s.currency);
    const choice = s.currencies ? `, currency ${s.currencies.join(" or ")}` : s.rateRequired ? `, in ${s.currency}` : "";
    return `${s.id} = ${s.name} (${rate}${per}${choice})`;
  }).join("; ");
}

const PACKAGE_NAMES = PROPOSAL_PACKAGES.map((p) => p.name);

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export class ProposalListTool extends ProposalTool {
  constructor(proposals: ProposalPort) {
    super(
      PROPOSAL_TOOL_IDS.list,
      "List proposals",
      "List the client proposals saved in JARVIS: reference, client, total and date. Read-only.",
      [],
      proposals
    );
  }

  async execute(_params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const result = await this.proposals.list(context.userId, callContext(context));
    if (!result.ok) return this.refused(result);
    return this.ok(result.value);
  }
}

export class ProposalGetTool extends ProposalTool {
  constructor(proposals: ProposalPort) {
    super(
      PROPOSAL_TOOL_IDS.get,
      "Get proposal",
      "Read one saved client proposal: its services, amounts and totals. Read-only.",
      [{ name: "proposalId", type: "string", description: "The proposal's id, from proposal.list or proposal.create.", required: true }],
      proposals
    );
  }

  override validate(params: Record<string, unknown>): boolean {
    return typeof params.proposalId === "string" && params.proposalId.trim().length > 0;
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const result = await this.proposals.get(context.userId, String(params.proposalId).trim(), callContext(context));
    if (!result.ok) return this.refused(result);
    // A conversation is told the figures; the page also receives the state it opens.
    if (callContext(context).actor === "jarvis") {
      const { builderState: _state, ...summary } = result.value;
      return this.ok({ proposal: summary });
    }
    return this.ok({ proposal: result.value }, { proposalId: result.value.id });
  }
}

// ---------------------------------------------------------------------------
// The one write: price and save a proposal
// ---------------------------------------------------------------------------

const CREATE_FIELDS = [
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

export class ProposalCreateTool extends ProposalTool {
  constructor(proposals: ProposalPort) {
    super(
      PROPOSAL_TOOL_IDS.create,
      "Create client proposal",
      "Price and save a client proposal in JARVIS from the service catalogue and the owner's saved rates. " +
        "It saves a draft only: nothing is sent to the client. The owner opens it on the Proposals page to check it and download the PDF or Word file. " +
        "Use it only when the user asks for a proposal or quotation for a named client. Ask for the client's name if it was not given. " +
        "Name services by catalogue id, or give a package name. Never invent a price: pass `price` only when the user stated a negotiated figure. " +
        `A service with no rate set is saved as "${PROPOSAL_RATE_UNSET}" and left out of the totals: tell the user which ones. ` +
        `Packages: ${PACKAGE_NAMES.join(", ")}. Catalogue: ${catalogueLine()}.`,
      [
        { name: "client", type: "string", description: "The client's company or project name, in the user's words.", required: true },
        { name: "contactName", type: "string", description: "The client's contact person, if given.", required: false },
        { name: "city", type: "string", description: "City or market, if given.", required: false },
        { name: "phone", type: "string", description: "The client's WhatsApp number, if given.", required: false },
        { name: "website", type: "string", description: "The client's project website, if given.", required: false },
        { name: "status", type: "string", description: `Project status, if given: ${PROPOSAL_STATUSES.join(", ")}, or the user's own words.`, required: false },
        { name: "industry", type: "string", description: `Industry: ${PROPOSAL_INDUSTRIES.join(", ")}, or the user's own words.`, required: false },
        { name: "brand", type: "string", description: "Whose proposal it is: dob (Digital One Box, default), callvexo or leadvexo.", required: false },
        { name: "title", type: "string", description: "Proposal title, only if the user asked for one.", required: false },
        { name: "package", type: "string", description: `A package name: ${PACKAGE_NAMES.join(", ")}. Services listed separately are added to it.`, required: false },
        {
          name: "services",
          type: "array",
          description:
            "Services as objects: {id (catalogue id), qty (only for per-unit services such as videos or sessions), languages (only for video services), price (only a figure the user stated), currency (INR, USD, TON or USDS: only for services that list a choice, only if the user named it), content: {static, carousel, reels, graphics, blogs} (only for social media packages, only counts the user stated)}.",
          required: false,
        },
        { name: "months", type: "number", description: "Contract length: 1, 3, 6 or 12. Default 3.", required: false },
        { name: "discountPct", type: "number", description: "Discount percent, only if the user gave one.", required: false },
        { name: "markupPct", type: "number", description: "Mediator markup percent added to every price, only if the user asked for one.", required: false },
        { name: "gst", type: "string", description: "add (default, +18% GST), exclusive (amounts + GST, not added) or none (GST not mentioned).", required: false },
        { name: "whiteLabel", type: "boolean", description: "True only if the user asked for a white-label proposal without the company's name and logo.", required: false },
        { name: "partnerName", type: "string", description: "White-label only: the mediator or partner company the proposal goes out under, if given.", required: false },
        { name: "salesperson", type: "string", description: "The salesperson who is the client's contact, if named.", required: false },
        { name: "needs", type: "array", description: "The client's needs or problems in short professional English, if the user described them.", required: false },
        { name: "overview", type: "string", description: "An executive overview, only if the user wrote or asked for one.", required: false },
        { name: "offer", type: "string", description: "A special offer the user stated.", required: false },
      ],
      proposals,
      OWN_STORE
    );
  }

  override validate(params: Record<string, unknown>): boolean {
    return typeof params.client === "string" && params.client.trim().length > 0;
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input: Record<string, unknown> = {};
    for (const key of CREATE_FIELDS) if (params[key] !== undefined) input[key] = params[key];
    const result = await this.proposals.create(context.userId, input, callContext(context));
    if (!result.ok) return this.refused(result);
    const { builderState: _state, ...summary } = result.value;
    return this.ok({ proposal: summary, note: SAVED_NOT_SENT }, { proposalId: result.value.id });
  }
}

// ---------------------------------------------------------------------------
// The page's own tools
// ---------------------------------------------------------------------------

export class ProposalSettingsGetTool extends ProposalTool {
  constructor(proposals: ProposalPort) {
    super(
      PROPOSAL_TOOL_IDS.settingsGet,
      "Proposal settings",
      "The Proposals page's settings: rates, team, social links and payment details. Page only.",
      [],
      proposals
    );
  }

  async execute(_params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const result = await this.proposals.getSettings(context.userId, callContext(context));
    if (!result.ok) return this.refused(result);
    return this.ok(result.value);
  }
}

export class ProposalSettingsUpdateTool extends ProposalTool {
  constructor(proposals: ProposalPort) {
    super(
      PROPOSAL_TOOL_IDS.settingsUpdate,
      "Update proposal settings",
      "A person's change to the Proposals page's settings. Page only.",
      [{ name: "settings", type: "object", description: "The whole settings document.", required: true }],
      proposals,
      OWN_STORE
    );
  }

  override validate(params: Record<string, unknown>): boolean {
    return params.settings !== null && typeof params.settings === "object" && !Array.isArray(params.settings);
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    // A person's decision: never a model's.
    if (context.agentId || context.conversationId) {
      return { success: false, error: "Proposal settings are changed only on the Proposals page.", metadata: { toolId: this.id, code: "OUT_OF_SCOPE" } };
    }
    const result = await this.proposals.updateSettings(context.userId, params.settings, callContext(context));
    if (!result.ok) return this.refused(result);
    return this.ok(result.value);
  }
}

/** The tools an agent may hold: the reads and the one own-store write. */
export function createProposalTools(proposals: ProposalPort): BaseTool[] {
  return [new ProposalListTool(proposals), new ProposalGetTool(proposals), new ProposalCreateTool(proposals)];
}

/** The Proposals page's own tools. Registered, so the page reaches them through the executor; on no agent's allowlist. */
export function createProposalPageTools(proposals: ProposalPort): BaseTool[] {
  return [new ProposalSettingsGetTool(proposals), new ProposalSettingsUpdateTool(proposals)];
}
