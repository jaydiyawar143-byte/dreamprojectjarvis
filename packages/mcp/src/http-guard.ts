// ---------------------------------------------------------------------------
// n8n Phase B.4-1.2 — what the remote MCP transport may be sent back.
//
// The SDK's `StreamableHTTPClientTransport` takes a `fetch`; this wraps it, so
// every request the SDK makes (POST, the standing GET stream) is covered and
// nothing in the SDK is patched.
//
// REDIRECTS ARE REFUSED. The default would resend the body and the session id,
// and to the same origin the token too. The target is never contacted.
//
// REPLIES ARE BOUNDED AS THEY ARRIVE. A reply to a request is held to
// `maxBytes` in total, whatever its Content-Length says. The standing GET stream
// is a long-lived channel, so there the limit is on each event. Past it the
// stream is errored, which closes the connection; nothing partial is used.
// ---------------------------------------------------------------------------

export type McpRefusalKind = "redirect" | "too-large";

/** Fixed sentences: never the server's text, its address or a header. */
export class McpTransportRefusal extends Error {
  override readonly name = "McpTransportRefusal";
  constructor(readonly kind: McpRefusalKind) {
    super(kind === "redirect" ? "The MCP server answered with a redirect, which is not followed" : "The MCP server's reply was larger than is read");
  }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LF = 10;
const CR = 13;

/** Counts what arrives. With `perEvent`, a blank line (an event's end) starts the count again. */
function limiter(maxBytes: number, perEvent: boolean, onTooLarge: () => void): TransformStream<Uint8Array, Uint8Array> {
  let count = 0;
  let atLineStart = true;
  let afterCr = false;
  const over = (chunk: Uint8Array): boolean => {
    if (!perEvent) return (count += chunk.byteLength) > maxBytes;
    for (const byte of chunk) {
      count += 1;
      if (byte === LF && afterCr) {
        afterCr = false;
        continue; // the second half of one CRLF
      }
      afterCr = byte === CR;
      if (byte === LF || byte === CR) {
        if (atLineStart) count = 0;
        atLineStart = true;
      } else {
        atLineStart = false;
      }
      if (count > maxBytes) return true;
    }
    return false;
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (!over(chunk)) return controller.enqueue(chunk);
      onTooLarge();
      controller.error(new McpTransportRefusal("too-large"));
    },
  });
}

export function guardMcpFetch(inner: Fetch, maxBytes: number, onTooLarge: () => void): Fetch {
  return async (input, init) => {
    const response = await inner(input, { ...init, redirect: "manual" });
    const discard = () => response.body?.cancel().catch(() => undefined);
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await discard();
      throw new McpTransportRefusal("redirect");
    }
    if (!response.body) return response;

    const standing =
      (init?.method ?? "GET").toUpperCase() === "GET" && (response.headers.get("content-type") ?? "").includes("text/event-stream");
    const declared = response.headers.get("content-length");
    if (!standing && declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
      await discard();
      onTooLarge();
      throw new McpTransportRefusal("too-large");
    }
    return new Response(response.body.pipeThrough(limiter(maxBytes, standing, onTooLarge)), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
