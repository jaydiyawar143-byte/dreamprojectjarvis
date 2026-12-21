// ---------------------------------------------------------------------------
// ElevenLabs connection check, for the Integration Control Center.
//
// One read: `GET /v1/voices/{voiceId}` — it proves the key AND that the
// configured voice exists, which are the two things speech needs. It
// synthesizes nothing and spends no characters. The key travels only in the
// `xi-api-key` header; the result is a fixed vocabulary that carries neither
// the key nor anything ElevenLabs said.
//
// A key restricted so it cannot read voices answers 401 `missing_permissions`.
// That key WAS accepted, so it is reported as such, separately.
// ---------------------------------------------------------------------------

export const ELEVENLABS_API_BASE = "https://api.elevenlabs.io/v1";

export type ElevenLabsCheckResult =
  | { ok: true; voiceName: string | null; voiceVerified: true }
  | { ok: true; voiceName: null; voiceVerified: false }
  | { ok: false; reason: "UNAUTHORIZED" | "VOICE_NOT_FOUND" | "HTTP_ERROR" | "TIMEOUT" | "UNREACHABLE"; httpStatus?: number };

export interface ElevenLabsCheckOptions {
  apiKey: string;
  voiceId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function checkElevenLabsConnection(options: ElevenLabsCheckOptions): Promise<ElevenLabsCheckResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const url = `${ELEVENLABS_API_BASE}/voices/${encodeURIComponent(options.voiceId)}`;
    const res = await doFetch(url, {
      method: "GET",
      headers: { "xi-api-key": options.apiKey, Accept: "application/json" },
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { name?: unknown; detail?: { status?: unknown } }
      | null;
    if (res.ok) {
      return { ok: true, voiceName: typeof body?.name === "string" ? body.name.slice(0, 80) : null, voiceVerified: true };
    }
    if (res.status === 401 && body?.detail?.status === "missing_permissions") {
      return { ok: true, voiceName: null, voiceVerified: false };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "UNAUTHORIZED", httpStatus: res.status };
    if (res.status === 404 || res.status === 400) return { ok: false, reason: "VOICE_NOT_FOUND", httpStatus: res.status };
    return { ok: false, reason: "HTTP_ERROR", httpStatus: res.status };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? "TIMEOUT" : "UNREACHABLE" };
  } finally {
    clearTimeout(timer);
  }
}
