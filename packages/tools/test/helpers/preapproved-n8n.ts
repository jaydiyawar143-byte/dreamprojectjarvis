// A3 — an n8n.trigger tool whose every call arrives with its own approved,
// destination-bound approval, as one does after a person approves it. For tests
// of what happens AFTER approval; the approval itself is tested in
// packages/tools/test/n8n-approval-binding-a3.test.ts.
import { N8nTriggerWorkflowTool } from "../../src/tools/n8n-tools.js";
import { VolatileN8nApprovals } from "../../src/tools/n8n-mock.js";
import { runWithCardConfirmation } from "../../src/n8n-card-confirmation.js";

import { n8nApprovalBinding } from "@jarvis/core";

type Args = ConstructorParameters<typeof N8nTriggerWorkflowTool>;

export function preApprovedN8nTool(
  provider: Args[0],
  repo: Args[1],
  keys: Args[2],
  contracts?: Args[3],
  access?: Args[4],
  guard?: Args[5]
): N8nTriggerWorkflowTool {
  const approvals = new VolatileN8nApprovals();
  const asked = new Map<string, string>();
  // The destination is read when the tool asks for the approval — after its own
  // permission check — so the helper reads nothing the tool would not.
  const lookup = approvals.findByIdForUser.bind(approvals);
  approvals.findByIdForUser = async (approvalId, userId) => {
    const found = await lookup(approvalId, userId);
    if (!found) return null;
    const row = await repo.findWorkflowForUser(userId, asked.get(approvalId) ?? "");
    return { toolId: found.toolId, binding: row ? n8nApprovalBinding(row) : undefined };
  };
  const tool = new N8nTriggerWorkflowTool(provider, repo, keys, contracts, access, guard, {
    approvals,
    journal: approvals.journal,
  });
  const execute = tool.execute.bind(tool);
  tool.execute = (params, context) => {
    const approvalId = approvals.approve(context.userId, params, null);
    asked.set(approvalId, typeof params.workflowId === "string" ? params.workflowId.trim() : "");
    // As the card's Confirm runs it: the one way the tool sends.
    return runWithCardConfirmation({ approvalId, userId: context.userId }, () => execute(params, { ...context, approvalId }));
  };
  return tool;
}
