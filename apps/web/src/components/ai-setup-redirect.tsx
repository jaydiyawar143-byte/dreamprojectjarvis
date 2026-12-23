"use client";

// Sends a user who cannot chat yet (no key of their own, and none on the
// server) to the Setup page. Any failure leaves them where they are.
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { getAIKeyStatus } from "@/lib/api";

export function AISetupRedirect() {
  const router = useRouter();
  useEffect(() => {
    let live = true;
    Promise.resolve(getAIKeyStatus?.())
      .then((res) => {
        const status = res?.data;
        if (live && status?.configured === false && status.serverProvider === false) router.replace("/setup");
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [router]);
  return null;
}
