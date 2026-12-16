import { buildWebhookUrl, type N8nConfig } from "./config.js";
import {
  classifyN8nError,
  classifyTransportError,
  redirectRefusedError,
  destinationFailure,
  type ClassifiedN8nError,
} from "./error-handler.js";
import { isRedirect, N8N_MAX_WEBHOOK_RESPONSE_BYTES, readBoundedText, stripSecrets } from "./bounded-body.js";
import { directOutbound, N8nDestinationError } from "./outbound.js";

// ---------------------------------------------------------------------------
// n8n HTTP transport (Sprint 5.4)
// ---------------------------------------------------------------------------
// Mirrors packages/meta-graph/src/client.ts and packages/whatsapp/src/client.ts.
//
// The one behaviour worth stating explicitly: this client TRACKS whether the
// request was transmitted. Triggering a workflow is not idempotent, so the
// difference between "never left the process" and "may have started a run"
// decides whether the caller may retry. Everything downstream — the execution
// journal status, the tool result — depends on getting that distinction right.
//
// n8n Phase B.4-1 — A WEBHOOK IS NOT THE REST API. The request carries no n8n
// credential: the workflow behind a webhook can read every header it is sent.
// A redirect is never followed, and the reply is read only up to a limit.
// ---------------------------------------------------------------------------

export interface N8nHttpResponse {
  status: number;
  body: unknown;
}

export interface N8nTriggerRequest {
  webhookPath: string;
  payload: Record<string, unknown>;
  /** Correlation id echoed into n8n so a workflow can call back correctly. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * UEE-4.2B — awaited immediately BEFORE the request is dispatched, after the
   * URL is built and the caller has not already cancelled. The caller records
   * "this request is about to leave" here. If it throws, NOTHING is sent: a
   * send that could not be recorded is not made.
   */
  beforeSend?: () => Promise<void>;
}

export class N8nRequestError extends Error {
  override readonly name = "N8nRequestError";
  readonly classified: ClassifiedN8nError;

  constructor(classified: ClassifiedN8nError) {
    // Message is already redacted by the classifier.
    super(classified.message);
    this.classified = classified;
  }
}

export interface N8nHttpClient {
  trigger(req: N8nTriggerRequest): Promise<N8nHttpResponse>;
}

export function createN8nHttpClient(config: N8nConfig): N8nHttpClient {
  return {
    async trigger(req: N8nTriggerRequest): Promise<N8nHttpResponse> {
      // Throws before any network activity if the path could escape the host.
      const url = buildWebhookUrl(config, req.webhookPath);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? config.timeoutMs);
      const combinedSignal =
        req.signal !== undefined
          ? AbortSignal.any([controller.signal, req.signal])
          : controller.signal;

      let transmitted = false;

      try {
        if (combinedSignal.aborted) {
          throw new N8nRequestError(classifyTransportError(new Error("aborted"), false));
        }

        // Where it may go is settled first (n8n B.4-1.1): a refused destination
        // is never marked as sent.
        const dispatch = await (config.outbound ?? directOutbound).prepare(url, combinedSignal);
        if (combinedSignal.aborted) {
          throw new N8nRequestError(classifyTransportError(new Error("aborted"), false));
        }

        if (req.beforeSend) {
          try {
            await req.beforeSend();
          } catch {
            // Not sent, and the mark was not made: the request never left.
            throw new N8nRequestError({
              code: "INTERNAL_ERROR",
              retryable: false,
              sideEffectPossible: false,
              message: "n8n request was not sent",
            });
          }
          // Cancelled while the mark was being written: still not sent.
          if (combinedSignal.aborted) {
            throw new N8nRequestError(classifyTransportError(new Error("aborted"), false));
          }
        }

        transmitted = true;
        const response = await dispatch({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...req.headers,
          },
          body: JSON.stringify(req.payload),
          signal: combinedSignal,
        });

        if (isRedirect(response)) {
          await response.body?.cancel().catch(() => undefined);
          return { status: response.status, body: null };
        }

        const accepted = response.status >= 200 && response.status < 300;
        const read = await readBoundedText(response, N8N_MAX_WEBHOOK_RESPONSE_BYTES);
        // The status already said whether it was accepted; the rest is dropped.
        if (!read.ok) return { status: response.status, body: accepted ? "[response too large; not read]" : null };
        // A refusal can quote the path, which is the trigger's address.
        const secrets = [config.apiKey, config.callbackSecret, ...(accepted ? [] : [req.webhookPath])];
        const text = stripSecrets(read.text, secrets);
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        return { status: response.status, body };
      } catch (err) {
        if (err instanceof N8nRequestError) throw err;
        if (err instanceof N8nDestinationError) throw new N8nRequestError(destinationFailure(err, transmitted));
        const classified = classifyTransportError(err, transmitted);
        throw new N8nRequestError({
          ...classified,
          message: stripSecrets(classified.message, [config.apiKey, config.callbackSecret, req.webhookPath]),
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function isSuccessResponse(resp: N8nHttpResponse): boolean {
  return resp.status >= 200 && resp.status < 300;
}

export function extractError(resp: N8nHttpResponse): ClassifiedN8nError {
  if (isRedirect(resp)) return redirectRefusedError(resp.status, true);
  return classifyN8nError(resp.status, resp.body);
}
