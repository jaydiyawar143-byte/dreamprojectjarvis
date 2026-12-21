import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  getCrypto: vi.fn(async () => ({ success: true, data: { value: [{ id: "b", symbol: "btc", price: 45000, changePct24h: -1.3 }] } })),
  getPreferences: vi.fn(async () => ({ success: true, data: { preferences: { weatherLocation: null } } })),
  getSystemSnapshot: vi.fn(async () => null),
  getWeather: vi.fn(async () => null),
  listTasks: vi.fn(async () => ({ success: true, data: { tasks: [] } })),
  getConversation: vi.fn(async () => ({ success: false })),
  listConversations: vi.fn(async () => ({
    success: true,
    data: [{ id: "a", title: "Goa trip", userId: "u", agentId: null, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z" }],
  })),
}));
vi.mock("../src/lib/api", () => api);

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/dashboard" }));

import { TodayRail } from "../src/components/dashboard/home/today-rail";
import { CommandPalette } from "../src/components/command-palette";
import { RAIL_DEFAULT, RAIL_MAX, RAIL_MIN, useUiPrefs } from "../src/lib/ui-prefs";
import { useChatStore } from "../src/lib/chat-store";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useUiPrefs.setState({ railWidth: RAIL_DEFAULT, sidebarPinned: false, pinnedChats: [], hydrated: false });
  useChatStore.setState({ conversations: [], conversationsLoaded: false, activeConversationId: null });
});

describe("right rail", () => {
  it("shows the readings in full when there is no conversation", () => {
    render(<TodayRail />);
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.queryByTestId("rail-summary")).not.toBeInTheDocument();
  });

  it("folds the readings into one line while a conversation is open, and expands on request", () => {
    render(<TodayRail><div>transcript</div></TodayRail>);
    expect(screen.getByTestId("rail-summary")).toBeInTheDocument();
    expect(screen.queryByText("Markets")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rail-summary"));
    expect(screen.getByText("Markets")).toBeInTheDocument();
    expect(screen.getByText("transcript")).toBeInTheDocument();
  });

  it("offers a way back when the conversation is hidden", () => {
    const show = vi.fn();
    render(<TodayRail hasConversation onShowConversation={show} />);
    fireEvent.click(screen.getByTestId("rail-show-conversation"));
    expect(show).toHaveBeenCalled();
  });

  it("resizes from the keyboard within limits, remembers it, and resets", () => {
    render(<TodayRail />);
    const handle = screen.getByTestId("rail-resize");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(useUiPrefs.getState().railWidth).toBe(RAIL_DEFAULT + 16);
    fireEvent.keyDown(handle, { key: "End" });
    expect(useUiPrefs.getState().railWidth).toBe(RAIL_MAX);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(useUiPrefs.getState().railWidth).toBe(RAIL_MAX);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(useUiPrefs.getState().railWidth).toBe(RAIL_MIN);
    expect(JSON.parse(window.localStorage.getItem("jarvis.ui.prefs.v1")!).railWidth).toBe(RAIL_MIN);
    fireEvent.doubleClick(handle);
    expect(useUiPrefs.getState().railWidth).toBe(RAIL_DEFAULT);
  });
});

describe("command palette", () => {
  it("opens with Ctrl+K, filters, and runs the chosen entry", async () => {
    render(<CommandPalette />);
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    });
    const input = await screen.findByLabelText("Search pages and chats", { selector: "input" });
    await waitFor(() => expect(screen.getByText("Goa trip")).toBeInTheDocument());
    fireEvent.change(input, { target: { value: "goa" } });
    expect(screen.queryByText("Dashboard")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(push).toHaveBeenCalledWith("/chat");
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    render(<CommandPalette />);
    act(() => {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
    });
    const input = await screen.findByLabelText("Search pages and chats", { selector: "input" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  });
});
