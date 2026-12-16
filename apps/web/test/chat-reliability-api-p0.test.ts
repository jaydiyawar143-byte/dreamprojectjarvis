// ---------------------------------------------------------------------------
// P0 — what the browser's API client tells apart.
//
// One message used to be enough for every way a request could fail: a missing
// network, a broken server, an unreadable body and a provider's typed refusal
// all arrived as the same thing, and the chat answered with the same sentence.
// This file pins the distinctions the person acts on — retry, wait, sign in,
// or an administrator needs to look — and the two that must NOT be confused:
// a deadline this client imposed and a cancellation the person chose.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  acknowledgeSessionExpired,
  clearTokens,
  getAccessToken,
  sendChatMessage,
  setAccessToken,
  setSessionExpiredListener,
  type ApiResponse,
} from "../src/lib/api";

const mockFetch = vi.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockReset();
  clearTokens();
  acknowledgeSessionExpired();
  setSessionExpiredListener(null);
});

afterEach(() => {
  clearTokens();
  acknowledgeSessionExpired();
  setSessionExpiredListener(null);
});

const ok = <T>(data: T): ApiResponse<T> => ({
  success: true,
  data,
  timestamp: new Date().toISOString(),
});

const failure = (code: string, message: string): ApiResponse => ({
  success: false,
  error: { code, message },
  timestamp: new Date().toISOString(),
});

const respond = (status: number, body: unknown) => ({
  status,
  ok: status < 400,
  json: async () => body,
});

/** A fetch that only settles when its signal aborts, as a real one would. */
function hangingFetch() {
  return (_input: unknown, init?: RequestInit) =>
    new Promise<never>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
}

describe("P0 — failure classification", () => {
  it("keeps a genuine transport failure as NETWORK_ERROR", async () => {
    setAccessToken("valid-token");
    mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const res = await sendChatMessage("hello");

    expect(res.error?.code).toBe("NETWORK_ERROR");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("reports an HTTP 5xx as SERVER_ERROR, not as a network failure", async () => {
    setAccessToken("valid-token");
    mockFetch.mockResolvedValueOnce({
      status: 502,
      ok: false,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    });

    const res = await sendChatMessage("hello");

    expect(res.error?.code).toBe("SERVER_ERROR");
    expect(res.error?.message).toContain("could not complete");
  });

  it("reports an unreadable body on a 200 as INVALID_RESPONSE", async () => {
    setAccessToken("valid-token");
    mockFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      json: async () => "<!doctype html><html>proxy</html>",
    });

    const res = await sendChatMessage("hello");

    expect(res.error?.code).toBe("INVALID_RESPONSE");
    // The HTML is not echoed: a proxy's page is not something to show a person.
    expect(JSON.stringify(res)).not.toContain("<!doctype html>");
  });

  it("reports a JSON body that is not an envelope as INVALID_RESPONSE", async () => {
    setAccessToken("valid-token");
    mockFetch.mockResolvedValueOnce(respond(200, { hello: "world" }));

    const res = await sendChatMessage("hello");

    expect(res.error?.code).toBe("INVALID_RESPONSE");
  });

  it("preserves a typed provider error exactly as the server wrote it", async () => {
    setAccessToken("valid-token");
    const message =
      "The AI provider rejected this server's API key. An administrator needs to check the OpenAI API key and restart the API.";
    mockFetch.mockResolvedValueOnce(respond(503, failure("AI_PROVIDER_AUTH_FAILED", message)));

    const res = await sendChatMessage("hello");

    expect(res.error).toEqual({ code: "AI_PROVIDER_AUTH_FAILED", message });
  });
});

describe("P0 — a deadline and a cancellation are different things", () => {
  it("turns this client's own deadline into CHAT_TIMEOUT", async () => {
    setAccessToken("valid-token");
    mockFetch.mockImplementationOnce(hangingFetch());

    const res = await sendChatMessage(
      "hello",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      25
    );

    expect(res.error?.code).toBe("CHAT_TIMEOUT");
    expect(res.error?.message).toContain("took too long");
    // A timeout is retryable: the text is kept by the store, not discarded.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the caller's own cancellation as ABORTED", async () => {
    setAccessToken("valid-token");
    mockFetch.mockImplementationOnce(hangingFetch());

    const controller = new AbortController();
    const turn = sendChatMessage(
      "hello",
      undefined,
      undefined,
      undefined,
      controller.signal,
      undefined,
      undefined,
      60_000
    );
    setTimeout(() => controller.abort(), 5);

    const res = await turn;

    expect(res.error?.code).toBe("ABORTED");
    // The person chose this: it is not a timeout and not a failure to retry.
    expect(res.error?.code).not.toBe("CHAT_TIMEOUT");
  });

  it("does not start a request when the signal is already aborted", async () => {
    setAccessToken("valid-token");
    const controller = new AbortController();
    controller.abort();

    const res = await sendChatMessage(
      "hello",
      undefined,
      undefined,
      undefined,
      controller.signal
    );

    expect(res.error?.code).toBe("ABORTED");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("P0 — a refused refresh ends the session, once", () => {
  it("notifies the session owner once, however many requests fail together", async () => {
    setAccessToken("existing-session");
    const notified = vi.fn();
    setSessionExpiredListener(notified);

    // Each request: the chat 401s, the refresh is refused, the retry never happens.
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/refresh")) {
        return respond(401, failure("TOKEN_EXPIRED", "Refresh token expired"));
      }
      return respond(401, failure("AUTHENTICATION_REQUIRED", "Authentication required"));
    });

    const first = await sendChatMessage("one");
    const second = await sendChatMessage("two");

    expect(first.success).toBe(false);
    expect(second.success).toBe(false);
    expect(getAccessToken()).toBeNull();
    // Ten tabs' worth of failures must not be ten redirects.
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("tells nobody when the refresh failed on the network", async () => {
    setAccessToken("existing-session");
    const notified = vi.fn();
    setSessionExpiredListener(notified);

    mockFetch
      .mockResolvedValueOnce(respond(401, failure("AUTHENTICATION_REQUIRED", "expired")))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const res = await sendChatMessage("hello");

    expect(res.success).toBe(false);
    // The cookie may be perfectly valid; the network is merely absent.
    expect(notified).not.toHaveBeenCalled();
    expect(getAccessToken()).toBe("existing-session");
  });

  it("does not report an expiry on a cold load with no session to lose", async () => {
    const notified = vi.fn();
    setSessionExpiredListener(notified);

    mockFetch
      .mockResolvedValueOnce(respond(401, failure("AUTHENTICATION_REQUIRED", "no session")))
      .mockResolvedValueOnce(respond(401, failure("TOKEN_EXPIRED", "no cookie")));

    await sendChatMessage("hello");

    // "You were signed out" is wrong for someone who was never signed in.
    expect(notified).not.toHaveBeenCalled();
  });

  it("reports the next expiry after the person has acknowledged the first", async () => {
    setAccessToken("session");
    const notified = vi.fn();
    setSessionExpiredListener(notified);

    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url.includes("/auth/refresh")
        ? respond(401, failure("TOKEN_EXPIRED", "expired"))
        : respond(401, failure("AUTHENTICATION_REQUIRED", "expired"));
    });

    await sendChatMessage("one");
    expect(notified).toHaveBeenCalledTimes(1);

    // The login screen was shown and dismissed; a new session starts, then ends.
    setAccessToken("session-2");
    await sendChatMessage("two");

    expect(notified).toHaveBeenCalledTimes(2);
  });
});
