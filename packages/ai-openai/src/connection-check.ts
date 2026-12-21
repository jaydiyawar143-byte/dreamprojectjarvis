// ---------------------------------------------------------------------------
// OpenAI connection check, for the Integration Control Center.
//
// One read: `GET /v1/models` with the server's key. It changes nothing and
// costs no tokens. The result is a fixed vocabulary: the key never appears in
// it, and neither does anything OpenAI said.
// ---------------------------------------------------------------------------

export const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";

export type ProviderCheckFailure = "UNAUTHORIZED" | "HTTP_ERROR" | "TIMEOUT" | "UNREACHABLE";

export type OpenAICheckResult =
  | { ok: true; modelCount: number }
  | { ok: false; reason: ProviderCheckFailure; httpStatus?: number };

export interface OpenAICheckOptions {
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function checkOpenAIConnection(options: OpenAICheckOptions): Promise<OpenAICheckResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const res = await doFetch(OPENAI_MODELS_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${options.apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "UNAUTHORIZED", httpStatus: res.status };
    if (!res.ok) return { ok: false, reason: "HTTP_ERROR", httpStatus: res.status };
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    return { ok: true, modelCount: Array.isArray(body?.data) ? body.data.length : 0 };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? "TIMEOUT" : "UNREACHABLE" };
  } finally {
    clearTimeout(timer);
  }
}
