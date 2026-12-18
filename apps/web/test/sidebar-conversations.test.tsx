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
    useChatStore.setState({ conversations: [], archivedConversations: [], activeConversationId: null, messages: [] });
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
});
