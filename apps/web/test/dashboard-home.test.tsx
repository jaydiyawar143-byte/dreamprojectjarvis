// The home view: which dashboard is shown, and voice mode never leaving the
// microphone open behind a closed screen.

import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";

let search = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("../src/components/dashboard/command-center", () => ({
  CommandCenter: () => <div data-testid="widget-grid" />,
}));
vi.mock("../src/components/dashboard/home/home-view", () => ({
  HomeView: ({ switcher }: { switcher: React.ReactNode }) => <div data-testid="home-view">{switcher}</div>,
}));

import { DashboardHome } from "../src/components/dashboard/dashboard-home";
import { VoiceStage } from "../src/components/dashboard/home/voice-stage";
import { useVoiceStore } from "../src/lib/voice/voice-store";

beforeEach(() => {
  search = "";
  window.localStorage.clear();
});

describe("dashboard views", () => {
  it("opens on home, and remembers a switch to widgets", () => {
    const first = render(<DashboardHome />);
    fireEvent.click(screen.getByTestId("show-widgets"));
    expect(screen.getByTestId("widget-grid")).toBeInTheDocument();
    first.unmount();

    render(<DashboardHome />);
    expect(screen.getByTestId("widget-grid")).toBeInTheDocument();
  });

  it("sends ?office=open to the widgets, which own the office", () => {
    search = "office=open";
    render(<DashboardHome />);
    expect(screen.getByTestId("widget-grid")).toBeInTheDocument();
  });
});

describe("voice stage and approvals", () => {
  const cancel = vi.fn();
  beforeEach(() => {
    cancel.mockClear();
    useVoiceStore.setState({ state: "listening", conversationMode: false, notice: null, cancel });
  });

  it("stays open when an approval was already waiting", () => {
    const onClose = vi.fn();
    render(<VoiceStage status={{}} needsApproval onClose={onClose} />);
    expect(onClose).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("Close stops a microphone that is still waiting for permission", () => {
    useVoiceStore.setState({ state: "requesting-permission" });
    render(<VoiceStage status={{}} needsApproval={false} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(cancel).toHaveBeenCalled();
  });

  it("a new approval stops a microphone that is still waiting for permission", () => {
    useVoiceStore.setState({ state: "requesting-permission" });
    const onClose = vi.fn();
    const view = render(<VoiceStage status={{}} needsApproval={false} onClose={onClose} />);
    act(() => view.rerender(<VoiceStage status={{}} needsApproval onClose={onClose} />));
    expect(cancel).toHaveBeenCalled();
  });

  it("closes for a new approval and stops the microphone", () => {
    const onClose = vi.fn();
    const view = render(<VoiceStage status={{}} needsApproval={false} onClose={onClose} />);
    act(() => view.rerender(<VoiceStage status={{}} needsApproval onClose={onClose} />));
    expect(cancel).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
