// ---------------------------------------------------------------------------
// Reliability Fix 01 — public web research, named in one place.
//
// The tool, the agents' allowlists and the composition root all refer to the
// same id. Keeping the id here (rather than a string repeated in three
// packages) is what lets the server say "this tool is switched off" using the
// exact id the model may name.
//
// WHAT THIS IS NOT. It grants nothing. A tool id in this file is a name, not a
// permission; the grant stays in `agent-policy.ts` and the registration stays
// in the container, both of which read this constant.
// ---------------------------------------------------------------------------

/** The one tool that searches the public web and reads result pages. */
export const WEB_RESEARCH_TOOL_ID = "web.research" as const;

/** The tool as a list, for the places that grant or explain a group. */
export const WEB_RESEARCH_TOOL_IDS: readonly string[] = Object.freeze([WEB_RESEARCH_TOOL_ID]);

/**
 * What a conversation is told when the tool was not registered.
 *
 * `BROWSER_ENABLED` is the single operator switch for reading public pages
 * (`isPageResearchEnabled`). A grant is compile-time, so a model can name this
 * tool on a server that never registered it; this is the honest answer, and it
 * names the exact requirement rather than pretending a search happened.
 */
export const WEB_RESEARCH_UNAVAILABLE =
  "Web research is switched off on this server. An administrator can switch it on by setting BROWSER_ENABLED=true and restarting.";
