# Checkpoint — 2026-11-18 — Integration Reliability, Stage 1

## Status

**Integration Reliability Stage 1 is complete.** Stage 2 and Stage 3 have **not** started.

**All of the work below is UNCOMMITTED and must be preserved.** Nothing was
committed, pushed, deployed or restarted. Do not run `git checkout`, `git reset`,
`git stash` or `git clean` over this tree without first confirming with the owner.

## What Stage 1 changed

Objective: make integration status truthful and consistent with the credentials
the runtime tools actually use.

### Meta
The Meta tools are built once from the deployment's environment
(`META_ACCESS_TOKEN`, `META_AD_ACCOUNT_ID`; `createMetaToolRegistry` in
`apps/api/src/services/container.ts`). Nothing reads credentials a user stored.
Status now distinguishes the two:

- One predicate, `metaToolsUseDeployment` (`apps/api/src/services/integration-registry.ts`),
  decides what the tools run on. The registry view, the command service's
  connection state, permissions and the connection test all use it.
- Stored credentials only → connection `PARTIAL`, never `CONNECTED`; source
  reported as "none (stored credentials are not used by Meta tools)"; no actions
  offered.
- Deployment connection usable by the caller (member of the owning Organization)
  → `CONNECTED`, source "server environment", health `UNVERIFIED` until tested.
- A passing test of the caller's **own** token → `DEGRADED` ("valid, not used"),
  never `CONNECTED`. A failing test is still `ERROR`.
- The legacy `/credentials` route no longer says stored credentials "apply at the
  next restart" (they never did). Its test result is a new status,
  `VERIFIED_NOT_USED`, shown as a warning in the UI.
- Operator identifiers are not leaked: a personal Meta view never shows the
  deployment's ad account id, and an outsider's view never mentions the
  deployment connection.

### Google Ads
`adsDeveloperToken`, `adsCustomerId` and `adsLoginCustomerId` are validated and
stored, but no code reads them. They are now marked `notApplied`:

- in the catalogue (`packages/core/src/integration-catalog.ts`) and the field
  types (`packages/core/src/types/integration.ts`), with corrected help text;
- in the view, so clients can render them as inactive; the drawer shows
  "Not used by JARVIS — saved for reference only";
- in the save confirmation, the model-facing `integration.configure` tool
  description, and `docs/INTEGRATIONS.md`.

Google Ads authentication and execution are unchanged.

### Not changed (by design)
`ToolExecutor`, `ToolAccessGate`, the tool registry, `SharedConnectionAccess`,
encryption, approval and confirmation flows, credential execution paths. No
database migration. Per-user Meta credentials are **not** wired into tools.

## Files touched in Stage 1

Source:
- `apps/api/src/services/integration-registry.ts`
- `apps/api/src/services/integrations/command-service.ts`
- `apps/api/src/services/integrations/config-validation.ts`
- `apps/api/src/routes/credentials.ts`
- `packages/core/src/types/integration.ts`
- `packages/core/src/integration-catalog.ts`
- `packages/tools/src/tools/integration-tools.ts` (description text only)
- `apps/web/src/lib/api.ts` (types only, on top of earlier P0 edits)
- `apps/web/src/app/settings/connections/page.tsx`
- `apps/web/src/components/integrations/integration-drawer.tsx`

Docs: `docs/INTEGRATIONS.md`

Tests, new:
- `apps/api/test/integration-truthful-status-stage1.test.ts` (16 tests)
- `apps/web/test/integration-not-applied-stage1.test.tsx` (1 test)

Tests, changed:
- `apps/api/test/integration-write-security.test.ts` — its fixture treated
  stored-only Meta credentials as "connected"; it now sets up the real runtime
  state (deployment connection set, caller owns the Organization).
- `apps/web/test/credentials.test.tsx` — stale "applies at next restart" fixture
  wording replaced, +2 tests.

## Earlier work today, also uncommitted

- **P0 Chat Reliability** (previous reports): chat deadline and cancellation,
  diagnostics, web failure classification and session-expiry UI; seven P0 test
  files.
- **CI:** `.github/workflows/ci.yml` gained one step,
  "Test chat reliability contracts (@jarvis/agents)", so `chat-deadline-p0` is
  selected by name. The api and web P0 tests were already covered because those
  two workspaces are gated as a whole.

## Reported test results

As reported at the end of the Stage 1 session (Windows, working tree, no
database):

| Workspace | Result |
|---|---|
| `@jarvis/core` | 2654 passed |
| `@jarvis/tools` | 1558 passed |
| `@jarvis/agents` | 1211 passed |
| `@jarvis/web` | 1188 passed |
| `@jarvis/api` | 3535 passed, **2 failed**, 306 skipped |

Lint and typecheck reported clean for core, tools, api and web; `typecheck:tests`
clean for api; builds reported clean for core, tools, agents, api and web.

### The two API failures — unresolved, not fixed

- `apps/api/test/mcp-integration-s8.test.ts` › "is ERROR — timed out — when a running server stops answering"
- `apps/api/test/mcp-pilot-failures-s8.test.ts` › "timeout: ToolExecutor's deadline ends the call and the stuck server is stopped"

They are the MCP timing tests observed failing earlier in the day. They are **not
fixed**, and this checkpoint does **not** claim they are pre-existing in this
tree. What is actually known:

- They failed in the full API run on every run this session.
- Run in isolation they failed deterministically on this machine (3 of 3 runs
  each alone; 2 of 3 and 1 of 3 together). They are not intermittent here.
- Both give a real child process a 500 ms budget. A bare `node -e ""` took
  551–673 ms on this machine, which is a plausible cause. This is circumstantial.
- The P0 and Stage 1 diffs touch no MCP, tools-executor or security code.
- **No run against a clean `HEAD` checkout was made**, so a connection to
  today's changes is not excluded by direct comparison. Older repository notes
  record these tests failing on a clean `main` on this machine, but that was a
  different date and tree.

## Not run

- **Database-backed suites** (306 API tests, plus `@jarvis/db` and
  `@jarvis/memory` database suites) were skipped: no test database was pointed at.
- **GitHub Actions has not run** on any of this work.
- No browser or live-API verification of the new status wording.
- Workspaces other than core, tools, agents, api and web were not run.

## Environment note

Running `npx vitest` from Git Bash inside `apps/web` uses a lowercase `d:` root
and breaks `vi.mock` path matching, producing false failures ("mocked.x.mockResolvedValue
is not a function") in unrelated files. Run web tests through
`pnpm --filter @jarvis/web exec vitest run <files>` instead.

## Remaining Integration Reliability work

- **Stage 2 — NOT started:** enforce integration Enabled/Disabled state at the
  `ToolExecutor` boundary. Today the flag is honoured only by the REST/command
  path, Google Workspace tasks and Google writes; direct chat tool calls
  (`meta.*`, Google Ads reads, `whatsapp.send`, `n8n.trigger`, `maps.*`, …) do
  not consult it.
- **Stage 3 — NOT started:** persist integration health across restarts (it is
  currently two unconnected in-memory caches).
- **Later / needs an owner decision:** whether Meta tools should ever use
  per-user credentials (changes the write-authorization path); recording a
  Google grant revoked at Google's end.

## Next session — start here

Begin with **Integration Reliability Stage 2: enforce integration Enabled/Disabled
state at the `ToolExecutor` boundary.**

Before any implementation:

1. Inspect the current uncommitted changes (`git status`, `git diff`) and confirm
   everything listed above is still present.
2. Re-read the current code, not this summary: `ToolExecutor` and
   `ToolAccessGate` (`packages/tools/src/executor.ts`,
   `packages/core/src/types/tool.ts`),
   `createSharedConnectionToolGate` (`apps/api/src/services/tenancy/shared-connection-access.ts`),
   `PrismaIntegrationStateRepository`, and how the container wires the gate
   (`apps/api/src/services/container.ts`).
3. **Present the implementation and test plan for approval. Do not implement
   until it is approved.**

Constraints to carry into the plan: the executor and registry files are
byte-pinned by `mcp-boundaries-s8` / `mcp-tools-boundaries-s8` (a deliberate
digest update is required if either changes); an absent state must still mean
"enabled"; a state-read failure should refuse rather than allow; no migration
should be needed; do not rewrite the executor.
