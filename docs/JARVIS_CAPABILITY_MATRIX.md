# JARVIS Capability Matrix

What JARVIS can actually do, as of the code in this repository. Verified against the source on 2026-10-05, at commit `68628c0`.

Nothing is listed as implemented without a code path behind it. Where a capability is limited, the limit is written down rather than softened. Capabilities are described the way a person would ask for them; the internal tool identifiers live in [SKILLS.md](./SKILLS.md), which is the companion document for developers.

**Sources:** `packages/agents/src/agent-policy.ts` (who may call what, and what scheduled work may run), `apps/api/src/services/container.ts` (what is actually registered at startup, and on which condition), `apps/api/src/index.ts` (which routes mount), `packages/core/src/mcp-manifest.ts` (the reviewed MCP servers), `packages/core/src/capability-catalog.ts` (the user-facing wording), the test files named in the **Tested** column, and the risk register in [JARVIS_MASTER_AUDIT_AND_DEVELOPMENT_LEDGER.md](./JARVIS_MASTER_AUDIT_AND_DEVELOPMENT_LEDGER.md).

---

## How to read this matrix

| Status | Meaning |
|---|---|
| **Implemented** | Wired into the running system and reachable by a user today |
| **Partially implemented** | Present and working, with a stated limit |
| **Approval required** | Implemented, but every run stops for a human decision before anything outside JARVIS changes |
| **Not connected** | The code ships and registers itself only when the matching credentials or an explicit opt-in exist. Without them the capability is absent, and JARVIS says so instead of guessing |
| **Planned / not implemented** | Not in this repository |

"Approval required" is not a weaker form of implemented. It is the design: the allowlist decides who may *propose* an action, and the approval gate decides whether it *runs*.

| Column | Meaning |
|---|---|
| **Execution Path** | How a request reaches the outside world. Every tool call — from chat, from a dashboard button or from a scheduled task — runs through the one `ToolExecutor` |
| **Approval** | What has to happen before it runs. "None" means read-only |
| **Agent Scope** | Which agents' allowlists hold it: GA = `conversational-assistant`, Meta = `meta-ads-agent`, Analytics, Knowledge, Google Ads, Automation, Communication, Browser, Location, Marketing = `marketing-agent`. "All" means every agent |
| **Tested** | Representative test files, by name. Not an exhaustive list |

---

## Conversation and agents

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Conversational assistant | Implemented | chat route → orchestrator → GA; every request no domain owns lands here | — | GA | `sprint6-orchestration`, `capability-routing-e2e` |
| Meta Ads specialist | Implemented | registers always; its Meta tools exist only with Meta credentials | writes: approval | Meta | `meta-ads-agent`, `sprint6-specialized-agents` |
| Analytics specialist | Implemented | read-only agent; no write tool in its allowlist | None | Analytics | `sprint6-specialized-agents`, `meta-analytics-chat-access` |
| Knowledge specialist | Implemented | the orchestrator retrieves passages before the agent runs; the agent holds no search tool | None | Knowledge | `orchestrator-knowledge-rag` |
| Google Ads specialist | Not connected | registers only when `google.accounts` is registered | writes: approval | Google Ads | `sprint6-agent-wiring` |
| Automation specialist | Not connected | registers only when `n8n.trigger` is registered | approval | Automation | `sprint6-agent-wiring`, `n8n-tools` |
| Messaging specialist | Not connected | registers only when `whatsapp.send` is registered | approval | Communication | `sprint6-agent-wiring`, `whatsapp-tools` |
| Browser specialist | Not connected | registers only when browsing is switched on and a Chrome exists | actions: approval | Browser | `sprint7-browser-agent` |
| Location specialist | Implemented | the maps tools register unconditionally, so this agent is effectively always present | None | Location | `v3-google-maps` |
| Marketing specialist | Implemented (Phase 15) | registers whenever the marketing workspace tools do — always, because they need only the database. What it is *offered* differs by deployment: the page reads only where page research is switched on, the publish tools only where a publisher exists | publish: approval | Marketing | `marketing-agent-p15`, `marketing-wiring-p15` |
| Write-intent gate | Implemented | orchestrator, in front of every non-read-only tool call in the chat path: a write the user did not ask for is refused, never executed, and audited | — | All | `write-intent-gate`, `orchestrator-write-intent` |
| Role check before a pending action | Implemented (Phase 15) | orchestrator: an approval-gated call from a role that could not run it is refused before any pending action or approval row is created. Previously refused only at confirmation — nothing ran, but a request nobody could act on was shown | — | All | `marketing-agent-p15`, `marketing-e2e-pg.integration` |

Ten agents in total. When an agent is not registered, the request falls through to the general assistant rather than failing silently. One agent runs per request: a request that needs two agents' tools ("check my ads and WhatsApp me the summary") is not possible.

---

## Advertising — Meta and Google Ads

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Read Meta ad accounts, campaigns, ad sets, ads | Not connected | `meta.*` tools → `ToolExecutor` → `meta-graph`; registered only with `META_ACCESS_TOKEN` and `META_AD_ACCOUNT_ID` | None | GA, Meta, Analytics, Marketing | `meta-ads`, `container-wiring-meta-tools` |
| Read Meta performance insights | Not connected | as above | None | GA, Meta, Analytics, Marketing | `meta-insights-date-range` |
| Pause or resume a Meta campaign, ad set or ad | Approval required | approval row → `ToolExecutor` claims the journal and consumes the approval atomically → Meta | approval | GA, Meta | `meta-ads-write`, `approval-flow-regression` |
| Change a Meta campaign or ad set budget | Approval required | as above; bounded by a maximum value and caps on how far one change may move it | approval | GA, Meta | `meta-ads-budget` |
| Create a Meta campaign | Approval required | as above. Verified against mocks only; not exercised against a live account | approval | GA, Meta | `meta-ads-campaign` |
| Read Google Ads accounts, campaigns and insights | Not connected | `google.*` tools → `google-ads`; registered only when Google is configured **and** `JARVIS_ENCRYPTION_KEY` is set. The live grant lacks the `adwords` scope — ledger R-6 | None | GA, Google Ads, Analytics | `google-ads-tools` |
| Change anything in Google Ads | Planned / not implemented | No Google Ads write tool exists | — | — | — |
| Advertising beyond Meta and Google | Planned / not implemented | | — | — | — |

---

## Marketing intelligence pipeline

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| KPI calculation, aggregation, anomaly detection | Implemented | pure engines in `packages/core` | — | — | `kpi-engine`, `performance-aggregator`, `anomaly-engine` |
| Recommendation generation and confidence | Implemented | used by the on-demand analysis below | — | — | `recommendation-engine`, `recommendation-confidence` |
| On-demand account analysis | Not connected | one shared `AnalysisGenerator` behind the `meta.analyze` tool and `POST /api/v1/analysis`; reads through `ToolExecutor`, diagnoses through the model, persists one PROPOSED recommendation. Needs Meta credentials and an AI provider. **Until Phase 15 the tool was registered after the agents' tool definitions had been computed, so it worked from the dashboard button and was offered to no model in chat; it is now registered before them** | None — dry-run, read-only | GA, Meta, Analytics, Marketing | `analysis-parity`, `analysis-generator`, `meta-analysis-tool`, `marketing-wiring-p15` |
| Reading and executing a recommendation | Approval required | `RecommendationExecutionService` → approval → `ToolExecutor` | approval | REST and dashboard | `recommendation-bridge`, `phase116a-bridge-pg.integration` |
| Opportunity prioritisation and queue | Implemented | `/api/v1/opportunities` | — | REST and dashboard | `opportunity-scoring`, `opportunities` |
| Outcome measurement | Implemented | records created after an executed recommendation write; `OutcomeWorker` re-measures them on a background interval (`JARVIS_OUTCOME_WORKER_INTERVAL_MS`) — ledger R-32 | — | background | `outcome-engine`, `outcome-worker-scheduler`, `phase117b-outcome-pg.integration` |
| Historical outcome intelligence | Partially implemented | matching relies on outcome records, created at runtime only for executed recommendation writes | — | — | `historical-outcome-engine`, `phase118a-outcome-pg.integration` |
| A/B experimentation, automated bidding | Planned / not implemented | | — | — | — |
| Website or conversion analytics | Planned / not implemented | No landing-page or conversion data source | — | — | — |

---

## Marketing workspace

Added in Phase 15 (2026-10-12). One service, `MarketingService`, behind the `marketing.*` tools; chat and the `/marketing` page reach it through the same tools and the same `ToolExecutor`. The contract is [MARKETING.md](./MARKETING.md); what was verified and how is in [phases/phase-15.md](./phases/phase-15.md).

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Campaign workspaces — a name, goal, dates and status, with the content, research and reports kept under it | Implemented | `marketing.campaign.*` → `ToolExecutor` → `MarketingService` → PostgreSQL. A workspace in JARVIS; it creates and changes nothing in an ad account | None — JARVIS's own store | GA, Marketing | `marketing-e2e-pg.integration`, `marketing-p15-pg.integration`, `marketing-routes-p15` |
| Social content planning | Implemented | `marketing.content.plan` saves ideas and drafts; a model drafts the copy in chat and it is saved only when the user asks for it to be saved | None | GA, Marketing | `marketing-agent-p15`, `marketing-tools-p15`, `marketing-e2e-pg.integration` |
| Content calendar | Implemented | `marketing.content.list` / `.update`; `/marketing` → Calendar. **A date is a plan: nothing is published because a date arrives** | None | GA, Marketing | `marketing-content-p15`, `marketing-page`, `marketing-e2e-pg.integration` |
| Recording a post you published yourself | Implemented | `marketing.content.mark_published` → stored as *reported by you*, never as verified | None | GA, Marketing | `marketing-e2e-pg.integration`, `marketing-page` |
| Publish a text post to a Facebook Page | Approval required · **Off unless `MARKETING_PUBLISH_ENABLED=true`** · Not connected without Meta credentials | publish check → approval bound to the exact text and Page → `marketing.content.publish` consumes the approval with the execution claim → post → **read back by its id, with the text that was sent** → recorded as verified. An outcome that is not known leaves the item unconfirmed: it cannot be edited, a retry only looks for the post and sends nothing — the approval for it is bound to that attempt and can never send — and it is settled by the post being found or by a person (`marketing.publish.resolve`, Marketing page only; held to the attempt's words and Page, and written with its audit row or not at all). A post another item already holds is never recorded as this one's. Where publishing is off, chat says so and says how it is switched on. **Exercised against stand-ins only; no post has been made to a live Page** | approval, by exact text and Page | Marketing only | `marketing-publish-flow-p15`, `page-publisher-p15`, `marketing-e2e-pg.integration` |
| Publish to Instagram, LinkedIn, X or any other channel | Planned / not implemented | No publisher exists. Content for them can be planned; the screen says JARVIS cannot publish there and offers "I posted this myself" | — | — | `marketing-page` |
| Scheduled or automatic publishing | Planned / not implemented | Nothing runs on a calendar date | — | — | — |
| SEO audit of one page | Partially implemented · Not connected unless `BROWSER_ENABLED=true` | `marketing.seo.audit` → `PublicPageFetcher` (every hop judged, connection pinned, 2 MB, 15 s) → fixed rules over the page's own title, description, headings, canonical, images and links. **No keyword volume, ranking, traffic or backlink data — none is read and none is estimated** | None; 20 page reads per user per 10 minutes | GA, Marketing | `seo-audit-p15`, `page-fetcher-p15`, `marketing-e2e-pg.integration` |
| Competitor page snapshot, and what changed since the last read | Partially implemented · Not connected unless `BROWSER_ENABLED=true` | `marketing.competitor.analyze` → the same reader. One public page's own facts, compared with your page and with the previous saved reading. **Not their traffic, rankings, ads or spend** | None; metered as above | GA, Marketing | `seo-audit-p15`, `marketing-e2e-pg.integration` |
| Campaign performance report | Implemented; ad figures only with Meta credentials | `marketing.report.generate` → the `meta.*` read tools through `ToolExecutor` as a viewer, for the configured ad account → pure arithmetic in `packages/core`. A source that could not be read contributes no figure and is listed as unread | None — reads only | GA, Marketing | `marketing-report-p15`, `marketing-e2e-pg.integration` |
| Client report | Partially implemented | The same document under a client heading, downloaded as self-contained HTML or Markdown. **No PDF** (the PDF generator is still not registered) and **nothing sends it to anyone** | None | GA, Marketing | `marketing-report-p15`, `marketing-routes-p15`, `marketing-page` |
| Google Ads figures in a report | Planned / not implemented — blocked | A report records whether Google Ads *could* be read (from the granted scopes) and why not; it never reads it. Needs a Google Ads developer token and a Google connection whose **granted** scopes include Ads — ledger R-6 | — | — | `marketing-google-ads-source-p15` |
| Marketing recommendations | Implemented | `marketing.recommendations` → fixed rules over the calendar, the latest saved report and saved audits. Each lists its evidence and is marked not carried out. No model, and no "apply" | None — advice only | GA, Marketing | `marketing-recommendations-p15`, `marketing-page` |
| Marketing page | Implemented | `/marketing` → `/api/v1/marketing/*`, one tool per endpoint. Draws no control this deployment or this role cannot use | as the tools above | — | `marketing-page`, `marketing-api-client`, `marketing-routes-p15` |

---

## Google Workspace

Registered whenever a Google connection is *possible* (the Google OAuth client and `JARVIS_ENCRYPTION_KEY`), so an unconnected user is told to connect rather than being handed an agent with nothing to offer.

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| List unread Gmail, search Gmail, read a message or thread | Implemented | Workspace tools → `GoogleWorkspaceTaskService` → Google. Requires the Gmail scope specifically | None | GA, Google Ads | `google-workspace`, `google-workspace-parity` |
| Search Drive, list recent files, read file details | Implemented | as above, Drive scope | None | GA, Google Ads | `google-workspace` |
| List upcoming calendar events, read an event | Implemented | as above, Calendar scope | None | GA, Google Ads | `google-workspace` |
| Prepare a Gmail draft or draft update; request sending | Approval required | `google.plan.*` tools only **plan**: they create an approval row. After a person approves it, `GoogleWriteService.execute()` runs the write from the REST layer and reads it back | approval | GA, Google Ads | `google-write-approval`, `gmail-approval-execution`, `gmail-draft-verification` |
| Prepare a Drive folder, upload, move or rename | Approval required | as above | approval | GA, Google Ads | `google-write-approval`, `google-write-verification` |
| Prepare a calendar event, a change or a deletion | Approval required | as above | approval | GA, Google Ads | `google-write-approval` |

Ten write planners exist and no write executors: the tools handed to the model can only *plan*. Write scopes are added only through a separate, explicit upgrade (`google-oauth-scope-boundary`).

---

## Maps and location

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Search places, find places nearby, look up place details | Implemented | `maps.*` tools, registered unconditionally | None | GA, Location | `v3-maps-places-location`, `maps-tools` |
| Resolve an address to coordinates, and coordinates to an address | Implemented | as above | None | GA, Location | `v3-google-maps` |
| Compute a route, distance and travel time | Implemented | as above | None | GA, Location | `v3-google-maps` |
| Read your current location | Implemented | location is supplied by you; it is not inferred | None | GA, Location | `v3-maps-places-location` |
| Monthly usage guard | Implemented | a spend guard caps map usage per month | — | — | `v3-maps-usage-guard` |

---

## Browser and computer control

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Navigate, inspect, extract, screenshot | Not connected | `browser.*` read tools → `ToolExecutor` → `packages/browser`; mounts only when browsing is explicitly switched on and a Chrome is present. Where it may navigate is decided below the tool layer (domain allowlist, IP rules) | None | Browser | `sprint7-browser-tools`, `navigation-policy`, `ip-rules` |
| Click, type, select, submit, download, upload | Not connected, approval required | `browser.*` action tools, each through the approval gate | approval | Browser | `sprint7-browser-tools`, `sprint7-browser-wiring` |
| Understanding a screenshot | Planned / not implemented | A screenshot is stored and referenced by id; nothing interprets it | — | — | — |
| Desktop control, file operations, launching applications | Planned / not implemented | | — | — | — |

---

## Voice

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Speak to JARVIS (speech to text) | Implemented | `/api/v1/voice/transcribe`, mounted when voice is configured; it turns speech into text and runs no tool itself | — | — | `sprint8-voice-routes`, `voice` |
| JARVIS speaks back (text to speech) | Implemented | ElevenLabs when configured, otherwise the OpenAI voice | — | — | `elevenlabs-voice-provider`, `voice-provider` |
| Hands-free conversation mode | Implemented | Opt-in headphones button: the take ends when you stop talking and the microphone reopens after each spoken reply. Turns off on error, silence, a pending approval, Stop/Escape or a hidden tab. Same turn pipeline, so the voice approval rule is unchanged | never approves by voice | — | `end-of-speech`, `voice-conversation-mode` |
| Voice status report | Implemented | | — | — | `sprint8-voice-foundation` |
| Approving a write by voice | Planned / not implemented | Deliberate: a voice session cannot confirm a write | — | — | — |

---

## Memory and knowledge

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Long-term memory across conversations | Implemented | orchestrator recall before the agent runs (pgvector); needs an embedding provider, without which memory switches off rather than degrading silently | — | All, through the orchestrator | `orchestrator-memory-recall-s7`, `memory-vector-recall-s7-pg.integration`, `sprint-1.1d-memory-e2e` |
| Learning from conversation, with a learning gate | Implemented | after the reply, never blocking it: learning gate (L1–L1c) → provenance from the user's own message (L2) → validation (L3) → evidence and corroboration instead of duplicates (L4). See [MEMORY.md](./MEMORY.md) | — | All, through the orchestrator | `learning-candidate-s7`, `learning-provenance-l2`, `learning-validation-l3`, `learning-evidence-l4`, `memory-learning-gate-s7-pg.integration` |
| See, forget, correct, veto, pause and resume what JARVIS remembers | Implemented | chat memory commands (English and Hinglish), handled before any agent runs. Listing never goes through the model. Forgetting becomes a pending action, then `ToolExecutor` runs `memory.forget` / `memory.forget_all` and hard-deletes | forget: approval — typed "yes" or the button; forget-all needs the exact phrase; never by voice | `memory.list`: GA. The forgetting tools are on no allowlist: no agent can delete | `memory-command-detector-l5`, `chat-memory-l5`, `memory-tools-l5`, `memory-l5-pg.integration` |
| A memory screen and memory REST endpoints | Implemented (Phase 14) | `/memory` in the web app; `GET /api/v1/memories`, `/status`, `/:id`, `POST /learning/pause`, `/learning/resume`. Reading, searching, filtering by project, pausing. Content, confidence level, dates, project and a provenance summary — never the vector, metadata or a source id | forget and correct: pending action → user confirms → `ToolExecutor` | — | `memory-api-p14`, `memory-page`, `phase14-memory-e2e-pg.integration` |
| Memory scoped to a project | Implemented (Phase 14) | A memory is personal or belongs to one project of its owner. The project is the **conversation's**, fixed when it is created (`projectId` on the first chat request, one of the user's own). Recall, dedup and listing all stay in scope; the database refuses a memory in someone else's project. Project *state* ("the client prefers …") is still not learned — only the user's own durable statements | — | All, through the orchestrator | `memory-project-scope-p14-pg.integration`, `memory-quality-eval-p14-pg.integration`, `phase14-memory-e2e-pg.integration` |
| Correct a wrong memory with the right value | Implemented (Phase 14) | "that's wrong. I prefer light mode", "change 2 to …", or the memory screen. The target is an id, the value is the user's own words, and it must be learnable on its own (L1–L3). No model takes part | `memory.correct`: HIGH_IMPACT pending action → user confirms → `ToolExecutor` → `MemoryExtractionService.correct` | No agent | `memory-quality-eval-p14-pg.integration` (16 checks), `memory-tools-p14`, `memory-api-p14`, `phase14-memory-e2e-pg.integration` |
| Recall ranked by relevance, recency, confidence and importance | Implemented (Phase 14) | `0.70 × similarity + 0.10 × recency + 0.10 × confidence + 0.10 × importance`, after a similarity floor of 0.30. One formula for the vector path and the fallback | — | All, through the orchestrator | `memory-relevance-p14`, `memory-project-scope-p14-pg.integration`, the evaluation's weight comparison |
| Memory confidence levels | Implemented (Phase 14) | High / Medium / Low, from the evidence-derived confidence (never a number a model chose). Used in ranking; shown on the memory screen and in the API | — | — | `memory-relevance-p14`, `memory-page` |
| Memory retention and purge | Implemented (Phase 14) | A learned memory expires 90 days after the user last stated it and is hidden at once; a bounded sweep deletes it 30 days later. Memories with no expiry date are never purged | `memory.purge_expired` through `ToolExecutor`, run by the sweep; no approval — the policy is its authority | No agent | `memory-phase14-pg.integration`, `phase14-memory-e2e-pg.integration` |
| Memory quality evaluation | Implemented (Phase 14) | A version-controlled dataset through the production extraction service and the real repository; deterministic, in CI. `pnpm --filter @jarvis/memory eval`. A real-embedding evaluation exists and is opt-in | — | — | `memory-quality-eval-p14-pg.integration`, `memory-quality-eval-real-embeddings-p14` |
| Upload a document | Implemented | `/api/v1/knowledge`: PDF, DOCX, TXT and Markdown | — | — | `knowledge-api` |
| Document text extraction, chunking and embedding | Implemented | `packages/memory` | — | — | `document-chunking`, `document-embedding` |
| List, read and delete your documents | Implemented | `/api/v1/knowledge` | — | — | `knowledge-api`, `knowledge-panel` |
| Semantic search across your documents | Implemented | | — | — | `knowledge-retrieval` |
| Answers grounded in your documents (RAG) | Implemented | enabled only when an embedding provider exists; otherwise retrieval is off and JARVIS does not pretend to have read anything | — | Knowledge, through the orchestrator | `orchestrator-knowledge-rag` |
| Image understanding on upload | Implemented | an uploaded image is described by the vision model and stored as searchable text | — | — | no test found |

---

## Work tasks and scheduling

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Ask JARVIS to do a piece of work, and follow it | Implemented | `task.*` tools and `/api/v1/tasks`; the dashboard's JARVIS Work section. A different thing from your to-do list (`tasks.list`) | — | GA | `core-v1-task-lifecycle`, `task-conversation-v11` |
| Plan and run a task | Implemented | `TaskPlannerService` proposes one tool call from the registry, limited to the schedulable tools → `TaskExecutionService` → `ToolExecutor`, with the requesting user's role | an approval-gated tool is **not** run: the task fails with "needs your approval" | every agent's tools except MCP | `task-planner-v1`, `task-execution-v1`, `core-v1-task-executor-policy` |
| Schedule a task for one future time | Implemented | a time phrase in chat or `POST /api/v1/tasks/:id/schedule` → the scheduler loop claims the due task once (durable claim) → planned at run time → run as above | as above | as above | `scheduler-v1`, `schedule-endpoint-offset`, `schedule-phrase-timezone`, `task-engine-v21-durable-claim` |
| Recover a task interrupted by a restart | Implemented | an abandoned claim or run is recovered, or marked UNRESOLVED when it cannot be known whether it ran | — | — | `task-engine-v22-claim-recovery`, `task-engine-v23-running-recovery`, `task-engine-v23-unresolved-state` |
| Recurring schedules, cron, automatic retry | Planned / not implemented | Scheduling is one-time only; a failed task is final | — | — | — |
| Your own to-do list | Implemented | `tasks.list` | None | GA | `command-center-task-visibility` |

---

## Evaluation

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| What happened during a request — agent, skills, tools, how it ended | Implemented | `GET /api/v1/activity/trace/:traceId`, derived from the audit rows. An observer: it can run no tool | — | — | `execution-outcome-s5` |
| Rate an answer 👍 or 👎 | Implemented | `POST /api/v1/activity/trace/:traceId/feedback`. Recorded only; nothing reads it back into how JARVIS decides | — | — | `execution-outcome-s5` |
| What each objective of a request proves | Implemented | `GET /api/v1/activity/trace/:traceId/evaluation`, read-only; shown in the activity view | — | — | `objective-evaluation-service-s6`, `objective-evaluation-route-s6`, `objective-evaluation-panel` |

---

## MCP — reviewed external tool servers

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Date arithmetic and unit conversion through reviewed MCP servers | Not connected — off unless `JARVIS_MCP_ENABLED=true` | reviewed manifest (`MCP_MANIFEST`) → one connection per server → ToolRegistry as `mcp.<server>.<tool>` → the general assistant's grant, derived from the manifest → `ToolExecutor` → MCP runtime (`packages/mcp`) → stdio server | None — READ_ONLY; needs `read` and `execute`, so OWNER and ADMIN only | GA only; never in scheduled or background tasks | `mcp-pilot-e2e-s8`, `mcp-multi-server-s8`, `mcp-policy-s8`, `tool-budget-s8`, `pilot-s8` |
| Health of each server | Not connected (as above) | Integration Center Test Connection runs `verify()` on every server; the capability report shows a server whose last start or check failed as unavailable | — | — | `verify-s8`, `mcp-integration-s8`, `mcp-capability-presentation-s8` |

- **Two reviewed servers, four tools:** `dates` (`days_between`, `day_of_week`) and `units` (`convert_length`, `convert_temperature`). Each is pinned by fingerprint in the manifest.
- **No dynamic discovery.** A server's live listing never registers or describes anything. A listing that differs from the review fails that server closed.
- **Isolation.** Each server has its own connection, process, breaker and verification state. One server failing, drifting or being refused never touches another.
- **Budget.** The general assistant's native tools plus the most MCP tools allowed must stay within `MAX_TOOLS_PER_MODEL_REQUEST` (128); a census test holds it.
- **Not implemented:** write tools, remote transports, per-user servers or credentials, per-server capability labels, per-agent MCP grants. See [packages/mcp/README.md](../packages/mcp/README.md).

---

## Dashboard and Command Center

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Customisable widget grid | Implemented | drag, resize, hide and restore; the layout is saved | — | — | `dashboard`, `dashboard-optimizer` |
| Weather, markets, maps, this machine's telemetry, clocks, task list | Implemented | `/api/v1/dashboard` and the widget providers in the API | — | — | `v3-widgets`, `dashboard-api` |
| Approvals inbox | Implemented | `/approvals` page over `/api/v1/approvals` and `/api/v1/pending-actions` | it is the approval step | — | `approvals` |
| Undo of a layout change surviving a refresh | Planned / not implemented | layout history is in memory only | — | — | — |

---

## Integrations and self-knowledge

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| See what is connected; check status, run a health check, test a connection | Implemented | `integration.*` tools and the Integrations page reach the **same** `IntegrationCommandService`. Needs `JARVIS_ENCRYPTION_KEY` | None | every agent except Knowledge and Browser | `integration-command-parity`, `integration-control-center`, `integration-health` |
| Review granted permissions, read the integration audit trail | Implemented | as above | None | every agent except Knowledge and Browser | `integration-control-center` |
| Connect, configure, reconnect, enable or disable an account | Implemented | as above; writes only to JARVIS's own encrypted store | — | GA, Google Ads | `integration-write-security` |
| Disconnect an account | Approval required | as above | approval | GA, Google Ads | `integration-write-security` |
| An integration action that writes outside JARVIS | Implemented | `IntegrationCommandService` refuses it unless the integration is connected, then demands a confirmation and hands it to `ToolExecutor`. The confirmation is a PostgreSQL row since Phase 13, so it survives a restart and any API instance can honour it; with no store, or an unreachable one, the write is refused | confirmation — two minutes, single use, bound to the exact parameters; never by voice | through the integration tools and the Integrations page | `integration-write-security`, `confirmation-service`, `confirmation-durable-pg.integration`, `phase13-confirmation-pg.integration` |
| Report what JARVIS can currently do | Implemented | `capabilities.*` tools, answered from the live tool registry, not from a written list | None | All | `capability-discovery`, `capability-routing-e2e` |
| Report what JARVIS is — build, environment, model | Implemented | `self.describe`, derived from the running process | None | All | `sprint6-agent-wiring` |
| Mistake detection and self-diagnosis | Partially implemented | JARVIS classifies its own failures and says what failed | — | — | — |
| Self-repair | Planned / not implemented | | — | — | — |

---

## Automation and messaging

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Trigger an n8n workflow | Not connected, approval required | `n8n.trigger` → `ToolExecutor` → `packages/n8n`. Needs base URL, API key and callback secret. A workflow can do anything its author wired, so it is approval-gated | approval | Automation | `n8n-tools`, `n8n-integration` |
| Send a WhatsApp message | Not connected, approval required | `whatsapp.send` → `packages/whatsapp`. Needs the WhatsApp secrets; recipients must be authorised | approval | Communication | `whatsapp-tools`, `whatsapp-integration` |
| Daily Telegram briefing (calendar + unread mail, one allowed chat) | Not connected until switched on | Timer in the API → `GoogleWorkspaceTaskService` reads → `packages/telegram`. Needs `TELEGRAM_BRIEFING_ENABLED=true`, bot token, allowed chat id and a JARVIS user with Google connected. Read-only, send-only; no inbound (`docs/TELEGRAM.md`) | none (no model, no tool) | — | `telegram` (package), `telegram-briefing` |
| Building an n8n workflow from JARVIS | Planned / not implemented | JARVIS triggers pre-registered workflows only | — | — | — |

---

## Safety, permissions and auditability

| Capability | Status | Execution Path | Approval | Agent Scope | Tested |
|---|---|---|---|---|---|
| Human approval before anything outside JARVIS changes | Implemented | one execution authority, `ToolExecutor`; approvals are consumed atomically with the execution claim | — | All | `tool-approval`, `approval-flow-regression`, `phase103-approval-pg.integration` |
| Role-based permissions per agent and tool | Implemented | four roles; the executor checks the caller's role | — | All | `sprint6-security`, `sprint9-security` |
| Execution journal and idempotency | Implemented | a crash or timeout never reports success | — | All | `execution-journal`, `phase102-concurrency-pg.integration` |
| Audit trail | Implemented | every tool execution recorded | — | All | `sprint9-audit-redaction` |
| Secrets kept out of responses, logs and bundles | Implemented | including provider error text, which is replaced by fixed messages | — | All | `output-sanitizer`, `sprint9-audit-redaction` |
| Account identifiers masked in replies | Implemented | | — | All | `output-sanitizer` |
| Autonomous action without approval | Planned / not implemented | By design, and not a roadmap item | — | — | — |

---

## Present in the code, not reachable

Five tool classes are written and tested but never registered, so no agent can call them at runtime: CSV analysis, document analysis, PDF generation, web research, and a system echo used for diagnostics. CSV analysis is additionally *granted* to two agents by policy, so the grant currently points at something that is not registered. Wiring any of them in is a capability decision — see `CODEBASE_AUDIT.md`, D-6.

---

## Planned / not implemented

Listed because they are commonly assumed. None of these exist in this repository, and none is claimed anywhere in the product.

| Capability | Status |
|---|---|
| Sales CRM, lead pipelines, deal tracking | Planned / not implemented — JARVIS is not a sales CRM |
| Workspace or project-management integrations (task boards, sprints, tickets) | Planned / not implemented |
| Publishing to Instagram, LinkedIn, X or any channel other than a Facebook Page; scheduled or automatic publishing | Planned / not implemented — content planning, the calendar and approval-gated publishing to a Facebook Page arrived in Phase 15, see "Marketing workspace" above |
| Keyword research: search volume, rankings, keyword difficulty, backlinks, traffic | Planned / not implemented — no provider of that data is integrated. The Phase 15 SEO audit reads what a page says about itself |
| Competitor intelligence beyond one public page: their traffic, rankings, ads or spend | Planned / not implemented |
| Client reports as PDF, or delivered to a client | Planned / not implemented — reports download as HTML or Markdown; the PDF generator is not registered and nothing sends a report |
| Google Ads figures in marketing reports | Planned / not implemented — blocked on the Ads scope being granted and a developer token (ledger R-6) |
| Integrations beyond Meta, Google (Ads, Gmail, Drive, Calendar, Maps), WhatsApp, n8n, the Telegram daily briefing (send-only) and the two reviewed MCP servers | Planned / not implemented |
| Real-time multi-user collaboration | Planned / not implemented — roles exist, shared live editing does not |
| Self-improving or self-modifying prompts | Planned / not implemented — prompts are static and auditable |
| Learning from its own trading runs | Advice only — `trading.analyze` action `learning_review` reads the caller's own audit rows (analysis name, success or failure, time; never a pasted value) and proposes where a person should look (`packages/core/src/trading-learning.ts`). Each proposal carries `executed: false`; nothing edits a skill or prompt and nothing writes a memory |

---

*Document version: 4.0 — regenerated in the Phase 12 documentation reconciliation (backlog A-7, ledger R-2): added work tasks and scheduling, memory learning and management (S7.2), evaluation (S5, S6), the write-intent gate and MCP (S8), and the Execution Path, Approval, Agent Scope and Tested columns.*
*Verified against the repository on 2026-10-05, commit `68628c0`. Phase 13 (2026-10-06) changed one row: an integration action's confirmation is now durable. Phase 14 (2026-10-08) changed the two "Planned / not implemented" memory rows to Implemented and added five memory rows after them. Phase 15 (2026-10-12) added the "Marketing workspace" section, the marketing specialist and the role check before a pending action; narrowed four "Planned / not implemented" rows to what is still missing; and corrected the on-demand analysis row, whose tool had not been reaching chat.*
*Previous versions: 3.1 (2026-09-17, ledger P0-3 and R-33); 2.0 (2026-09-02), which described the Meta-era pipeline only.*
