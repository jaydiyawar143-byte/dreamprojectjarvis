// ---------------------------------------------------------------------------
// P0 — what the chat store does with each way a turn can end.
//
// A typed provider error keeps its words, a timeout is a retryable failure, a
// cancellation is neither, and a retry cannot be started twice.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from "vitest";

const mockSendChatMessage = vi.fn();

vi.mock("@/lib/api", () => ({
  sendChatMessage: (...args: unknown[]) => mockSendChatMessage(...args),
  listConversations: vi.fn(async () => ({ success: true, data: [] })),
  getConversation: vi.fn(),
}));

vi.mock("@/lib/surface-store", () => ({
  useSurfaceStore: { getState: () => ({ activeContextKeys: () => [], applyDirective: vi.fn() }) },
  surfaceDirectiveFrom: () => null,
  surfaceDirectiveFromError: () => null,
}));

import { useChatStore } from "@/lib/chat-store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({
    conversations: [],
    activeConversationId: "conv-1",
    messages: [],
    loading: false,
    sending: false,
    error: null,
    lastFailedMessage: null,
    currentRequestId: null,
    conversationEpoch: 0,
  });
});

describe("P0 — how the store records each ending", () => {
  it("shows a typed provider error with the server's own sentence, and offers a retry", async () => {
    mockSendChatMessage.mockResolvedValue({
      success: false,
      error: { code: "AI_PROVIDER_RATE_LIMITED", message: "The AI provider is busy. Try again shortly." },
    });

    const result = await useChatStore.getState().sendMessage("hello");

    expect(result.error).toBe("The AI provider is busy. Try again shortly.");
    expect(result.cancelled).toBe(false);
    const state = useChatStore.getState();
    expect(state.error).toBe("The AI provider is busy. Try again shortly.");
    expect(state.lastFailedMessage).toBe("hello");
    expect(state.sending).toBe(false);
  });

  it("treats CHAT_TIMEOUT as a failure the person can retry, not as a cancellation", async () => {
    mockSendChatMessage.mockResolvedValue({
      success: false,
      error: { code: "CHAT_TIMEOUT", message: "JARVIS took too long to answer." },
    });

    const result = await useChatStore.getState().sendMessage("slow one");

    expect(result.cancelled).toBe(false);
    expect(result.error).toBe("JARVIS took too long to answer.");
    expect(useChatStore.getState().lastFailedMessage).toBe("slow one");
  });

  it("treats the person's own cancellation as neither an error nor something to retry", async () => {
    mockSendChatMessage.mockResolvedValue({
      success: false,
      error: { code: "ABORTED", message: "Request cancelled" },
    });

    const result = await useChatStore.getState().sendMessage("never mind");

    expect(result.cancelled).toBe(true);
    expect(result.error).toBeNull();
    const state = useChatStore.getState();
    expect(state.error).toBeNull();
    expect(state.lastFailedMessage).toBeNull();
    expect(state.sending).toBe(false);
  });

  it("forwards the caller's signal to the request", async () => {
    mockSendChatMessage.mockResolvedValue({ success: true, data: { message: "ok", conversationId: "conv-1" } });
    const controller = new AbortController();

    await useChatStore.getState().sendMessage("hi", { signal: controller.signal });

    expect(mockSendChatMessage.mock.calls[0]?.[4]).toBe(controller.signal);
  });
});

describe("P0 — retry", () => {
  it("starts exactly one request however many times the banner is clicked in one tick", async () => {
    useChatStore.setState({ lastFailedMessage: "try again", error: "failed" });
    const gate = deferred<unknown>();
    mockSendChatMessage.mockReturnValue(gate.promise);

    const state = useChatStore.getState();
    const first = state.retryMessage();
    const second = state.retryMessage();
    const third = state.retryMessage();

    expect(mockSendChatMessage).toHaveBeenCalledTimes(1);
    expect(mockSendChatMessage.mock.calls[0]?.[0]).toBe("try again");

    gate.resolve({ success: true, data: { message: "ok", conversationId: "conv-1" } });
    await Promise.all([first, second, third]);

    expect(mockSendChatMessage).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().lastFailedMessage).toBeNull();
    expect(useChatStore.getState().error).toBeNull();
  });

  it("does nothing when a turn is already in flight", async () => {
    useChatStore.setState({ lastFailedMessage: "try again", sending: true });

    await useChatStore.getState().retryMessage();

    expect(mockSendChatMessage).not.toHaveBeenCalled();
    expect(useChatStore.getState().lastFailedMessage).toBe("try again");
  });

  it("does nothing when there is nothing to retry", async () => {
    await useChatStore.getState().retryMessage();
    expect(mockSendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps the message retryable when the retry itself fails", async () => {
    useChatStore.setState({ lastFailedMessage: "again", error: "failed" });
    mockSendChatMessage.mockResolvedValue({
      success: false,
      error: { code: "SERVER_ERROR", message: "Server error" },
    });

    await useChatStore.getState().retryMessage();

    expect(useChatStore.getState().lastFailedMessage).toBe("again");
    expect(useChatStore.getState().error).toBe("Server error");
  });
});
