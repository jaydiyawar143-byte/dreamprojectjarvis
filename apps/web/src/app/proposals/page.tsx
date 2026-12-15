"use client";

// ---------------------------------------------------------------------------
// Proposals — the client-proposal builder inside the dashboard.
//
// The builder is a static page (public/proposal-builder) in an iframe on the
// same origin. It holds no login of its own: this page hands it the API base
// and the current access token by postMessage, and hands a fresh one whenever
// the builder says its call was refused. The token never goes in a URL.
//
// Every call the builder makes reaches /api/v1/proposals, whose router runs
// the `proposal.*` tools through the executor — the same tools JARVIS uses
// when a proposal is asked for in chat. "Past proposals" lists what JARVIS
// saved; opening one loads it into the builder, where it is checked and
// downloaded as PDF or Word.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getAccessToken,
  getProposal,
  listProposals,
  proposalsApiBase,
  refreshAccessToken,
  type ProposalSummary,
} from "@/lib/api";
import { Button } from "@/components/ui/primitives";

const FRAME_SRC = "/proposal-builder/index.html";

export default function ProposalsPage() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [past, setPast] = useState<ProposalSummary[] | null>(null);
  const [showPast, setShowPast] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const post = useCallback((message: Record<string, unknown>) => {
    frame.current?.contentWindow?.postMessage(message, window.location.origin);
  }, []);

  const sendAuth = useCallback(async (refresh: boolean) => {
    if (refresh) await refreshAccessToken();
    const token = getAccessToken();
    if (token) post({ type: "jarvis-auth", token, apiBase: proposalsApiBase() });
  }, [post]);

  // The builder asks; this page answers. Only messages from our own origin
  // and from our own frame are listened to.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: string } | null;
      if (data?.type === "jarvis-auth-request") void sendAuth(false);
      if (data?.type === "jarvis-auth-refresh") void sendAuth(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [sendAuth]);

  const loadPast = useCallback(async () => {
    setError(null);
    const res = await listProposals();
    if (res.success && res.data) setPast(res.data.proposals);
    else setError(res.error?.message ?? "Could not load saved proposals.");
  }, []);

  useEffect(() => {
    if (showPast && past === null) void loadPast();
  }, [showPast, past, loadPast]);

  const open = useCallback(
    async (id: string) => {
      setError(null);
      const res = await getProposal(id);
      if (res.success && res.data) {
        post({ type: "jarvis-open-proposal", state: res.data.proposal.builderState });
        setShowPast(false);
      } else {
        setError(res.error?.message ?? "Could not open that proposal.");
      }
    },
    [post]
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-sys-line/70 px-4 py-2">
        <div className="min-w-0">
          <h1 className="text-base font-semibold text-white">Proposals</h1>
          <p className="text-xs text-sys-dim">Build a client proposal, or ask JARVIS in chat — saved proposals open here.</p>
        </div>
        <Button variant={showPast ? "primary" : "secondary"} size="sm" onClick={() => setShowPast((v) => !v)}>
          Past proposals
        </Button>
      </div>
      {showPast && (
        <div className="max-h-56 overflow-y-auto border-b border-sys-line/70 px-4 py-2" data-testid="proposals-past">
          {error && <p className="text-xs text-sys-danger">{error}</p>}
          {past === null && !error && <p className="text-xs text-sys-dim">Loading…</p>}
          {past !== null && past.length === 0 && (
            <p className="text-xs text-sys-dim">No saved proposals yet. Ask JARVIS: “Make a Growth proposal for Legaacy Reaalty for 3 months.”</p>
          )}
          {past !== null && past.length > 0 && (
            <ul className="divide-y divide-sys-line/50">
              {past.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-1.5 text-sm">
                  <span className="min-w-0 truncate text-sys-text">
                    <span className="font-medium">{p.clientName}</span>
                    <span className="ml-2 text-xs text-sys-dim">
                      {p.reference} · {new Date(p.createdAt).toLocaleDateString()} · {p.total}
                    </span>
                  </span>
                  <Button size="sm" onClick={() => void open(p.id)}>
                    Open
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <iframe
        ref={frame}
        src={FRAME_SRC}
        title="Proposal builder"
        className="min-h-0 w-full flex-1 border-0 bg-white"
        onLoad={() => void sendAuth(false)}
      />
    </div>
  );
}
