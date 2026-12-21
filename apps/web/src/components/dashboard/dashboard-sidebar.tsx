"use client";

// ---------------------------------------------------------------------------
// Sprint 4.2 — Dashboard sidebar.
//
// One component serves both breakpoints: it is rendered fixed on desktop and
// inside the mobile drawer on small screens, so there is a single nav to keep
// correct. `onNavigate` lets the drawer close itself on selection without the
// sidebar knowing a drawer exists.
// ---------------------------------------------------------------------------

import { useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { usePathname } from "next/navigation";
import { LogOut, Pin, PinOff, User } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { useUiPrefs } from "@/lib/ui-prefs";
import { NAV_GROUPS, activeNavHref } from "./nav";

export function DashboardSidebar({
  onNavigate,
  collapsible = false,
}: {
  onNavigate?: () => void;
  /**
   * UI V2 — render as a rail that reveals its labels on hover or focus.
   *
   * The reveal is pure CSS (`group-hover` / `group-focus-within` on the parent),
   * which is deliberate: a JS hover handler would leave keyboard users with a
   * permanently collapsed rail, and pointer events do not fire for tab
   * navigation. Labels stay in the DOM at all times and are only faded, so a
   * screen reader still announces "Dashboard" rather than an unlabelled icon.
   *
   * Off for the mobile drawer, which is already a full-width panel.
   */
  collapsible?: boolean;
}) {
  const pathname = usePathname();
  const active = activeNavHref(pathname);
  const { user, logout } = useAuth();
  const reduced = useReducedMotion();
  const pinned = useUiPrefs((s) => s.sidebarPinned);
  const setPinned = useUiPrefs((s) => s.setSidebarPinned);
  // Pointer-driven only; keyboard users get the focus ring and the CSS reveal.
  const [hovered, setHovered] = useState<string | null>(null);
  const glide = !reduced && collapsible;
  const flat = NAV_GROUPS.flatMap((g) => g.items.filter((i) => i.available).map((i) => i.href));
  const hoveredIndex = hovered ? flat.indexOf(hovered) : -1;
  const lift = (href: string) => {
    if (!glide || hoveredIndex < 0) return 1;
    const d = Math.abs(flat.indexOf(href) - hoveredIndex);
    return d === 0 ? 1.22 : d === 1 ? 1.08 : 1;
  };

  // Fades with the rail. `whitespace-nowrap` stops the text reflowing mid
  // transition, which otherwise reads as a jitter rather than a slide.
  const revealed = collapsible
    ? "whitespace-nowrap -translate-x-2 opacity-0 transition-[opacity,transform] duration-200 ease-out group-hover:translate-x-0 group-hover:opacity-100 group-hover:delay-100 group-focus-within:translate-x-0 group-focus-within:opacity-100 group-data-[pinned=true]:translate-x-0 group-data-[pinned=true]:opacity-100 motion-reduce:transition-none"
    : "";

  return (
    <div
      data-testid="dashboard-sidebar"
      data-collapsible={collapsible ? "true" : undefined}
      className={cn(
        "flex h-full w-full flex-col overflow-hidden border-r border-sys-line bg-sys-deep",
        // Glass: a translucent petrol sheet over a blurred page, with a lit top
        // edge and a faint gold bloom so it reads as a material, not a flat box.
        collapsible &&
          "border-white/10 bg-gradient-to-b from-white/[0.07] to-white/[0.02] bg-sys-deep/60 shadow-[inset_-1px_0_0_rgba(255,255,255,0.06),inset_0_1px_0_rgba(255,255,255,0.12),12px_0_40px_-12px_rgba(0,0,0,0.6)] backdrop-blur-2xl backdrop-saturate-150 group-hover:bg-sys-deep/75"
      )}
    >
      {/* Brand */}
      <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-sys-line px-4">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-sys-cyan shadow-[0_0_10px_2px_rgba(232,181,106,0.55)]"
        />
        <span className={cn("font-display text-sm font-medium text-sys-text", revealed)}>
          Jarvis
        </span>
      </div>

      {/* Navigation */}
      <nav aria-label="Dashboard" className={cn(
          "flex-1 overflow-y-auto overflow-x-hidden px-2 py-4",
          collapsible
            ? "rail-scroll overscroll-contain [mask-image:linear-gradient(to_bottom,transparent,black_14px,black_calc(100%-14px),transparent)]"
            : "no-scrollbar"
        )}>
        <div onMouseLeave={() => setHovered(null)}>
        {NAV_GROUPS.map((group) => (
          <div key={group.title} className="mb-5 last:mb-0">
            <p
              className={cn(
                "px-3 pb-1.5 text-xs text-sys-dim/80",
                revealed
              )}
            >
              {group.title}
            </p>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = item.available && active === item.href;

                if (!item.available) {
                  return (
                    <li key={item.href}>
                      <span
                        data-testid={`nav-soon-${item.label.toLowerCase().replace(/\s+/g, "-")}`}
                        aria-disabled="true"
                        className="flex cursor-not-allowed items-center gap-2.5 rounded-md px-3 py-2 text-sm text-sys-dim"
                      >
                        <Icon size={15} className="shrink-0" aria-hidden="true" />
                        <span className={cn("truncate", revealed)}>{item.label}</span>
                        <span className="ml-auto rounded border border-sys-line px-1.5 py-px font-mono text-xs uppercase tracking-hud text-sys-dim">
                          Soon
                        </span>
                      </span>
                    </li>
                  );
                }

                return (
                  <li key={item.href} onMouseEnter={() => setHovered(item.href)}>
                    <Link
                      href={item.href}
                      onClick={onNavigate}
                      onFocus={() => setHovered(item.href)}
                      onBlur={() => setHovered(null)}
                      aria-current={isActive ? "page" : undefined}
                      data-testid={`nav-${item.label.toLowerCase().replace(/\s+/g, "-")}`}
                      className={cn(
                        "sys-focus relative flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
                        isActive ? "text-white" : cn("text-sys-text/75 hover:text-white", !glide && "hover:bg-white/[0.06]")
                      )}
                    >
                      {/* One glass pill that GLIDES between rows as the cursor
                          moves, rather than each row flashing its own. */}
                      {glide && hovered === item.href && !isActive && (
                        <motion.span
                          layoutId="nav-hover-pill"
                          aria-hidden="true"
                          className="absolute inset-0 rounded-md bg-white/[0.07] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]"
                          transition={{ type: "spring", stiffness: 520, damping: 38 }}
                        />
                      )}
                      {/* Where you are. Its bar and wash slide to the next page
                          when you navigate, so position change is visible. */}
                      {isActive && (
                        <motion.span
                          layoutId={glide ? "nav-active-wash" : undefined}
                          aria-hidden="true"
                          className="absolute inset-0 rounded-md bg-sys-cyan/[0.1] shadow-[inset_0_0_0_1px_rgba(232,181,106,0.18)]"
                          transition={{ type: "spring", stiffness: 420, damping: 36 }}
                        >
                          <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-sys-cyan" />
                        </motion.span>
                      )}
                      <motion.span
                        aria-hidden="true"
                        className="relative flex shrink-0"
                        animate={glide ? { scale: lift(item.href), y: hovered === item.href ? -1 : 0 } : undefined}
                        transition={{ type: "spring", stiffness: 500, damping: 26 }}
                      >
                        <Icon size={15} className={cn(isActive ? "text-sys-cyan" : "text-sys-dim")} />
                      </motion.span>
                      <span className={cn("relative truncate", revealed)}>{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        </div>
      </nav>

      {/* Operator */}
      <div className="shrink-0 border-t border-sys-line px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <User size={14} className="shrink-0 text-sys-dim" aria-hidden="true" />
            <span data-testid="sidebar-user" className={cn("truncate text-xs text-sys-text/80", revealed)}>
              {user?.name || user?.email || "Operator"}
            </span>
          </div>
          {collapsible && (
            <button
              type="button"
              onClick={() => setPinned(!pinned)}
              aria-pressed={pinned}
              aria-label={pinned ? "Unpin sidebar" : "Keep sidebar open"}
              title={pinned ? "Unpin sidebar" : "Keep sidebar open"}
              data-testid="sidebar-pin"
              className={cn(
                "sys-focus rounded p-1.5 transition-colors hover:bg-white/[0.04] hover:text-white",
                pinned ? "text-sys-cyan" : "text-sys-dim",
                // Out of the layout while the rail is narrow, so it cannot push
                // the sign-out button off the edge.
                "hidden group-hover:inline-flex group-focus-within:inline-flex group-data-[pinned=true]:inline-flex"
              )}
            >
              {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            onClick={logout}
            data-testid="sidebar-logout"
            aria-label="Sign out"
            title="Sign out"
            className="sys-focus rounded p-1.5 text-sys-dim transition-colors hover:bg-white/[0.04] hover:text-white"
          >
            <LogOut size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
