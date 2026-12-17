// The Speak button on the home view must be able to try again after the microphone was blocked.

import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("../src/components/orb/jarvis-orb", () => ({ JarvisOrb: () => <div /> }));
vi.mock("../src/components/dashboard/home/today-rail", () => ({ TodayRail: () => <div /> }));
vi.mock("../src/components/dashboard/home/voice-stage", () => ({ VoiceStage: () => <div /> }));
vi.mock("../src/components/dashboard/command-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/dashboard/command-state")>()),
  usePendingApprovals: () => ({ approvals: [], loadApprovals: vi.fn() }),
}));

import { HomeView } from "../src/components/dashboard/home/home-view";
import { useVoiceStore } from "../src/lib/voice/voice-store";

describe("Speak on the home view", () => {
  it.each(["idle", "error", "permission-denied"] as const)("starts listening from %s", (state) => {
    const startListening = vi.fn();
    useVoiceStore.setState({ state, available: true, notice: null, startListening });
    render(<HomeView />);
    fireEvent.click(screen.getByTestId("speak-button"));
    expect(startListening).toHaveBeenCalledTimes(1);
  });

  it.each(["listening", "processing", "speaking"] as const)("starts nothing while a turn is %s", (state) => {
    const startListening = vi.fn();
    useVoiceStore.setState({ state, available: true, notice: null, startListening });
    render(<HomeView />);
    fireEvent.click(screen.getByTestId("speak-button"));
    expect(startListening).not.toHaveBeenCalled();
  });
});
