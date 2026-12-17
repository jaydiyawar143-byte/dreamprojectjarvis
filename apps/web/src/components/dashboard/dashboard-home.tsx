"use client";

// ---------------------------------------------------------------------------
// Which dashboard is on screen: the home view (default) or the widget grid.
//
// The choice is a per-browser convenience, so it lives in localStorage and is
// allowed to be missing. `?office=open` belongs to the widget grid, which owns
// the Virtual Office, so it always lands there.
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { LayoutGrid, Home } from "lucide-react";
import { CommandCenter } from "./command-center";
import { HomeView } from "./home/home-view";

const STORAGE_KEY = "jarvis.dashboard.view";

export function DashboardHome() {
  const search = useSearchParams();
  const officeRequested = search?.get("office") === "open";
  const [view, setView] = useState<"home" | "widgets">("home");

  useEffect(() => {
    try {
      if (window.localStorage.getItem(STORAGE_KEY) === "widgets") setView("widgets");
    } catch {
      // Storage can be unavailable; the home view is a fine answer.
    }
  }, []);

  const choose = (next: "home" | "widgets") => {
    setView(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Not remembered, which costs one click next time.
    }
  };

  // Arriving for the office keeps the grid on screen after the parameter is
  // removed, rather than switching views under the open dialog.
  useEffect(() => {
    if (officeRequested) setView("widgets");
  }, [officeRequested]);

  if (view === "home" && !officeRequested) {
    return (
      <HomeView
        switcher={
          <button
            type="button"
            data-testid="show-widgets"
            onClick={() => choose("widgets")}
            className="sys-focus flex items-center gap-1.5 rounded-full border border-sys-line px-3 py-1.5 text-xs text-sys-dim transition-colors hover:border-sys-cyan/40 hover:text-sys-text"
          >
            <LayoutGrid size={12} aria-hidden="true" />
            Widgets
          </button>
        }
      />
    );
  }

  return (
    <div className="relative h-full min-h-0">
      <button
        type="button"
        data-testid="show-home"
        onClick={() => choose("home")}
        className="sys-focus absolute left-3 top-2.5 z-30 flex items-center gap-1.5 rounded-full border border-sys-line bg-sys-deep px-3 py-1 text-xs text-sys-dim transition-colors hover:text-sys-text"
      >
        <Home size={12} aria-hidden="true" />
        Home
      </button>
      <CommandCenter />
    </div>
  );
}
