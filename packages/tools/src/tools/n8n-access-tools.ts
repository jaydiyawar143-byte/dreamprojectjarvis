// ---------------------------------------------------------------------------
// n8n Phase B.3 — the chat arm of workflow self-service, access requests and
// assignments. Each tool translates into `N8nWorkflowAccessPort`, the same
// service the access API calls, which decides everything.
//
// NOTHING NAMES A SCOPE. The caller is `context.userId`. A parameter that tries
// to name a user, an Organization or a connection is refused.
//
// WHO MAY USE A WORKFLOW CHANGES ONLY AFTER THE ACTOR'S OWN CONFIRMATION. Adding,
// approving, rejecting and revoking are HIGH_IMPACT: the executor holds each for
// the actor's approval, bound to the exact parameters — which carry the
// workflow's and the member's names, so what is confirmed is readable and must
// match the record. A spoken turn confirms nothing (18.3A). Requesting access
// only records a request.
// ---------------------------------------------------------------------------

import { BaseTool } from "../base-tool.js";
import {
  LIBRARY_SCOPE_REFUSED_MESSAGE,
  LIBRARY_SEARCH_MAX,
  N8N_ACCESS_TOOL_IDS,
  namesLibraryServerScope,
  voiceConfirmationRefusal,
  type LibraryResult,
  type N8nWorkflowAccessPort,
  type ToolContext,
  type ToolResult,
} from "@jarvis/core";

type Parameter = { name: string; type: "string"; description: string; required: boolean };

interface Spec {
  id: string;
  name: string;
  description: string;
  parameters: Parameter[];
  risk: "READ_ONLY" | "LOW_IMPACT" | "HIGH_IMPACT";
  run(port: N8nWorkflowAccessPort, userId: string, params: Record<string, string>): Promise<LibraryResult<unknown>>;
}

class N8nAccessTool extends BaseTool {
  constructor(
    private readonly port: N8nWorkflowAccessPort,
    private readonly spec: Spec
  ) {
    super(spec.id, spec.name, spec.description, "integration", spec.parameters, spec.risk === "HIGH_IMPACT", ["read"], spec.risk);
  }

  private refused(status: number, code: string, message: string): ToolResult {
    return { success: false, error: message, metadata: { toolId: this.id, code, status } };
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    if (this.spec.risk === "HIGH_IMPACT") {
      const spoken = voiceConfirmationRefusal(context.inputMode);
      if (spoken) return this.refused(403, "VOICE_NOT_ALLOWED", spoken);
    }
    if (namesLibraryServerScope(params)) return this.refused(400, "REQUEST_SCOPE_REFUSED", LIBRARY_SCOPE_REFUSED_MESSAGE);
    const known = new Set(this.spec.parameters.map((p) => p.name));
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
      if (!known.has(key) || typeof value !== "string") return this.refused(400, "INVALID_REQUEST", "Only the listed text parameters are accepted.");
      values[key] = value;
    }
    const missing = this.spec.parameters.find((p) => p.required && !values[p.name]);
    if (missing) return this.refused(400, "INVALID_REQUEST", `${missing.name} is required.`);
    const result = await this.spec.run(this.port, context.userId, values);
    if (!result.ok) return this.refused(result.status, result.code, result.message);
    return this.success(result.value, { toolId: this.id });
  }
}

const text = (name: string, description: string, required = true): Parameter => ({ name, type: "string", description, required });
const WORKFLOW_NAME = text("workflowName", "The workflow's exact name, as the list returned it.");
const MEMBER_NAME = text("memberName", "The member's exact name, as the list returned it.");
const ENTRY = text("entryId", "The workflow's entryId, exactly as n8n.access.available returned it.");

const SPECS: Spec[] = [
  {
    id: N8N_ACCESS_TOOL_IDS.available,
    name: "Workflows available on your n8n",
    description:
      "Lists the workflows on the organization's n8n that you may see and could run: each with its entryId, name, whether it is already on your list and your request status. Seeing one does not let you run it. Needs permission to see workflows. Read-only.",
    parameters: [text("search", `Words to find (up to ${LIBRARY_SEARCH_MAX} characters).`, false)],
    risk: "READ_ONLY",
    run: (port, userId, p) => port.available(userId, p.search ? { search: p.search } : {}),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.add,
    name: "Add a workflow to your own automations",
    description:
      "For the organization OWNER only: adds one workflow from n8n.access.available to your own runnable list, after you confirm on screen. It gives nobody else access and runs nothing; each run still needs your approval. Everyone else uses n8n.access.request.",
    parameters: [ENTRY, WORKFLOW_NAME],
    risk: "HIGH_IMPACT",
    run: (port, userId, p) => port.addOwn(userId, p.entryId!, { workflowName: p.workflowName! }),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.request,
    name: "Request access to a workflow",
    description:
      "Asks an owner or admin of your organization to put one workflow from n8n.access.available on your list. It only records a request: nothing is assigned, granted or run.",
    parameters: [ENTRY],
    risk: "LOW_IMPACT",
    run: (port, userId, p) => port.request(userId, p.entryId!),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.mine,
    name: "Your workflow access",
    description: "Your own access requests and their status, the workflows on your list, and whether you may run them. Read-only.",
    parameters: [],
    risk: "READ_ONLY",
    run: (port, userId) => port.mine(userId),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.requests,
    name: "Pending workflow access requests",
    description:
      "For owners and admins: the pending requests of your organization, with the workflow, member, requested time and whether the requested version is still current. Read-only.",
    parameters: [],
    risk: "READ_ONLY",
    run: (port, userId) => port.pending(userId),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.review,
    name: "Approve or reject a workflow access request",
    description:
      "For owners and admins, after on-screen confirmation: approve puts the workflow on that member's list only; reject assigns nothing. Neither approves any run. Use the ids and names exactly as n8n.access.requests returned them.",
    parameters: [
      text("requestId", "The requestId from n8n.access.requests."),
      text("decision", "approve or reject."),
      WORKFLOW_NAME,
      MEMBER_NAME,
    ],
    risk: "HIGH_IMPACT",
    run: async (port, userId, p) => {
      const expected = { workflowName: p.workflowName!, memberName: p.memberName! };
      if (p.decision === "approve") return port.approve(userId, p.requestId!, expected);
      if (p.decision === "reject") return port.reject(userId, p.requestId!, expected);
      return { ok: false, status: 400, code: "INVALID_REQUEST", message: "decision is approve or reject." };
    },
  },
  {
    id: N8N_ACCESS_TOOL_IDS.assignments,
    name: "Members' workflow assignments",
    description: "For owners and admins: which workflows are on which member's list. Read-only.",
    parameters: [],
    risk: "READ_ONLY",
    run: (port, userId) => port.assignments(userId),
  },
  {
    id: N8N_ACCESS_TOOL_IDS.revoke,
    name: "Remove a member's workflow",
    description:
      "For owners and admins, after on-screen confirmation: removes one workflow from one member's list, so it can no longer run for them. Their permissions, other members and past runs are unchanged. Use the ids and names exactly as n8n.access.assignments returned them.",
    parameters: [text("assignmentId", "The assignmentId from n8n.access.assignments."), WORKFLOW_NAME, MEMBER_NAME],
    risk: "HIGH_IMPACT",
    run: (port, userId, p) => port.revoke(userId, p.assignmentId!, { workflowName: p.workflowName!, memberName: p.memberName! }),
  },
];

export function createN8nAccessTools(port: N8nWorkflowAccessPort): BaseTool[] {
  return SPECS.map((spec) => new N8nAccessTool(port, spec));
}
