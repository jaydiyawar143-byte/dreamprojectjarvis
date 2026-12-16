// ---------------------------------------------------------------------------
// P0 — the composer: one send per message, a Stop that cancels, and a failed
// message put back for the person to retry.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";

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

vi.mock("@/components/voice/mic-button", () => ({
  MicButton: () => null,
  useVoiceLocksComposer: () => false,
}));
vi.mock("@/components/voice/voice-status", () => ({ VoiceStatus: () => null }));

import { MessageInput } from "../src/components/message-input";
import { useChatStore } from "@/lib/chat-store";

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

function type(text: string) {
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: text } });
  return box;
}

describe("P0 — the composer", () => {
  it("sends once when Enter and the button land in the same tick", async () => {
    mockSendChatMessage.mockReturnValue(new Promise(() => {}));
    render(<MessageInput disabled={false} conversationId="conv-1" />);
    const box = type("hello");

    act(() => {
      fireEvent.keyDown(box, { key: "Enter" });
      fireEvent.click(screen.getByLabelText("Send message"));
      fireEvent.keyDown(box, { key: "Enter" });
    });

    expect(mockSendChatMessage).toHaveBeenCalledTimes(1);
  });

  it("swaps Send for Stop while a typed turn runs, and Stop cancels it without an error", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockSendChatMessage.mockImplementation(
      (_m: string, _c: unknown, _a: unknown, _k: unknown, signal?: AbortSignal) =>
        new Promise((resolve) => {
          capturedSignal = signal;
          signal?.addEventListener("abort", () =>
            resolve({ success: false, error: { code: "ABORTED", message: "Request was cancelled" } })
          );
        })
    );
    render(<MessageInput disabled={false} conversationId="conv-1" />);
    type("a long question");

    act(() => {
      fireEvent.click(screen.getByLabelText("Send message"));
    });

    const stop = await screen.findByLabelText("Stop response");
    expect(screen.queryByLabelText("Send message")).toBeNull();
    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      fireEvent.click(stop);
    });

    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeTruthy());
    expect(capturedSignal?.aborted).toBe(true);
    const state = useChatStore.getState();
    expect(state.error).toBeNull();
    expect(state.lastFailedMessage).toBeNull();
    expect(state.sending).toBe(false);
  });

  it("puts a failed message back in the box so it can be sent again", async () => {
    mockSendChatMessage.mockResolvedValue({
      success: false,
      error: { code: "CHAT_TIMEOUT", message: "JARVIS took too long to answer." },
    });
    render(<MessageInput disabled={false} conversationId="conv-1" />);
    type("please answer");

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Send message"));
    });

    await waitFor(() =>
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("please answer")
    );
    expect(useChatStore.getState().lastFailedMessage).toBe("please answer");
  });
});
