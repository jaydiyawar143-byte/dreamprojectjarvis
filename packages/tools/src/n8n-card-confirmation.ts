import { AsyncLocalStorage } from "node:async_hooks";

// ---------------------------------------------------------------------------
// THE ONE THING THAT CAN START AN n8n WORKFLOW: the Confirm button of its
// approval card.
//
// An approved approval is not enough. Approvals can be marked approved by more
// than one route, and an executor call can carry any approval id, conversation
// id or parameters its caller likes. So `n8n.trigger` also requires this: a
// confirmation held on the call stack of the card's own request, naming the
// approval and the account. It travels with the asynchronous work of that one
// request and nowhere else. It is not a field of any request, tool context or
// stored row, so nothing a client, a model, a task or a schedule sends can
// supply it. It is good for one send.
//
// Only `routes/pending-actions.ts` opens one (pinned by
// apps/api/test/n8n-card-sole-trigger-a3.test.ts). The executor is byte-pinned
// and knows nothing of this; the tool asks.
// ---------------------------------------------------------------------------

export interface CardConfirmation {
  approvalId: string;
  userId: string;
}

const confirmations = new AsyncLocalStorage<CardConfirmation & { spent: boolean }>();

/** Runs `work` as the execution of one card Confirm. For that route only. */
export function runWithCardConfirmation<T>(confirmation: CardConfirmation, work: () => Promise<T>): Promise<T> {
  return confirmations.run({ approvalId: confirmation.approvalId, userId: confirmation.userId, spent: false }, work);
}

function current(approvalId: string, userId: string) {
  const held = confirmations.getStore();
  return held && !held.spent && held.approvalId === approvalId && held.userId === userId ? held : null;
}

/** Whether this call is the execution of that approval's card Confirm. */
export function isConfirmedByCard(approvalId: string, userId: string): boolean {
  return current(approvalId, userId) !== null;
}

/** Takes the confirmation, once. False: there is none, or it was already used. */
export function spendCardConfirmation(approvalId: string, userId: string): boolean {
  const held = current(approvalId, userId);
  if (!held) return false;
  held.spent = true;
  return true;
}
