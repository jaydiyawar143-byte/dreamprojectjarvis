// ---------------------------------------------------------------------------
// Proposals — the one implementation behind the proposal tools.
//
// The Proposals page and a sentence in a conversation reach this service only
// through the `proposal.*` tools, which `ToolExecutor` runs: one permission
// check, one audit row, one set of rules. A rule that should hold for both
// belongs here, never in the router or a tool.
//
// SETTINGS are one document per owner, in the existing `UserSetting` table
// (key `prefs:proposals`). The bank details in `pay` are a secret at rest:
// sealed with the deployment's EncryptionService. With no key they are not
// stored at all — never in the clear as a fallback — and saving them is
// refused with a sentence that says why. The company WhatsApp number is not a
// secret (it is printed on every proposal) and is kept with the rest.
//
// PROPOSALS are priced with core's `priceProposal`, from the catalogue and the
// owner's rates, and stored complete: a saved proposal is a record of what was
// quoted and is never re-priced. It holds no payment details.
// ---------------------------------------------------------------------------

import {
  DEFAULT_PROPOSAL_SETTINGS,
  PROPOSAL_CATALOG,
  PROPOSAL_CONTENT_KEYS,
  PROPOSAL_CUSTOM,
  PROPOSAL_DEFAULT_TERMS,
  PROPOSAL_INDUSTRIES,
  PROPOSAL_PACKAGES,
  PROPOSAL_PACKAGE_ALIASES,
  PROPOSAL_SERVICE_ALIASES,
  PROPOSAL_STATUSES,
  PROPOSAL_TITLES,
  formatProposalMoney,
  PROPOSAL_RATE_UNSET,
  proposalCurrenciesOf,
  joinProposalTotals,
  parseProposalSettings,
  priceProposal,
  type ProposalBrand,
  type ProposalContentKey,
  type ProposalPaymentDetails,
  type ProposalPricingItem,
  type ProposalQuote,
  type ProposalResult,
  type ProposalSettings,
  type ProposalSummaryView,
  type ProposalView,
} from "@jarvis/core";

export interface ProposalSettingsStore {
  get(userId: string): Promise<Record<string, unknown> | null>;
  put(userId: string, doc: Record<string, unknown>): Promise<void>;
}

export interface ProposalStore {
  create(userId: string, input: { reference: string; clientName: string; document: Record<string, unknown> }): Promise<{ id: string; reference: string; clientName: string; document: Record<string, unknown>; createdAt: Date }>;
  list(userId: string, limit: number): Promise<{ id: string; reference: string; clientName: string; total: string; createdAt: Date }[]>;
  get(userId: string, id: string): Promise<{ id: string; reference: string; clientName: string; document: Record<string, unknown>; createdAt: Date } | null>;
}

/** The sealing half of EncryptionService. Null when the deployment has no key. */
export interface ProposalSecretSealer {
  encrypt(plaintext: string): string;
  decrypt(envelope: string): string;
}

export interface ProposalServiceDeps {
  settings: ProposalSettingsStore;
  store: ProposalStore;
  sealer: ProposalSecretSealer | null;
  now?: () => Date;
}

const SECRET_PAY_FIELDS: readonly (keyof ProposalPaymentDetails)[] = ["accName", "bank", "accNo", "ifsc", "upi", "gstin"];
const BRANDS: readonly ProposalBrand[] = ["dob", "callvexo", "leadvexo"];
const DEFAULT_SECTIONS = ["scope", "over", "need", "road", "pay", "accept", "about", "next"];
const CRYPTO_TERM = "No guarantee of token price, investment returns or exchange listing.";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const LIST_LIMIT = 50;

type Fail = { ok: false; code: string; message: string };
const fail = (code: string, message: string): Fail => ({ ok: false, code, message });

function text(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return t.slice(0, max);
}

function num(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function cloneDefaults(): ProposalSettings {
  return JSON.parse(JSON.stringify(DEFAULT_PROPOSAL_SETTINGS)) as ProposalSettings;
}

export class ProposalService {
  private readonly now: () => Date;

  constructor(private readonly deps: ProposalServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /** The owner's settings with the bank details opened, or the defaults. */
  private async readSettings(userId: string): Promise<ProposalSettings> {
    const doc = await this.deps.settings.get(userId);
    if (!doc || typeof doc.settings !== "object" || doc.settings === null) return cloneDefaults();
    const parsed = parseProposalSettings(doc.settings);
    const settings = parsed.ok ? parsed.value : cloneDefaults();
    // The bank details: sealed in `payEnc`. Unreadable (no key, a rotated-out
    // key, a damaged envelope) is shown as empty, never as an error page.
    for (const k of SECRET_PAY_FIELDS) settings.pay[k] = "";
    if (typeof doc.payEnc === "string" && this.deps.sealer) {
      try {
        const opened = JSON.parse(this.deps.sealer.decrypt(doc.payEnc)) as Record<string, unknown>;
        for (const k of SECRET_PAY_FIELDS) if (typeof opened[k] === "string") settings.pay[k] = opened[k] as string;
      } catch {
        // Left empty: the owner can type them again.
      }
    }
    return settings;
  }

  async getSettings(userId: string): Promise<ProposalResult<{ role: "admin"; settings: ProposalSettings }>> {
    return { ok: true, value: { role: "admin", settings: await this.readSettings(userId) } };
  }

  async updateSettings(userId: string, input: unknown): Promise<ProposalResult<{ settings: ProposalSettings }>> {
    const parsed = parseProposalSettings(input);
    if (!parsed.ok) return fail("INVALID", parsed.reason);
    const settings = parsed.value;
    const secrets: Record<string, string> = {};
    for (const k of SECRET_PAY_FIELDS) if (settings.pay[k]) secrets[k] = settings.pay[k];
    const hasSecrets = Object.keys(secrets).length > 0;
    if (hasSecrets && !this.deps.sealer) {
      return fail(
        "UNAVAILABLE",
        "Bank details cannot be saved on this server: it has no encryption key (JARVIS_ENCRYPTION_KEY). Everything else can be saved without them."
      );
    }
    const clear: ProposalSettings = { ...settings, pay: { ...settings.pay } };
    for (const k of SECRET_PAY_FIELDS) clear.pay[k] = "";
    const doc: Record<string, unknown> = { v: 1, settings: clear };
    if (hasSecrets && this.deps.sealer) doc.payEnc = this.deps.sealer.encrypt(JSON.stringify(secrets));
    await this.deps.settings.put(userId, doc);
    return { ok: true, value: { settings } };
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  async create(userId: string, input: Record<string, unknown>): Promise<ProposalResult<ProposalView>> {
    const client = text(input.client, 120);
    if (!client) return fail("INVALID", "Which client is this proposal for?");

    const brandRaw = text(input.brand, 20).toLowerCase();
    const brand: ProposalBrand = (BRANDS as readonly string[]).includes(brandRaw) ? (brandRaw as ProposalBrand) : "dob";
    const whiteLabel = input.whiteLabel === true;

    // Services: a package, then services named on their own (which win).
    const items = new Map<string, ProposalPricingItem>();
    const packageRaw = text(input.package, 60);
    const packageName = PROPOSAL_PACKAGE_ALIASES[packageRaw.toLowerCase()] ?? packageRaw;
    if (packageName) {
      const pkg = PROPOSAL_PACKAGES.find((p) => p.name.toLowerCase() === packageName.toLowerCase());
      if (!pkg) return fail("INVALID", `There is no package called "${packageName}". Packages: ${PROPOSAL_PACKAGES.map((p) => p.name).join(", ")}.`);
      for (const i of pkg.items) items.set(i.id, { id: i.id, ...(i.qty ? { qty: i.qty } : {}), ...(i.languages ? { languages: i.languages } : {}) });
    }
    const known = new Set(PROPOSAL_CATALOG.map((s) => s.id));
    const unknown: string[] = [];
    if (input.services !== undefined) {
      if (!Array.isArray(input.services) || input.services.length > 40) return fail("INVALID", "Services must be a list.");
      for (const raw of input.services) {
        const entry = typeof raw === "string" ? { id: raw } : raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
        const rawId = entry ? text(entry.id, 40) : "";
        const id = PROPOSAL_SERVICE_ALIASES[rawId] ?? rawId;
        if (!id || !known.has(id)) {
          unknown.push(id || String(raw));
          continue;
        }
        const item: ProposalPricingItem = { id };
        const qty = num(entry!.qty);
        if (qty !== undefined && qty >= 1) item.qty = Math.round(qty);
        const languages = num(entry!.languages);
        if (languages !== undefined && languages >= 1) item.languages = Math.round(languages);
        const price = num(entry!.price);
        if (price !== undefined && price >= 0) item.price = price;
        const currencyIn = text(entry!.currency, 10).toUpperCase();
        if (currencyIn) {
          const allowed = proposalCurrenciesOf(PROPOSAL_CATALOG.find((s) => s.id === id)!);
          const currency = allowed.find((c) => c === currencyIn);
          if (!currency) return fail("INVALID", `${id} is priced in ${allowed.join(" or ")}, not ${currencyIn}.`);
          item.currency = currency;
        }
        if (entry!.content && typeof entry!.content === "object") {
          const content: Partial<Record<ProposalContentKey, number>> = {};
          for (const k of PROPOSAL_CONTENT_KEYS) {
            const v = num((entry!.content as Record<string, unknown>)[k]);
            if (v !== undefined && v >= 0) content[k] = Math.round(v);
          }
          item.content = content;
        }
        items.set(id, item);
      }
    }
    if (unknown.length > 0) {
      return fail("INVALID", `These are not services in the catalogue: ${unknown.slice(0, 10).join(", ")}. Use the catalogue ids.`);
    }
    if (items.size === 0) return fail("INVALID", "Name at least one service or a package for the proposal.");

    const monthsIn = num(input.months);
    const months = monthsIn !== undefined && [1, 3, 6, 12].includes(monthsIn) ? monthsIn : 3;
    const discountPct = Math.min(Math.max(num(input.discountPct) ?? 0, 0), 90);
    const markupPct = Math.min(Math.max(num(input.markupPct) ?? 0, 0), 300);
    const gstWord = text(input.gst, 20).toLowerCase();
    const gstPct = gstWord === "exclusive" ? 0 : gstWord === "none" ? -1 : 18;

    const settings = await this.readSettings(userId);
    const quote = priceProposal({ items: [...items.values()], months, discountPct, gstPct, markupPct }, settings);

    const industryIn = text(input.industry, 60);
    const industry = PROPOSAL_INDUSTRIES.find((i) => i.toLowerCase() === industryIn.toLowerCase());
    const statusIn = text(input.status, 60);
    const status = PROPOSAL_STATUSES.find((s) => s.toLowerCase() === statusIn.toLowerCase());
    const titleIn = text(input.title, 120);
    const title = PROPOSAL_TITLES.find((t) => t.toLowerCase() === titleIn.toLowerCase());
    const needs = Array.isArray(input.needs) ? input.needs.map((n) => text(n, 120)).filter(Boolean).slice(0, 8) : [];
    const salesperson = text(input.salesperson, 80);
    const team = settings.team.map((t) => t.name);
    const terms = [...PROPOSAL_DEFAULT_TERMS];
    if (industry === "Crypto / Token Project") terms.push(CRYPTO_TERM);

    const sel: Record<string, Record<string, unknown>> = {};
    for (const i of items.values()) {
      const o: Record<string, unknown> = {};
      if (i.qty !== undefined) o.qty = i.qty;
      if (i.languages !== undefined) o.lang = i.languages;
      if (i.price !== undefined) o.price = i.price;
      if (i.currency !== undefined) {
        o.cur = i.currency;
        // The builder keeps the catalogue rate unless told: show the same amount as priced here.
        const line = quote.lines.find((l) => l.id === i.id);
        if (line?.rateUnset) o.price = 0;
      }
      if (i.content) o.smm = i.content;
      sel[i.id] = o;
    }

    const builderState: Record<string, unknown> = {
      _v2: 1,
      _v4: 1, // priced since the airdrop service moved to dollars
      brand,
      cName: text(input.contactName, 80),
      cCo: client,
      cCity: text(input.city, 80),
      cPhone: text(input.phone, 30),
      cWeb: text(input.website, 200),
      cStatus: status ?? (statusIn ? PROPOSAL_CUSTOM : ""),
      cStatusX: status ? "" : statusIn,
      cBy: team.find((n) => n.toLowerCase() === salesperson.toLowerCase()) ?? team.find((n) => salesperson && n.toLowerCase().startsWith(salesperson.toLowerCase())) ?? "",
      cInd: industry ?? (industryIn ? PROPOSAL_CUSTOM : "Local Business / Other"),
      cIndX: industry ? "" : industryIn,
      pTitle: title ?? (titleIn ? PROPOSAL_CUSTOM : PROPOSAL_TITLES[0]),
      pTitleX: title ? "" : titleIn,
      clientLogo: null,
      creators: [],
      wl: { on: whiteLabel, name: whiteLabel ? text(input.partnerName, 80) : "", phone: "", email: "", site: "", logo: null },
      mk: markupPct,
      pains: needs,
      cPainX: "",
      sel,
      opt: { on: false, act: 1, sels: [{}, {}, {}], names: ["Basic", "Recommended", "Premium"] },
      tMonths: String(months),
      tDisc: String(discountPct),
      tGst: String(gstPct),
      tValid: "15",
      tNote: text(input.offer, 300),
      pOver: text(input.overview, 1500),
      pAbout: "",
      tExtra: "",
      secs: DEFAULT_SECTIONS,
      terms,
    };

    const createdAt = this.now();
    const reference = `${whiteLabel ? "PRP" : "DOB"}-${createdAt.toISOString().slice(2, 10).replace(/-/g, "")}-${client.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() || "CL"}`;
    const total = quote.totals.length === 0 && quote.rateUnset.length > 0 ? PROPOSAL_RATE_UNSET : joinProposalTotals(quote.totals, "total");
    const row = await this.deps.store.create(userId, {
      reference,
      clientName: client,
      document: { v: 1, brand: whiteLabel ? "white-label" : brand, total, quote, builderState },
    });
    return { ok: true, value: this.view(row) };
  }

  async list(userId: string): Promise<ProposalResult<{ proposals: ProposalSummaryView[] }>> {
    const rows = await this.deps.store.list(userId, LIST_LIMIT);
    return {
      ok: true,
      value: {
        proposals: rows.map((r) => ({ id: r.id, reference: r.reference, clientName: r.clientName, createdAt: r.createdAt.toISOString(), total: r.total })),
      },
    };
  }

  async get(userId: string, proposalId: string): Promise<ProposalResult<ProposalView>> {
    if (!ID.test(proposalId)) return fail("NOT_FOUND", "That proposal was not found.");
    const row = await this.deps.store.get(userId, proposalId);
    if (!row) return fail("NOT_FOUND", "That proposal was not found.");
    return { ok: true, value: this.view(row) };
  }

  private view(row: { id: string; reference: string; clientName: string; document: Record<string, unknown>; createdAt: Date }): ProposalView {
    const doc = row.document;
    const quote = (doc.quote ?? { lines: [], totals: [], months: 1, billedAtActuals: [] }) as ProposalQuote;
    const totals = Array.isArray(quote.totals) ? quote.totals : [];
    const has = (f: "monthly" | "oneTime" | "yearly") => totals.some((t) => t[f] > 0);
    const brand = doc.brand === "white-label" || (BRANDS as readonly unknown[]).includes(doc.brand) ? (doc.brand as ProposalView["brand"]) : "dob";
    return {
      id: row.id,
      reference: row.reference,
      clientName: row.clientName,
      createdAt: row.createdAt.toISOString(),
      total: typeof doc.total === "string" ? doc.total : joinProposalTotals(totals, "total"),
      brand,
      months: quote.months ?? 1,
      monthly: has("monthly") ? joinProposalTotals(totals, "monthlyNet") : null,
      oneTime: has("oneTime") ? joinProposalTotals(totals, "oneTimeNet") : null,
      yearly: has("yearly") ? joinProposalTotals(totals, "yearlyNet") : null,
      services: (Array.isArray(quote.lines) ? quote.lines : []).map((l) => ({
        id: l.id,
        name: l.name,
        amount: l.rateUnset ? PROPOSAL_RATE_UNSET : formatProposalMoney(l.amount, l.currency) + (l.billing === "month" ? "/month" : l.billing === "year" ? "/year" : " one-time"),
      })),
      billedAtActuals: Array.isArray(quote.billedAtActuals) ? quote.billedAtActuals : [],
      rateToBeConfirmed: Array.isArray(quote.rateUnset) ? quote.rateUnset : [],
      builderState: doc.builderState && typeof doc.builderState === "object" ? (doc.builderState as Record<string, unknown>) : {},
    };
  }
}
