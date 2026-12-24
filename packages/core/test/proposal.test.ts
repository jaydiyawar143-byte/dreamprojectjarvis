import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROPOSAL_SETTINGS,
  PROPOSAL_CATALOG,
  PROPOSAL_PACKAGES,
  joinProposalTotals,
  formatProposalMoney,
  parseProposalSettings,
  priceProposal,
  type ProposalSettings,
} from "../src/proposal.js";

const settings = (patch: Partial<ProposalSettings> = {}): ProposalSettings => ({
  ...structuredClone(DEFAULT_PROPOSAL_SETTINGS as ProposalSettings),
  extra: { static: 300, carousel: 500, reels: 600, graphics: 300, blogs: 500 },
  ...patch,
});

describe("proposal pricing (same totals as the builder)", () => {
  it("monthly x months + one-time + yearly, with 18% GST", () => {
    const q = priceProposal(
      {
        items: [{ id: "smmC" }, { id: "infl" }, { id: "vLong", qty: 3, languages: 5 }, { id: "vMlm", languages: 5 }, { id: "cvlm" }],
        months: 3,
        discountPct: 0,
        gstPct: 18,
        markupPct: 0,
      },
      settings()
    );
    const inr = q.totals[0]!;
    expect(inr.monthly).toBe(65000);
    expect(inr.oneTime).toBe(24000);
    expect(inr.yearly).toBe(29000);
    expect(inr.subtotal).toBe(248000);
    expect(Math.round(inr.total)).toBe(292640);
    expect(joinProposalTotals(q.totals, "total")).toBe("₹2,92,640");
  });

  it("applies a mediator markup to every price and rounds it", () => {
    const items = [{ id: "smm20" }, { id: "meta10" }, { id: "wa" }, { id: "cvlm" }, { id: "lvx" }];
    const base = priceProposal({ items, months: 3, discountPct: 0, gstPct: 18, markupPct: 0 }, settings());
    const marked = priceProposal({ items, months: 3, discountPct: 0, gstPct: 18, markupPct: 20 }, settings());
    expect(Math.round(base.totals[0]!.total)).toBe(217120);
    expect(Math.round(marked.totals[0]!.total)).toBe(260544);
    expect(marked.lines.find((l) => l.id === "smm20")!.unitPrice).toBe(24000);
  });

  it("charges extra content above the package default", () => {
    const q = priceProposal(
      { items: [{ id: "smm20", content: { reels: 20 } }], months: 1, discountPct: 0, gstPct: -1, markupPct: 0 },
      settings()
    );
    const line = q.lines[0]!;
    expect(line.extraContent).toBe(14 * 600);
    expect(line.amount).toBe(28400);
    expect(line.deliverables.some((d) => d.includes("20 reels"))).toBe(true);
    expect(q.totals[0]!.gst).toBe(0);
  });

  it("keeps USD separate and adds GST to INR only", () => {
    const q = priceProposal({ items: [{ id: "smm20" }, { id: "tg" }], months: 1, discountPct: 10, gstPct: 18, markupPct: 0 }, settings());
    const usd = q.totals.find((t) => t.currency === "USD")!;
    expect(usd.gst).toBe(0);
    expect(usd.total).toBe(360);
    expect(joinProposalTotals(q.totals, "total")).toBe("₹21,240 + $360");
  });

  it("reports unknown services instead of guessing", () => {
    const q = priceProposal({ items: [{ id: "nope" }, { id: "logo" }], months: 1, discountPct: 0, gstPct: 0, markupPct: 0 }, settings());
    expect(q.unknownServices).toEqual(["nope"]);
    expect(q.lines).toHaveLength(1);
  });

  it("uses the owner's rate overrides", () => {
    const q = priceProposal(
      { items: [{ id: "smm20" }], months: 1, discountPct: 0, gstPct: 0, markupPct: 0 },
      settings({ rates: { smm20: { price: 25000 } } })
    );
    expect(q.lines[0]!.amount).toBe(25000);
  });

  it("every package names catalogue services", () => {
    const ids = new Set(PROPOSAL_CATALOG.map((s) => s.id));
    for (const p of PROPOSAL_PACKAGES) for (const i of p.items) expect(ids.has(i.id)).toBe(true);
  });
});

describe("proposal settings validation", () => {
  it("accepts the defaults", () => {
    expect(parseProposalSettings(DEFAULT_PROPOSAL_SETTINGS).ok).toBe(true);
  });
  it("refuses unknown fields and non-objects", () => {
    expect(parseProposalSettings({ secret: 1 }).ok).toBe(false);
    expect(parseProposalSettings([]).ok).toBe(false);
    expect(parseProposalSettings("x").ok).toBe(false);
  });
  it("refuses bad prices and non-web links", () => {
    expect(parseProposalSettings({ rates: { smm20: { price: -5 } } }).ok).toBe(false);
    expect(parseProposalSettings({ social: { dob: { website: "javascript:alert(1)" } } }).ok).toBe(false);
  });
  it("normalises links and the WhatsApp number", () => {
    const r = parseProposalSettings({ social: { dob: { instagram: "instagram.com/x" } }, pay: { wa: "+91 72239 27732" } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.social.dob.instagram).toBe("https://instagram.com/x");
      expect(r.value.pay.wa).toBe("917223927732");
    }
  });
  it("lets a removed service go", () => {
    const r = parseProposalSettings({ rates: { gone: { price: 1 }, smm20: { price: 1 } } });
    expect(r.ok && Object.keys(r.value.rates)).toEqual(["smm20"]);
  });
});

describe("proposal packages (owner's rates, 2026-12-16)", () => {
  it("Basic social media is ₹20,000 a month for 20 posts", () => {
    const q = priceProposal({ items: [{ id: "smm20" }], months: 1, discountPct: 0, gstPct: -1, markupPct: 0 }, settings());
    expect(q.lines[0]!.amount).toBe(20000);
    expect(q.lines[0]!.deliverables).toContain("12 static graphics + 2 carousel posts + 6 reels — 20 content pieces per month");
  });

  it("Crypto marketing is ₹50,000 a month for 24 posts, and more posts cost more", () => {
    const base = priceProposal({ items: [{ id: "smmC" }], months: 1, discountPct: 0, gstPct: -1, markupPct: 0 }, settings());
    expect(base.lines[0]!.amount).toBe(50000);
    expect(base.lines[0]!.deliverables.some((d) => d.includes("24 content pieces"))).toBe(true);
    const more = priceProposal({ items: [{ id: "smmC", content: { static: 14 } }], months: 1, discountPct: 0, gstPct: -1, markupPct: 0 }, settings());
    expect(more.lines[0]!.amount).toBe(50600);
  });

  it("prices the whitepaper: content ₹20,000, design ₹300 a page", () => {
    const q = priceProposal({ items: [{ id: "wpC" }, { id: "wpD", qty: 40 }], months: 1, discountPct: 0, gstPct: -1, markupPct: 0 }, settings());
    expect(q.totals[0]!.oneTime).toBe(32000);
  });

  it("the retired Premium and Launch packages are gone", () => {
    expect(PROPOSAL_CATALOG.some((s) => s.id === "smm50" || s.id === "smm24")).toBe(false);
    for (const p of PROPOSAL_PACKAGES) for (const i of p.items) expect(PROPOSAL_CATALOG.some((s) => s.id === i.id)).toBe(true);
  });
});

describe("Telegram Marketing, boosts and unset rates (owner's request, 2026-12-24)", () => {
  const price = (items: Parameters<typeof priceProposal>[0]["items"], rates: ProposalSettings["rates"] = {}, markupPct = 0) =>
    priceProposal({ items, months: 3, discountPct: 0, gstPct: 18, markupPct }, settings({ rates }));

  it("keeps every Telegram service in one section", () => {
    const ids = PROPOSAL_CATALOG.filter((s) => s.category === "Telegram Marketing").map((s) => s.id);
    expect(ids).toEqual(["tg", "tgmod", "tgads", "tgSub", "tgMem", "tgReact", "tgRose"]);
  });

  it("prices Telegram Ads in TON, USDS or dollars, each in its own total and without GST", () => {
    const q = price([{ id: "smm20" }, { id: "tgads", price: 500, currency: "TON" }, { id: "tg" }]);
    expect(q.totals.map((t) => t.currency)).toEqual(["INR", "USD", "TON"]);
    expect(q.totals[2]!.gst).toBe(0);
    expect(joinProposalTotals(q.totals, "total")).toBe("₹70,800 + $1,200 + 1,500 TON");
    expect(formatProposalMoney(12.5, "USDS")).toBe("12.5 USDS");
  });

  it("prices a boost per 1,000 and counts single followers", () => {
    const q = price([{ id: "bIg", qty: 5000, price: 350 }]);
    expect(q.lines[0]!.amount).toBe(1750);
  });

  it("an unset rate is to be confirmed: never free, and in no total", () => {
    const q = price([{ id: "smm20" }, { id: "airdrop" }, { id: "tgRose" }]);
    expect(q.rateUnset).toEqual(["Airdrop & Refer-and-Earn Campaign", "Telegram Rose Bot Setup"]);
    expect(q.totals.map((t) => t.currency)).toEqual(["INR"]);
    // "Included in the retainer" is a real zero, not an unset rate.
    expect(price([{ id: "paid" }]).rateUnset).toEqual([]);
  });

  it("a rate never carries over to another currency", () => {
    const rates: ProposalSettings["rates"] = { tgads: { price: 40, cur: "USD" } };
    expect(price([{ id: "tgads" }], rates).lines[0]!.amount).toBe(40);
    expect(price([{ id: "tgads", currency: "TON" }], rates).lines[0]!.rateUnset).toBe(true);
  });

  it("an airdrop rate saved in rupees is dropped, not read as dollars", () => {
    const old = parseProposalSettings({ rates: { airdrop: { price: 25000 } } });
    expect(old.ok && old.value.rates.airdrop!.price).toBeUndefined();
    const now = parseProposalSettings({ rates: { airdrop: { price: 300, cur: "USD" } } });
    expect(now.ok && now.value.rates.airdrop).toEqual({ price: 300, cur: "USD" });
    expect(parseProposalSettings({ rates: { airdrop: { cur: "INR" } } }).ok).toBe(false);
  });
});
