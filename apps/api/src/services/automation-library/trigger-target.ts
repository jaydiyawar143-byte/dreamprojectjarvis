// ---------------------------------------------------------------------------
// The one check made before a library workflow is put on a trigger allow-list:
// one narrow live read, at the expected version, with exactly one plain,
// unauthenticated POST webhook. Used by the approved proposal (Phase 18.3B),
// an owner's own addition and an approved access request (n8n Phase B.3).
// The path goes into the allow-list row only: never returned, logged or audited.
// ---------------------------------------------------------------------------

import type { LibraryTriggerTargetSource } from "@jarvis/core";

export type UsableWebhook =
  | { ok: true; path: string }
  | { ok: false; status: number; code: string; message: string };

const unusable = (message: string): UsableWebhook => ({ ok: false, status: 409, code: "WEBHOOK_UNUSABLE", message });

export async function readUsableWebhook(
  source: LibraryTriggerTargetSource,
  entryId: string,
  versionId: string,
  /** What the person does next when the version moved. */
  again: "propose" | "request"
): Promise<UsableWebhook> {
  let read: Awaited<ReturnType<LibraryTriggerTargetSource["fetchTriggerTarget"]>>;
  try {
    read = await source.fetchTriggerTarget(entryId);
  } catch {
    read = { ok: false, error: { code: "PROVIDER_UNAVAILABLE" } };
  }
  if (!read.ok) {
    return { ok: false, status: 503, code: "PROVIDER_UNAVAILABLE", message: "n8n could not be read to confirm the workflow, so nothing was added." };
  }
  const target = read.target;
  if (target.versionId !== versionId) {
    return {
      ok: false,
      status: 409,
      code: "VERSION_CHANGED",
      message: `The workflow changed in n8n since it was ${again === "propose" ? "proposed" : "requested"}, so it was not added. ${again === "propose" ? "Propose" : "Request"} it again.`,
    };
  }
  if (target.webhooks.length !== 1) {
    return unusable(
      target.webhooks.length === 0
        ? "The workflow has no enabled webhook trigger in n8n, so it was not added."
        : "The workflow has more than one webhook trigger, so which one to call is not clear. It was not added."
    );
  }
  const webhook = target.webhooks[0]!;
  if (!webhook.path) return unusable("The workflow's webhook path is an expression or not a plain path, so it was not added.");
  if (webhook.method !== "POST") return unusable("The workflow's webhook does not accept POST, which the trigger sends, so it was not added.");
  if (webhook.authentication !== "none") return unusable("The workflow's webhook requires authentication the trigger does not send, so it was not added.");
  return { ok: true, path: webhook.path };
}
