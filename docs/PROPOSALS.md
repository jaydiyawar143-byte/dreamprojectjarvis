# Proposals

Client proposals: a builder on the dashboard's **Proposals** page, and
proposals JARVIS prices and saves when asked in chat.

## How it fits together

```
  Proposals page (iframe: apps/web/public/proposal-builder) ──┐
                                                               ├──► proposal.* tools ──► ProposalService
  "Legaacy ke liye Growth proposal banao" (chat)  ────────────┘        (ToolExecutor)     (apps/api/src/services/proposals)
```

- `packages/core/src/proposal.ts` — the one home of the rules: tool ids, the
  service catalogue, packages, the settings document and its validation
  (`parseProposalSettings`), and pricing (`priceProposal`). Pure.
- `packages/tools/src/tools/proposal-tools.ts` — `proposal.list`, `proposal.get`,
  `proposal.create` (agents: general and marketing) and the page-only
  `proposal.settings.get` / `proposal.settings.update` (on no agent's allowlist).
- `apps/api/src/routes/proposals.ts` — `/api/v1/proposals`; every endpoint is one
  tool through the executor. The router implements nothing.
- `apps/web/src/app/proposals` — the page. It hands the builder iframe the API
  base and the access token by `postMessage` (same origin only; never in a URL)
  and opens saved proposals in it.

## Rules a change must not break

- **Prices come from the catalogue and the owner's rates.** A model names
  services by id; a negotiated price only as a number the user stated. Unknown
  ids are refused and listed back, never guessed.
- **An unset rate is "To be confirmed".** A `rateRequired` service at zero is
  never shown as included or free, is in no total, and is named to the user.
- **A rate is in one currency.** Services with `currencies` (Telegram Ads: TON,
  USDS or $; boosts: ₹ or $) are totalled per currency, and a rate never carries
  over to another one. GST is added to INR only. Boost rates are per 1,000.
- **`proposal.create` saves a draft.** Nothing is sent to anyone. The owner opens
  it on the Proposals page and downloads the PDF or Word file there.
- **Bank details are a secret at rest.** Sealed with `EncryptionService` in the
  owner's `UserSetting` row `prefs:proposals`. With no `JARVIS_ENCRYPTION_KEY`
  they are refused, never stored in the clear. A saved proposal holds none, and
  the builder never caches them in the browser.
- **Settings are a person's.** `proposal.settings.update` refuses a call that
  carries an agent or a conversation.
- **Scope is the owner.** Every read and write names the user beside the id.

## Storage

- `UserSetting` (`prefs:proposals`) — the settings document; `payEnc` holds the
  sealed bank details.
- `Proposal` (migration `20261215120000_proposals`) — one row per saved
  proposal: reference, client, and `document` (the quote as priced, and the
  builder state the page opens it with).
