"use client";

// ---------------------------------------------------------------------------
// Sprint 4.2 — Dashboard top bar.
//
// Chrome that does not change between routes: the drawer trigger below lg, the
// current section, and a live connection dot. It carries no page title — that
// belongs to PageHeader, inside the page's own measure.
// ---------------------------------------------------------------------------

import { Menu, Search } from "lucide-react";
import { usePathname } from "next/navigation";
import { OPEN_PALETTE_EVENT } from "@/components/command-palette";
import { NAV_ITEMS, activeNavHref } from "./nav";

export function DashboardTopbar({ onOpenNav }: { onOpenNav: () => void }) {
  const pathname = usePathname();
  const active = activeNavHref(pathname);
  const section = NAV_ITEMS.find((i) => i.href === active)?.label ?? "JARVIS";

  return (
    <header
      data-testid="dashboard-topbar"
      className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b border-sys-line bg-sys-deep/90 px-4 backdrop-blur-md sm:px-6"
    >
      <button
        type="button"
        onClick={onOpenNav}
        data-testid="open-nav"
        aria-label="Open navigation"
        className="sys-focus -ml-1 rounded p-2 text-sys-text transition-colors hover:bg-white/[0.04] hover:text-white lg:hidden"
      >
        <Menu size={18} aria-hidden="true" />
      </button>

      <span
        data-testid="topbar-section"
        className="font-display text-sm text-sys-text/85"
      >
        {section}
      </span>

      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
        aria-label="Search pages and chats"
        data-testid="open-palette"
        className="sys-focus ml-auto flex items-center gap-2 rounded-full border border-sys-line px-3 py-1.5 text-xs text-sys-dim transition-colors hover:border-sys-cyan/50 hover:text-white"
      >
        <Search size={13} aria-hidden="true" />
        <span className="hidden sm:inline">Search</span>
        <kbd className="hidden rounded border border-sys-line px-1 text-[10px] sm:inline">Ctrl K</kbd>
      </button>

      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-sys-ok animate-sys-pulse"
        />
        <span className="hidden text-xs text-sys-dim sm:inline">
          Connected
        </span>
      </div>
    </header>
  );
}
