// Proposals — /proposals is protected and wears the dashboard shell. The
// builder fills the content area and scrolls inside its own frame.
import type { ReactNode } from "react";
import { RequireAuth } from "@/components/require-auth";
import { DashboardShell } from "@/components/dashboard/dashboard-shell";

export default function ProposalsLayout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <DashboardShell fullscreen>{children}</DashboardShell>
    </RequireAuth>
  );
}
