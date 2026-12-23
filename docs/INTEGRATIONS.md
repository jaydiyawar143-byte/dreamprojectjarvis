# Integrations

How JARVIS connects to external providers, how you operate those connections
(by clicking or by speaking), and what the system guarantees about both.

---

## The rule

> **Every integration must support both JARVIS command control and manual
> frontend control through the same backend integration service.**

```
  Frontend button ──┐
                    ├──► IntegrationCommandService ──► permission / rate limit
  JARVIS command  ──┘              │                   / validation / audit
                                   ▼
                            IntegrationGateway
                                   ▼
                          External provider API
                                   ▼
                    Result + audit event + health update
```

There is one implementation of every integration operation, in
`apps/api/src/services/integrations/command-service.ts`. The REST router and the
JARVIS tools are both thin translators onto it. Neither can perform a check the
other skips, because the checks are not in either of them.

`apps/api/test/integration-command-parity.test.ts` proves it by instrumenting a
single service instance and asserting both arms arrive there.

---

## Supported integrations

| ID | Name | Configured by | Connection test |
|---|---|---|---|
| `google` | Google (Ads, Gmail, Drive, Calendar, Analytics, YouTube, Sheets, Docs) | OAuth consent (stored Ads fields are reference only — see below) | Reads the stored connection and its expiry |
| `google-maps` | Google Maps Platform | Server environment | Real geocode through the usage guard |
| `meta` | Meta Ads | The server's environment. Credentials saved through the form are stored and testable, but **not used by the tools** | `GET /me/adaccounts` via Graph API |
| `whatsapp` | WhatsApp Business Cloud API | Server environment | Reads the phone number's own metadata |
| `n8n` | n8n Automations | Server environment | `GET /api/v1/workflows?limit=1` |
| `omniroute` | OmniRoute AI gateway | Server environment | `GET /v1/models` with the key, then once without it |
| `openai` | OpenAI (chat, embeddings, speech-to-text) | Server environment (`OPENAI_API_KEY`) | `GET /v1/models` |
| `elevenlabs` | ElevenLabs voice | Server environment (`ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`) | `GET /v1/voices/{voiceId}` — a key that may not read voices answers 401 `missing_permissions`, which counts as accepted, with the voice unconfirmed |
| `telegram` | Telegram briefing bot | Server environment (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_ID`) | Bot API `getMe` — sends nothing |
| `upstox` | Upstox IPO calendar | Server environment (`UPSTOX_ANALYTICS_TOKEN`) | `GET /v2/ipos?status=open&records=1` |

Every connection test is a **read**. Testing a connection never sends a message,
triggers a workflow or changes a campaign.

---

## The operations

Each is available as a button, as a JARVIS command, and as an HTTP endpoint.

| Operation | JARVIS tool | HTTP | UI control |
|---|---|---|---|
| List everything | `integration.list` | `GET /api/v1/integrations` | Integrations page |
| Status | `integration.status` | `GET /api/v1/integrations/:id` | Card + drawer |
| Health | `integration.health` | `GET /api/v1/integrations/:id/health` | Card status dot |
| Connect | `integration.connect` | `POST /api/v1/integrations/:id/connect` | **Connect** |
| Configure | `integration.configure` | `PUT /api/v1/integrations/:id/config` | **Save configuration** |
| Validate config | `integration.validate` | `POST /api/v1/integrations/:id/validate` | **Validate** |
| Test connection | `integration.test` | `POST /api/v1/integrations/:id/test` | **Test Connection** |
| Permissions | `integration.permissions` | `GET /api/v1/integrations/:id/permissions` | Drawer → Active permissions |
| Reconnect | `integration.reconnect` | `POST /api/v1/integrations/:id/reconnect` | **Reauthorize** / **Reconnect** |
| Enable | `integration.enable` | `POST /api/v1/integrations/:id/enable` | **Enable** |
| Disable | `integration.disable` | `POST /api/v1/integrations/:id/disable` | **Disable** |
| Disconnect | `integration.disconnect` | `DELETE /api/v1/integrations/:id` | **Disconnect** (confirms first) |
| Activity | `integration.audit` | `GET /api/v1/integrations/:id/audit` | Drawer → Recent activity |
| Run an action | — (domain tools) | `POST /api/v1/integrations/:id/actions/:action` | — |
| Catalogue | — | `GET /api/v1/integrations/catalog` | Form rendering |

### Example commands

JARVIS accepts English, Hindi and the Hinglish mixture people actually type:

```
JARVIS, Google account connect karo.
JARVIS, Gmail connection test karo.
JARVIS, Drive ka status batao.
JARVIS, Google Ads accounts list karo.
JARVIS, YouTube integration reconnect karo.
JARVIS, Google Maps API configuration validate karo.
JARVIS, is integration ko disconnect karo.
JARVIS, active permissions dikhao.
```

Names are resolved by `resolveIntegrationAlias()`: "gmail", "drive", "calendar",
"youtube", "sheets", "docs" and "adwords" all resolve to `google`; "maps" and
"naksha" resolve to `google-maps` (checked **before** the bare "google" match,
so a Maps request never becomes an Ads one).

**If the request is ambiguous, JARVIS asks.** "Disconnect karo" with no subject
produces a question, not a guess — and the service is never called while the
question is outstanding.

---

## Status model

Two axes, deliberately never collapsed into one:

**`connection` — is it set up?** A fact about stored configuration, knowable
without touching the network.

`CONNECTED` · `NOT_CONNECTED` · `PARTIAL` · `NEEDS_REAUTH` · `DISABLED`

**`health` — does it work?** Knowable only after a real provider call.

| Health | Meaning | UI label |
|---|---|---|
| `CONNECTED` | A real call succeeded | Connected |
| `DEGRADED` | Reachable but not fully working | Degraded |
| `UNVERIFIED` | Configured, nothing verified yet | **Not checked** |
| `ERROR` | The last verification failed | Error |
| `NEEDS_REAUTH` | The provider rejected the grant | Reauthorization needed |
| `CONFIG_REQUIRED` | Partially configured | Configuration required |
| `NOT_CONNECTED` | Nothing configured | Not connected |
| `DISABLED` | Switched off | Disabled |

**Credentials existing is not a connection.** A saved token reports `UNVERIFIED`
until a test actually succeeds. The list endpoint does not call five external
APIs on page load; it reports configuration plus the last verified result.

**Auto-verify (Integration Control Center).** When the page opens, it runs the
connection test itself — one at a time, through the same `POST
/integrations/:id/test` as the Test button — for every integration that is
`UNVERIFIED` and offers `testConnection` to the caller. A verdict lasts ten
minutes on the server, so while the page is visible it re-reads the list every
ten minutes and tests again whatever fell back to `UNVERIFIED`. It never tests
something that is not configured, and it stops at the first `RATE_LIMITED`.

---

## The Enabled / Disabled switch (Integration Reliability, Stage 2)

A user can switch an integration off (`integration.disable`, the **Disable**
button) without discarding its credentials. The switch is stored per user and
per integration (`UserSetting`, key `integration_state:<id>`). **It is enforced
where tools run, not only on the settings page.**

### What reads it

| Where | How |
|---|---|
| Every tool, in chat, voice, tasks, the dashboard and background work | The composed `ToolAccessGate`, asked by `ToolExecutor` and by the orchestrator before any approval exists. Shared-connection ownership and role are asked **first**; the switch second. |
| The Meta Ads and Google Ads agents' account preload | They look a few tools up directly, past the executor. The orchestrator withholds a switched-off integration's tools from the agent's view for that turn, and the agent says the integration is switched off. Re-read every turn. |
| Google Workspace reads, Google write planning and **Google write execution** | The services read the switch themselves, strictly. A write approved while Google was on is refused if Google is off when it runs, and its approval is left unspent. |
| The n8n library sync (button and tool) | Asked before a sync or chain starts, before every run of a chain, and before every page. A request already sent to n8n cannot be recalled. |

### How a stored value is read

| Stored value | Meaning |
|---|---|
| no row, or empty | **enabled** — an integration is on until switched off |
| `{"enabled": true, …}` | enabled |
| `{"enabled": false, …}` | disabled |
| malformed JSON, an array, a primitive, no `enabled`, a non-boolean `enabled` | **corrupt — refused, never treated as enabled** |
| the database cannot be read | **refused** |

Corrupt and unreadable are both answered with "…status could not be verified,
so nothing was done" and never say why. Nothing is cached: switching an
integration on or off takes effect on the next call. The Integration Center
shows a corrupt switch as **Status unavailable** with a **Repair** button
(`enable`, which rewrites the stored switch as valid and on). `disable` also
rewrites it.

### Which tools

The authoritative table is `packages/core/src/tool-integration-state.ts`. Every
tool is in exactly one of three categories, and
`apps/api/test/integration-state-coverage-s2.test.ts` fails the build for a tool
in none.

- **Gated** — refused while the integration is off: the `meta.*` tools and the
  marketing publish tools (Meta); `google.*`, `gmail.*`, `drive.*`,
  `calendar.*` and `google.plan.*` (Google — Ads reads share its switch);
  `maps.*` (Google Maps); `whatsapp.send`; `mcp.<server>.<tool>` (MCP);
  and, for n8n, **only the tools that contact n8n**:
  `n8n.trigger`, `automation.library.sync` and `automation.library.allowlist.add`.
- **Management-exempt** — never gated, so a switched-off integration can be
  switched back on: every `integration.*` tool, the `capabilities.*` tools and
  `self.describe`.
- **Not integration-backed** — no switchable integration: memory, tasks,
  knowledge, ambient tools, the browser, the desktop, the other marketing
  tools, and the n8n tools that stay inside JARVIS — `automation.library.search`,
  `.status`, `.inspect`, `.allowlist.propose`, `automation.workflow.match` and
  `automation.draft.create/revise/get/list`. They keep working while n8n is off.

OmniRoute has no tool (it is the model gateway), so a per-user switch for it is
not enforceable at the tool boundary.

### Known gaps

- A request already on the wire to n8n or Google when the switch is flipped can
  still complete. Nothing already sent is cancelled.
- A new integration-backed tool must be added to the table; the coverage test
  makes forgetting it a failing build, not a silent hole.

---

## Google

### Progressive permissions

Scopes are requested in stages. `scopesForConnect()` **cannot** produce a write
scope — there is no argument to it that could.

1. **Initial connection** — identity (`openid`, `email`, `profile`) plus
   read-only scopes for the services the user selected. Defaults to Ads alone.
2. **Additional services** — requested only when the user asks for them.
3. **Write scopes** — only through `scopesForWriteUpgrade()`, an explicit,
   separate decision.
4. **Destructive actions** — confirmed every time, at execution.

Authorization decisions read **granted** scopes, never requested ones: Google
may grant fewer than were asked for.

| Service | Read scope | Write scope (separate grant) | Tools exist? |
|---|---|---|---|
| Ads | `auth/adwords` | — (Google publishes one scope; read-only enforced on our side) | **Yes** |
| Gmail | `auth/gmail.readonly` | `auth/gmail.send` | Not yet |
| Analytics | `auth/analytics.readonly` (needs the Analytics Admin and Data APIs enabled) | none | GA4 property list and reports |
| Drive | `auth/drive.readonly` | `auth/drive.file` | Not yet |
| Calendar | `auth/calendar.readonly` | `auth/calendar.events` | Not yet |
| YouTube | `auth/youtube.readonly`, `auth/yt-analytics.readonly` | `auth/youtube.upload` | Not yet |
| Sheets | `auth/spreadsheets.readonly` | `auth/spreadsheets` | Not yet |
| Docs | `auth/documents.readonly` | `auth/documents` | Not yet |

Drive uses `drive.readonly`, not `drive` — the narrow scope still lists and
reads; the broad one additionally permits deletion.

Services marked "Not yet" can be connected, but this repository has no tools
that use them. The UI says so rather than implying JARVIS can already read your
mail.

### Google Ads needs more than OAuth

**Gmail OAuth alone is not sufficient for Google Ads.** The Ads tools run only
when the **server** has the Ads developer token (`GOOGLE_ADS_DEVELOPER_TOKEN`).

The drawer also offers three fields. They are **stored for reference only and
no code reads them** — saving one changes nothing about how Google Ads runs, and
the view marks each as "not applied" (`notApplied`):

| Field | What actually happens |
|---|---|
| `adsDeveloperToken` | Not used. The server's `GOOGLE_ADS_DEVELOPER_TOKEN` is |
| `adsCustomerId` | Not used. The Ads tools take the customer ID on each call |
| `adsLoginCustomerId` | Not used. The server's `GOOGLE_ADS_LOGIN_CUSTOMER_ID` is |

### Google Maps

Two keys with genuinely different jobs, reported independently:

| Key | Used by | Restriction | Consequence if missing |
|---|---|---|---|
| `GOOGLE_MAPS_BROWSER_KEY` | The browser, to render the map | **HTTP referrer** | The interactive map cannot render |
| `GOOGLE_MAPS_SERVER_KEY` | The server: Places, Routes, Geocoding | **IP address** | Those fall back to OpenStreetMap |

The browser key is **public by design** — anyone can read it from the page
source. Restricting it by referrer is what makes that acceptable. The server key
is never sent to the browser.

A browser-key-only deployment is reported as `PARTIAL`, not "configured" —
otherwise the page would hide that every distance on screen came from
OpenStreetMap.

`GOOGLE_MAPS_MONTHLY_LIMIT` caps requests so a loop cannot run up a bill. The
connection test goes through that same guard, so testing cannot bypass the
ceiling.

---

## Environment variables

Document the names; never the values.

### Required for integration management at all

| Variable | Purpose |
|---|---|
| `JARVIS_ENCRYPTION_KEY` | AES-256-GCM key for credentials at rest. **Without it the integration command service is `null`** and the API says so rather than storing secrets in plaintext. |

### Google OAuth

| Variable | Purpose |
|---|---|
| `GOOGLE_CLIENT_ID` | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REDIRECT_URI` | Absolute callback URL; read from server config, never from a request |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Ads developer token. Server-side only: a per-user value saved in the drawer is not read |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Optional manager account, ten digits |

### Google Maps

| Variable | Purpose |
|---|---|
| `GOOGLE_MAPS_BROWSER_KEY` | Referrer-restricted key for map rendering |
| `GOOGLE_MAPS_SERVER_KEY` | IP-restricted key for Places / Routes / Geocoding |
| `GOOGLE_MAPS_MONTHLY_LIMIT` | Monthly request ceiling (default 70000) |

> These are the repository's existing names. The product spec referred to
> `GOOGLE_MAPS_BROWSER_API_KEY` / `GOOGLE_MAPS_SERVER_API_KEY`; the shorter
> existing names were kept so no deployment breaks.

### Meta, WhatsApp, n8n

| Variable | Purpose |
|---|---|
| `META_ACCESS_TOKEN`, `META_AD_ACCOUNT_ID`, `META_GRAPH_API_VERSION` | Meta Ads fallback credentials |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | WhatsApp Cloud API |
| `N8N_BASE_URL`, `N8N_API_KEY`, `N8N_CALLBACK_SECRET`, `N8N_TIMEOUT_MS` | n8n REST — list workflows, read executions, trigger |

**The workflow library (Phase 18, Stage 18.1)** uses the same variables. It
keeps a catalog of the instance's workflows in PostgreSQL, built by bounded,
resumable runs of n8n's cursor listing (at most 20 pages per run; each run
continues from the stored checkpoint). It is the owning Organization's: its
owners and admins start a run (`POST /api/v1/n8n/library/sync`), and every
member reads the catalog and its status (`GET /api/v1/n8n/library/workflows`,
`/status`). Only listing metadata is stored — name, active state, n8n's
timestamps and version id, tag names, node types — never a node's parameters
or credentials. A catalog entry is not a permission to trigger anything. The
data model, lifecycle and recovery rules are in `docs/phases/phase-18.md`.

**Since Stage 18.2 the library has both arms of the integration rule.** The
Automations page and the JARVIS tools reach the one `AutomationLibraryService`
instance:
- `automation.library.search` and `automation.library.status`, both
  `READ_ONLY`;
- `automation.library.sync`, `LOW_IMPACT`, on the automation agent only.

Both arms use core's request rules, so a sentence and a button get the same
answer and the same refusal.

**Continue until complete.** An owner or admin may ask for it
(`POST /sync { continueUntilComplete: true, idempotencyKey? }`). It chains
bounded runs of one scan until the scan completes:
- the requester's role and the connection's owner are re-checked before
  every run;
- the Organization's budget is reserved for every run;
- it is capped at 25 runs, 500 pages and 30 minutes;
- one chain runs per catalog — a repeated request gets the running chain and
  spends nothing.

**Voice.** A spoken chat turn cannot start or continue a sync: the executor
refuses it (`VOICE_NOT_ALLOWED`) before the tool runs.

**Inspection and allow-list proposals (Stage 18.3B).** Both arms again reach
the one service:

| Surface | Page | JARVIS |
|---|---|---|
| Inspect one entry: trigger kind, node types, integration categories, version, staleness | `GET /workflows/:entryId/inspection` | `automation.library.inspect`, `READ_ONLY` |
| Propose it for the requester's trigger allow-list | `POST /workflows/:entryId/allowlist-proposals` | `automation.library.allowlist.propose`, `LOW_IMPACT` |
| Add an approved proposal | `POST /workflows/:entryId/allowlist-proposals/:approvalId/apply` | none: page only, never by voice |

- **What is shown.** The inspection is built from the stored catalog row, and
  n8n is not contacted. Input names are never available.
- **Who may propose.** Owners and admins of the Organization that owns
  `n8n/rest`.
- **Who approves.** Another owner or admin approves the proposal on the
  Approvals page. The requester then adds it, which consumes the approval
  with the Organization's scope.
- **The one read of n8n.** Adding is the only step that reads n8n:
  `GET /api/v1/workflows/{id}`. The n8n client reduces the response to the
  version and the enabled webhook node's validated path, method and auth
  mode before anything else sees it. Nothing of it is returned, logged or
  audited. The path is stored in the per-account allow-list (`N8nWorkflow`),
  where `n8n.trigger` reads it.
- **What adding does not do.** It activates, edits, runs and publishes
  nothing. Each trigger still needs its own approval.

The fields, checks and audit events are in `docs/phases/phase-18.md`,
Stage 18.3B.

**Workflow matching and drafts (Stage 18.4).** Again both arms reach one
service:

| Surface | Page (`/api/v1/n8n/planning`) | JARVIS |
|---|---|---|
| Compare a request with the library: reuse, customize, no match, or not enough to judge — with each candidate's reasons and gaps | `POST /match` | `automation.workflow.match`, `READ_ONLY` |
| Save a draft — a new workflow, or a customization bound to a library entry and its version | `POST /drafts` | `automation.draft.create`, `LOW_IMPACT` |
| Save a new version of a draft | `POST /drafts/:id/versions` | `automation.draft.revise`, `LOW_IMPACT` |
| Read drafts and their versions | `GET /drafts`, `GET /drafts/:id` | `automation.draft.get`, `.list`, `READ_ONLY` |

- **Matching.** It reads the stored catalog only. It cannot see how a
  workflow's nodes are configured, so a match is a lead to inspect.
- **Who.** Members match and read; owners and admins draft.
- **What a draft is.** A plan kept in JARVIS: never sent to n8n, never an
  approval, never on the trigger allow-list.
- **What it holds.** Nodes from a reviewed list of n8n base-package types,
  their connections, and settings written as questions. Credentials and URLs
  are left to configure in n8n.
- **What it never holds.** n8n's parameter values as structured data,
  credentials, expressions, URLs or secrets.
- **How far it is checked.** JARVIS carries a pinned, reviewed copy of n8n's
  own node parameter schemas for every node type a draft may hold
  (`packages/n8n/src/node-schema.ts`). A setting that names a parameter is
  checked against it — its shape, its allowed values, its bounds — and a
  check that could not run completely is said, never passed. The page shows
  the result, and a draft is "validated" only when every check ran and
  passed.
- **Versions.** Immutable: a change is a new version.
- **What it never does.** Nothing here deploys, activates, runs or publishes
  a workflow.

The matching criteria, draft representation, checks and limits are in
`docs/phases/phase-18.md`, Stage 18.4.

### How an n8n run is confirmed

**The Confirm button on its approval card is the only thing that can start a workflow.** An approved approval is not enough, and neither is any typed or spoken word. The `n8n.trigger` tool itself requires the card's confirmation (`packages/tools/src/n8n-card-confirmation.ts`), which only the card's route opens, for one send.

**The card.**

- It shows the server's record: workflow name, id, version, connection and payload field names.
- Confirm sends the approval id the server issued, and the run starts in that request. A missing, stale, replayed, expired or mismatched id is refused, as is another account's or another conversation's.
- A waiting run cannot be changed. Cancel it and ask again.
- **It is the only thing waiting** in its conversation. Nothing else is set up beside it, and it is not set up beside anything.
- While it waits, the assistant's own words are not shown. If what is waiting cannot be read, that is said.
- "yes", "ok", "done", "confirm" and the like show the card again and change nothing.
- An answer that never arrives is shown as unknown, never as failed, and is not offered again.

**Every other route is refused.**

| Route | What happens |
|---|---|
| Approvals page | Approve is refused (`APPROVAL_CARD_ONLY`); Reject still works |
| Tasks page run, chat work requests, scheduled tasks | `n8n.trigger` is not a task tool |
| Integration action | Refused before the executor |
| A direct executor or tool call | The tool refuses and leaves the approval unspent |
| MCP | No MCP tool reaches a workflow |

The executor can still record an approval for such a request before the tool refuses; it can never run anything.

### n8n MCP (optional — the second n8n surface)

| Variable | Purpose |
|---|---|
| `N8N_MCP_ENABLED` | Off unless exactly `true`. Off means no connection is built and no tool is discovered. |
| `N8N_MCP_TOKEN` | **A bearer token, not `N8N_API_KEY`.** n8n's MCP server accepts an OAuth 2.1 grant (recommended) or a personal access token sent as `Authorization: Bearer` (n8n ≥ 2.33). JARVIS implements the bearer path; a REST API key is never accepted. |
| `N8N_MCP_ENDPOINT` | Override for the derived default. Not normally set — see below. |
| `N8N_MCP_ALLOWED_ORIGINS` | Comma-separated extra origins, for a deployment serving MCP from another host. |
| `N8N_MCP_TIMEOUT_MS` | Ceiling for one discovery or one invocation (default 15000). |

**Two surfaces, one instance.** The REST API answers *which workflows exist and
how did they run*; MCP answers *which automation tools may be discovered and
invoked*. Neither can do the other's job: the REST client cannot invoke a
discovered tool, and the MCP connector cannot list an inactive workflow's
metadata or read an execution.

**The endpoint is derived, not hard-coded.** It is `N8N_BASE_URL` + the n8n
standard mount `/mcp-server/http`. `N8N_MCP_ENDPOINT` exists only for a
self-hosted instance that mounts it elsewhere; business logic never names a
host. It must be HTTPS, carry no embedded credentials, and belong to an allowed
origin — the base origin always is.

**MCP is off unless an operator switches it on**, matching `BROWSER_ENABLED` and
`JARVIS_MCP_ENABLED`. Where it is off there is no MCP tool for a sentence to
name and no route to reach one, so no approval for an MCP action can exist.

**Discovery is the gate for invocation.** A tool can only be invoked if the most
recent discovery returned its name. A failed discovery closes that gate, so a
later call cannot ride on a stale listing.

**These variables are deliberately not in the n8n descriptor's `envVars`.** That
list is all-must-be-present and drives the "missing server configuration"
report, so including an optional surface would call a working REST-only
deployment broken.

### OmniRoute

| Variable | Purpose |
|---|---|
| `OMNIROUTE_BASE_URL` | The gateway's OpenAI-compatible base, e.g. `http://localhost:20128/v1`. A bare origin is completed with `/v1`. Must not embed a username or password, a query or a fragment — the card displays it. |
| `OMNIROUTE_API_KEY` | An endpoint key from OmniRoute's Endpoints page, sent as a Bearer token. Never a provider key. |

**What it is for, today.** A verified connection to the gateway: reachable,
OpenAI-compatible, and its key actually checked. The descriptor lists **no
actions** — the chat adapter still talks to OpenAI directly, and the catalogue
does not claim what the build cannot do.

**The test reads the model list twice.** Once with the key, once without.
OmniRoute ships with `REQUIRE_API_KEY` off, and such a gateway answers anyone;
a test that only sent the key would report "key accepted" about a key nothing
looked at. So:

| Keyed request | Keyless request | Health |
|---|---|---|
| model list | 401 / 403 | `CONNECTED` — the key was checked |
| model list | model list | `DEGRADED` — the gateway is open; set `REQUIRE_API_KEY=true` |
| model list | anything else | `CONNECTED`, saying the key requirement could not be confirmed |
| empty model list | 401 / 403 | `DEGRADED` — connect a provider in the OmniRoute dashboard |
| 401 / 403 | — | `ERROR` — the key was rejected |
| 404 | — | `ERROR` — the base URL is not the gateway's `/v1` base |
| 3xx | — | `ERROR` — redirects are never followed with the key |

**From inside Docker,** `localhost` is the API container. A gateway running on
the host is `http://host.docker.internal:20128/v1`.

---

## Security

### Secrets

- Encrypted at rest with AES-256-GCM envelopes.
- **Never returned to a client** — not even to the operator who typed them. A
  stored secret comes back as `hasValue: true` plus a fixed mask, never a
  prefix. There is no "reveal" endpoint.
- The UI posts the mask back for an untouched field, which the server reads as
  "unchanged" rather than overwriting a working token with dots.
- Never logged, never placed in an audit row, never echoed in an error message.
- The encryption key lives only in
  `apps/api/src/services/integrations/build.ts`. The command service receives a
  `CredentialPort` of plain objects and has no key at all.

### OAuth

- PKCE (S256) on every flow, even though this is a confidential client.
- Single-use `state` bound to the initiating user, consumed atomically — a
  replayed code finds no row.
- The redirect URI comes from server configuration, never from the request.
- Consent expires after 10 minutes.

### Rate limits

Counted per user in an audit-backed window, so limits hold across processes.

| Verb | Limit |
|---|---|
| `testConnection` | 20 / min |
| `connect`, `reconnect` | 10 / min |
| `configure` | 30 / min |
| `executeAction` | 30 / min |

Plain status reads are **not** limited — they cost nothing external, and
throttling them would break the dashboard without protecting anything.

**Connection-test budgets (Phase 17).** Beside the per-verb limit, a test
takes a slot in two windows before anything is called: the caller's own — 30
tests in 10 minutes (raised from 10 so auto-verify fits eleven integrations
with room for manual tests) — and, for a shared connection, its Organization's — 30
tests of that integration an hour, counted across every account. Both are
rows in the audit table, so they hold across processes; if they cannot be
checked, the test is refused.

### External writes

```
Plan → Explain → Confirm → Execute → Audit → Verify → Report
```

- A write action returns **428 Precondition Required** with a plain-English
  summary naming the specific target, plus a confirmation token.
- The token is bound to `(user, integration, action, SHA-256 of params)`. A
  confirmation for "pause campaign A" **cannot** be replayed to pause campaign
  B. It is single-use and expires in two minutes.
- Parameter key order does not affect the hash, so a confirmation issued to the
  UI validates for the agent and vice versa.
- The confirmation is a row in PostgreSQL (`Confirmation`, Phase 13), so it
  survives a restart and any API instance can honour one another issued. The
  row holds a SHA-256 of the token and the hash of the parameters — never the
  token, a parameter or the summary. Spending it is one conditional `UPDATE`,
  so a double-submitted confirmation runs the write once.
- If the confirmation store is not wired or cannot be reached, the write is
  refused: **405** when there is no store, **500** when it did not answer.
  Nothing is confirmed from process memory instead.
- **A voice session cannot confirm a write at all.** No token is even issued —
  speech is a fine way to ask for a write and not a fine way to authorize one.
  Since Phase 18.3A this is enforced by the server.
  - **The mark.** The chat route marks a spoken turn (`inputMode`) from the
    client's word or from the server's own recent transcript.
  - **Integration tools** pass it to this service as `voice`. A spoken
    `disconnect` is now refused here too, before anything is revoked or
    removed, alongside `executeAction`.
  - **Further refusals.** The chat route refuses a spoken "yes", the
    confirmation endpoint refuses a confirmation that says it was spoken, and
    `ToolExecutor` never spends an approval for a spoken turn.
  - **Google writes.** `executeApprovedGoogleWrite` hands the Google write
    service the caller's real `voice`; until 18.3A it always said `false`.

  See `docs/phases/phase-18.md`, Stage 18.3A.
- Execution then goes through `ToolExecutor`: permission check, approval gate,
  execution journal, audit. The command service *gates*; it never executes.

### Audit

Every command is recorded — **reads and writes, successes and failures**,
including refusals and throttled attempts. Rows carry the integration, the
outcome and the **source** (`frontend` / `jarvis` / `system`), so a voice action
is distinguishable from a click. They never carry a credential.

### Tenant isolation

`req.auth.userId` is the only user id that reaches the service. No route accepts
one as a parameter, and no tool takes one, so a user cannot name, enumerate or
act on anybody else's connections.

### Shared connections (Phase 17)

The connections configured for the whole deployment — Meta Ads, n8n, WhatsApp,
Google Maps, MCP Servers and OmniRoute — belong to one Organization, recorded
by the operator command (`docs/DEPLOYMENT.md`, "Organizations"). The command
service, the Meta tools and the Meta pages read that owner and the caller's
membership on every request; no request field, and no account-wide role,
selects either.

| Caller | Sees | May test | May change Meta Ads |
|---|---|---|---|
| owner or admin of the owning Organization | everything, as before | yes | yes — approved by **another** owner or admin |
| member or viewer of it | whether it is set up and whether it works; no ids, errors, quota or Test | no | no |
| anyone else | "Not available to your account" — the same whether it is configured or not; Meta Ads as if the deployment had none | no | no |

A refused test or change reaches no provider, starts no server and spends no
quota. A lookup that fails refuses (`AUTHORIZATION_UNAVAILABLE`, 503). The
rules are in `AGENTS.md`, "Shared connections".

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Integration management is unavailable" (503) | `JARVIS_ENCRYPTION_KEY` not set | Set it and restart |
| Card stuck on "Not checked" | Nobody has run a test | Click **Test Connection**, or say "test karo" |
| `NEEDS_REAUTH` | Provider refused the refresh — grant revoked or expired | **Reauthorize** (the card offers only this; a Test would fail again) |
| Google Ads 401 with valid OAuth | The server has no `GOOGLE_ADS_DEVELOPER_TOKEN`, or the customer ID was not named in the request | Set the variable and restart (the drawer's Ads fields are not read); name the customer ID in the request |
| Distances look wrong / attributed to OpenStreetMap | `GOOGLE_MAPS_SERVER_KEY` not set | Set it, or accept the OSM fallback |
| Map does not render but routing works | `GOOGLE_MAPS_BROWSER_KEY` not set | Set it |
| Maps requests blocked | Monthly ceiling reached | Raise `GOOGLE_MAPS_MONTHLY_LIMIT` or wait for the reset |
| "Unknown configuration field" | Typo'd field name | An ignored key would be a silent no-op, so it is rejected instead |
| Saving blanked a secret | Should not happen — the mask sentinel prevents it | Re-enter the secret; report it |
| 429 | Rate limit | Wait; the window is one minute |
| 428 on an action | Confirmation required | Confirm the summary and retry with the token |
| "X is not available to your account." | The connection is not assigned to an Organization, or you are not a member of the one it is assigned to | The operator assigns it, or adds you (`docs/DEPLOYMENT.md`, "Organizations") |
| "Only an owner or admin of your organization can test the X connection." | Your membership role is member or viewer | Ask an owner or admin |
| A Meta change "needs approval from another owner or admin of your organization" | Changes through the shared Meta connection are approved by someone other than the person who asked | Another owner or admin approves it on their Approvals page; then confirm it in the conversation |
| 503 `AUTHORIZATION_UNAVAILABLE` | The Organization records could not be read | Check PostgreSQL; nothing ran |

### Disconnect vs Disable

- **Disable** switches the integration off and **keeps the credentials**.
  Re-enabling needs no second consent round trip. This is what most people mean
  by "turn it off". Since Stage 2 it stops the integration's tools everywhere,
  not only on the settings page (see "The Enabled / Disabled switch").
- **Disconnect** removes the credentials and revokes the token at the provider.
  It is irreversible from JARVIS — reconnecting requires granting consent again.
  Both the UI and the JARVIS tool confirm before doing it.

Disconnect revokes at the provider first (best effort), then locally. Local
revocation happens **even if the provider is unreachable**: a network blip must
not leave a user unable to stop JARVIS holding a credential they asked it to
forget.

---

## Known limitations

- **Meta tools run only on the server's credentials.** The tool registry binds
  `META_ACCESS_TOKEN` and `META_AD_ACCOUNT_ID` once, at container build, and
  nothing reads credentials saved through the UI — before or after a restart.
  A stored credential can be tested (the result is "valid, not used", never
  CONNECTED), but a caller whose only credentials are their own sees Meta as
  not connected, with `effectiveSource` "none (stored credentials are not used
  by Meta tools)". Using per-user credentials would change the write-authorization
  path and is a separate, owner-decided stage.
- **Gmail, Drive, Calendar, YouTube, Sheets and Docs have no tools yet.** The
  OAuth foundation, scope model and permission reporting are in place; the
  provider clients are not. Marked `implemented: false` in the catalogue.
- **Health checks are cached in memory for 10 minutes**, per user, and lost on
  restart. That is correct: after a restart, nothing has been verified. Since
  Phase 17 a member of an Organization cannot test its shared connections, and
  an owner's result is the owner's, so a member sees "Not checked" until the
  check result is shared per Organization.
- **Confirmations last two minutes and are single use.** They are stored in
  PostgreSQL since Phase 13, as a hash that cannot be replayed; before that they
  were in process memory and were lost on a restart. A confirmation pending
  during a deployment or a rollback across that change is not recognised by the
  other release, and the user is asked again.
- **`google-maps` API restrictions are not read back from Google.** Verifying
  them would cost a request per API; the UI states the required restriction
  instead.
