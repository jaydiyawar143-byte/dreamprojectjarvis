// ---------------------------------------------------------------------------
// n8n Phase B.4-1 — how much of an n8n reply JARVIS will read.
//
// The limit is enforced WHILE the body arrives, by counting what was actually
// received: `Content-Length` is only used to refuse early, never to trust. Past
// the limit the stream is cancelled, which closes the connection, and nothing
// partial is returned — a cut-off listing is never read as a complete one.
// ---------------------------------------------------------------------------

/**
 * One Public REST API reply. The largest is a page of up to 250 workflow
 * definitions, so this allows about 128 KiB for each — several times an ordinary
 * workflow. An instance whose page is larger (large pinned data) fails the read.
 */
export const N8N_MAX_API_RESPONSE_BYTES = 32 * 1024 * 1024;

/** What a webhook answers. Only `N8N_MAX_SUMMARY_LENGTH` characters are ever kept. */
export const N8N_MAX_WEBHOOK_RESPONSE_BYTES = 1024 * 1024;

export type BoundedText = { ok: true; text: string } | { ok: false };

export async function readBoundedText(response: Response, maxBytes: number): Promise<BoundedText> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  if (!response.body) return { ok: true, text: "" };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return { ok: true, text: text + decoder.decode() };
      }
      received += value.byteLength;
      if (received > maxBytes) return { ok: false };
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Over the limit, or the read failed: stop the transfer.
    if (!finished) await reader.cancel().catch(() => undefined);
  }
}

/** A 3xx, which JARVIS never follows. */
export function isRedirect(response: { status: number; type?: string }): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

/** The exact secret values, removed from text before it is kept or shown. */
export function stripSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    // Node quotes a header value it rejects with its line breaks intact or escaped.
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), ...secret.split(/[\r\n]+/)]) {
      if (form.length >= 4) out = out.split(form).join("[REDACTED]");
    }
  }
  return out;
}
