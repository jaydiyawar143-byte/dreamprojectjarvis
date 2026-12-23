import type { ReactNode } from "react";
import { RequireAuth } from "@/components/require-auth";

export default function SetupLayout({ children }: { children: ReactNode }) {
  return <RequireAuth>{children}</RequireAuth>;
}
