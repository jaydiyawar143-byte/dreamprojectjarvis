import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  listConversations: vi.fn(),
  updateConversation: vi.fn(),
  deleteConversation: vi.fn(),
  getConversation: vi.fn(),
  sendChatMessage: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);

import { Sidebar } from "../src/components/sidebar";
import { useChatStore } from "../src/lib/chat-store";
import { useUiPrefs } from "../src/lib/ui-prefs";

const conv = (id: string, title: string | null) => ({
  id, title, userId: "u", agentId: null, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z",
});

describe("conversation list management", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listConversations.mockImplementation(async (o?: { archived?: boolean }) => ({
      success: true,
      data: o?.archived ? [conv("z", "Old chat")] : [conv("a", "Goa trip"), conv("b", null)],
    }));
    api.updateConversation.mockResolvedValue({ success: true });
    api.deleteConversation.mockResolvedValue({ success: true });
    useChatStore.setState({ conversations: [], archivedConversations: [], conversationsLoaded: false, activeConversationId: null, messages: [] });
    window.localStorage.clear();
    useUiPrefs.setState({ pinnedChats: [], hydrated: false });
  });

  it("shows the title, and New Conversation only for an untitled one", async () => {
    render(<Sidebar />);
    expect(await screen.findByText("Goa trip")).toBeInTheDocument();
    expect(screen.getByText("New Conversation")).toBeInTheDocument();
  });

  it("renames from the menu", async () => {
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText("Options for Goa trip"));
    fireEvent.click(screen.getByRole("menuitem", { name: /rename/i }));
    const input = await screen.findByLabelText("Conversation name");
    fireEvent.change(input, { target: { value: "Goa plan" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(api.updateConversation).toHaveBeenCalledWith("a", { title: "Goa plan" }));
    expect(await screen.findByText("Goa plan")).toBeInTheDocument();
  });

  it("archives from the menu", async () => {
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText("Options for Goa trip"));
    fireEvent.click(screen.getByRole("menuitem", { name: /archive/i }));
    await waitFor(() => expect(api.updateConversation).toHaveBeenCalledWith("a", { archived: true }));
  });

  it("asks before deleting, and keeps the chat if the user backs out", async () => {
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText("Options for Goa trip"));
    fireEvent.click(screen.getByRole("menuitem", { name: /delete/i }));
    expect(screen.getByText(/cannot be undone/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /keep/i }));
    expect(api.deleteConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("menuitem", { name: /delete/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^delete$/i }));
    await waitFor(() => expect(api.deleteConversation).toHaveBeenCalledWith("a"));
    await waitFor(() => expect(screen.queryByText("Goa trip")).not.toBeInTheDocument());
  });

  it("lists archived chats behind the Archived button", async () => {
    render(<Sidebar />);
    await screen.findByText("Goa trip");
    fireEvent.click(screen.getByRole("button", { name: /archived/i }));
    expect(await screen.findByText("Old chat")).toBeInTheDocument();
    expect(api.listConversations).toHaveBeenCalledWith({ archived: true });
  });

  it("shows a skeleton until the first list arrives", () => {
    api.listConversations.mockImplementation(() => new Promise(() => undefined));
    render(<Sidebar />);
    expect(screen.getByTestId("chat-skeleton")).toBeInTheDocument();
    expect(screen.queryByText("No conversations yet")).not.toBeInTheDocument();
  });

  it("filters by search", async () => {
    render(<Sidebar />);
    await screen.findByText("Goa trip");
    fireEvent.change(screen.getByLabelText("Search conversations"), { target: { value: "xyz" } });
    expect(screen.getByText("No chats match")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search conversations"), { target: { value: "goa" } });
    expect(screen.getByText("Goa trip")).toBeInTheDocument();
    expect(screen.queryByText("New Conversation")).not.toBeInTheDocument();
  });

  it("groups by day and lifts pinned chats to the top", async () => {
    api.listConversations.mockImplementation(async () => ({
      success: true,
      data: [
        { ...conv("a", "Today chat"), updatedAt: new Date().toISOString() },
        { ...conv("b", "Old chat"), updatedAt: "2025-01-01T00:00:00Z" },
      ],
    }));
    render(<Sidebar />);
    await screen.findByText("Today chat");
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByText("Older")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Options for Old chat"));
    fireEvent.click(screen.getByRole("menuitem", { name: /pin to top/i }));
    expect(await screen.findByText("Pinned")).toBeInTheDocument();
    expect(useUiPrefs.getState().pinnedChats).toEqual(["b"]);
  });

  it("offers Undo after archiving", async () => {
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText("Options for Goa trip"));
    fireEvent.click(screen.getByRole("menuitem", { name: /archive/i }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    await waitFor(() => expect(api.updateConversation).toHaveBeenLastCalledWith("a", { archived: false }));
  });
});
