// ---------------------------------------------------------------------------
// Proposals — the client-proposal builder's contracts: tool ids, the service
// catalogue, the shared settings document and the pricing rules.
//
// Pure: no I/O. The dashboard's builder (apps/web/public/proposal-builder) and
// the proposal tools price with the same rules, so a proposal JARVIS makes
// from a sentence costs exactly what the page shows for the same choices.
//
// SETTINGS ARE A PERSON'S, NOT A MODEL'S. `proposal.settings.update` is on no
// agent's allowlist: rates, bank details and the team list change only from
// the Proposals page.
// ---------------------------------------------------------------------------

export const PROPOSAL_TOOL_IDS = Object.freeze({
  settingsGet: "proposal.settings.get",
  settingsUpdate: "proposal.settings.update",
  create: "proposal.create",
  list: "proposal.list",
  get: "proposal.get",
} as const);

/** Reads of JARVIS's own proposal store that an agent may hold. */
export const PROPOSAL_READ_TOOL_IDS: readonly string[] = Object.freeze([PROPOSAL_TOOL_IDS.list, PROPOSAL_TOOL_IDS.get]);

/**
 * The Proposals page's own tools. On NO agent's allowlist: the settings hold
 * bank details, which no model is given, and only a person changes rates.
 */
export const PROPOSAL_PAGE_TOOL_IDS: readonly string[] = Object.freeze([PROPOSAL_TOOL_IDS.settingsGet, PROPOSAL_TOOL_IDS.settingsUpdate]);

/** Writes to JARVIS's own store. Nothing is sent anywhere. */
export const PROPOSAL_WORKSPACE_TOOL_IDS: readonly string[] = Object.freeze([PROPOSAL_TOOL_IDS.create]);

export type ProposalCurrency = "INR" | "USD" | "TON" | "USDS";
/** The order totals are shown in. */
export const PROPOSAL_CURRENCIES: readonly ProposalCurrency[] = Object.freeze(["INR", "USD", "TON", "USDS"]);
/** Shown in place of an amount whose rate the owner has not set. Never "Included", never zero. */
export const PROPOSAL_RATE_UNSET = "To be confirmed";
export type ProposalBilling = "month" | "year" | "once";
export type ProposalContentKey = "static" | "carousel" | "reels" | "graphics" | "blogs";
export type ProposalBrand = "dob" | "callvexo" | "leadvexo";

export const PROPOSAL_CONTENT_KEYS: readonly ProposalContentKey[] = Object.freeze(["static", "carousel", "reels", "graphics", "blogs"]);
export const PROPOSAL_CONTENT_LABELS: Readonly<Record<ProposalContentKey, string>> = Object.freeze({
  static: "static graphics",
  carousel: "carousel posts",
  reels: "reels",
  graphics: "story designs",
  blogs: "blogs",
});
export const PROPOSAL_SOCIAL_KEYS = Object.freeze(["website", "instagram", "facebook", "linkedin", "youtube", "x", "telegram", "whatsapp"] as const);
export type ProposalSocialKey = (typeof PROPOSAL_SOCIAL_KEYS)[number];

export interface ProposalCatalogEntry {
  id: string;
  category: string;
  name: string;
  price: number;
  currency: ProposalCurrency;
  /** The currencies a proposal may price this service in. Absent: only `currency`. */
  currencies?: ProposalCurrency[];
  /** The owner sets this rate: at zero it is "To be confirmed", not free. */
  rateRequired?: boolean;
  billing: ProposalBilling;
  unit?: string;
  /** The rate is for this many units (1,000 followers); `qty` counts single units. */
  per?: number;
  defaultQty?: number;
  perLanguage?: boolean;
  content?: Record<ProposalContentKey, number>;
  note?: string;
  billedAtActuals?: string[];
  /** A sample rate the owner has not confirmed. */
  sampleRate?: boolean;
  deliverables: string[];
}

export const PROPOSAL_CATALOG: readonly ProposalCatalogEntry[] = Object.freeze([
  {
    "id": "smm20",
    "category": "Social media & content",
    "name": "Basic Social Media Marketing Package",
    "price": 20000,
    "currency": "INR",
    "billing": "month",
    "content": {
      "static": 12,
      "carousel": 2,
      "reels": 6,
      "graphics": 0,
      "blogs": 0
    },
    "deliverables": [
      "Platforms: Instagram, Facebook, YouTube",
      "Professional account creation and setup on all platforms",
      "{QTY}",
      "Content creation, caption writing and hashtag research",
      "Posting and scheduling throughout the month",
      "1 content calendar at the start of the month",
      "1 monthly performance report at the end of the month"
    ]
  },
  {
    "id": "smmC",
    "category": "Social media & content",
    "name": "Crypto Marketing Package",
    "price": 50000,
    "currency": "INR",
    "billing": "month",
    "content": {
      "static": 12,
      "carousel": 2,
      "reels": 6,
      "graphics": 0,
      "blogs": 4
    },
    "deliverables": [
      "Platforms: Instagram, Facebook, X (Twitter), Telegram (group and channel), Medium",
      "Professional account creation and setup on all platforms",
      "{QTY}",
      "Blogs published on Medium and shared across platforms",
      "Content creation, caption writing and hashtag research",
      "Posting and scheduling throughout the month",
      "1 content calendar at the start of the month",
      "1 monthly performance report at the end of the month"
    ]
  },
  {
    "id": "brand",
    "category": "Social media & content",
    "name": "Brand Strategy & Storytelling",
    "price": 20000,
    "currency": "INR",
    "billing": "once",
    "deliverables": [
      "Brand positioning and marketing strategy",
      "Brand / mascot identity and origin story",
      "Vision, utility and roadmap communication",
      "Brand messaging and communication guidelines",
      "Competitor and market research",
      "Social account setup and landing page strategy",
      "Initial creative direction"
    ]
  },
  {
    "id": "logo",
    "category": "Social media & content",
    "name": "Logo Design",
    "price": 1200,
    "currency": "INR",
    "billing": "once",
    "deliverables": [
      "Professional brand logo creation",
      "Creative concepts and design",
      "Final logo files for digital usage"
    ]
  },
  {
    "id": "xgfx",
    "category": "Social media & content",
    "name": "Extra Graphic Design",
    "price": 300,
    "currency": "INR",
    "billing": "once",
    "unit": "graphic",
    "defaultQty": 10,
    "deliverables": [
      "Additional custom graphics beyond the monthly plan",
      "Sized for the required platforms"
    ]
  },
  {
    "id": "xreel",
    "category": "Social media & content",
    "name": "Extra Reel Video (20–30 sec)",
    "price": 600,
    "currency": "INR",
    "billing": "once",
    "unit": "reel",
    "defaultQty": 5,
    "deliverables": [
      "Additional short-form reel/video",
      "Vertical format with captions and music"
    ]
  },
  {
    "id": "pr",
    "category": "Social media & content",
    "name": "Press Release Writing",
    "price": 1500,
    "currency": "INR",
    "billing": "once",
    "unit": "release",
    "defaultQty": 1,
    "billedAtActuals": [
      "PR distribution / publication charges – as per media platform"
    ],
    "deliverables": [
      "Press release writing",
      "Media outreach and publication coordination",
      "Announcement distribution",
      "Coverage reporting"
    ]
  },
  {
    "id": "emailS",
    "category": "Social media & content",
    "name": "Email Marketing Setup",
    "price": 5000,
    "currency": "INR",
    "billing": "once",
    "deliverables": [
      "Email subscription setup",
      "Newsletter template design"
    ]
  },
  {
    "id": "emailM",
    "category": "Social media & content",
    "name": "Newsletter Management + Tool",
    "price": 5000,
    "currency": "INR",
    "billing": "month",
    "note": "₹5,000–₹8,000 per month depending on volume",
    "deliverables": [
      "Weekly or biweekly updates",
      "Roadmap and milestone announcements",
      "Campaign emails",
      "Subscriber management and analytics"
    ]
  },
  {
    "id": "bFbP",
    "category": "Social media & content",
    "name": "Facebook Page Boost",
    "price": 0,
    "currency": "INR",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "follower",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Follower boost for the Facebook Page",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "bFbA",
    "category": "Social media & content",
    "name": "Facebook Account Boost",
    "price": 0,
    "currency": "INR",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "follower",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Follower boost for the Facebook account (profile)",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "bIg",
    "category": "Social media & content",
    "name": "Instagram Boost",
    "price": 0,
    "currency": "INR",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "follower",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Follower boost for the Instagram account",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "bYt",
    "category": "Social media & content",
    "name": "YouTube Boost",
    "price": 0,
    "currency": "INR",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "subscriber",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Subscriber boost for the YouTube channel",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "meta10",
    "category": "Ads & lead generation",
    "name": "Meta Ads Management",
    "price": 10000,
    "currency": "INR",
    "billing": "month",
    "billedAtActuals": [
      "Meta ad spend – as per approved budget, paid by client"
    ],
    "deliverables": [
      "Facebook and Instagram ad campaign setup",
      "2 campaigns: WhatsApp campaign and retargeting campaign",
      "Audience targeting and research",
      "Campaign monitoring and optimisation",
      "Lead generation campaign management",
      "Ad performance analysis and reporting"
    ]
  },
  {
    "id": "meta15",
    "category": "Ads & lead generation",
    "name": "Meta Ads Management & Setup (International)",
    "price": 15000,
    "currency": "INR",
    "billing": "month",
    "billedAtActuals": [
      "Meta ad spend – as per approved budget, paid by client"
    ],
    "deliverables": [
      "Review of Business Manager, ad account, Page assets and eligibility",
      "Campaign structure, audience research and objectives",
      "Ad copy and creative recommendations",
      "Campaign setup and tracking where available",
      "Delivery monitoring and optimisation",
      "Monthly advertising performance summary"
    ]
  },
  {
    "id": "paid",
    "category": "Ads & lead generation",
    "name": "Paid Awareness Campaign Management",
    "price": 0,
    "currency": "INR",
    "billing": "month",
    "note": "Included in monthly retainer",
    "billedAtActuals": [
      "Advertising budget – ₹3,000–₹5,000 per day suggested"
    ],
    "deliverables": [
      "Brand introduction and teaser campaigns",
      "Audience and creative testing (days 1–7)",
      "Optimisation (days 8–15) and scaling of best performers",
      "Platforms: Meta, Google, X, YouTube placements subject to approval",
      "Suggested ad budget ₹3,000–₹5,000 per day"
    ]
  },
  {
    "id": "infl",
    "category": "Ads & lead generation",
    "name": "Influencer & Social Campaign Management",
    "price": 15000,
    "currency": "INR",
    "billing": "month",
    "billedAtActuals": [
      "Creator fees – Micro ₹5k–15k, Mid ₹15k–40k, Large ₹40k–1L+ per video"
    ],
    "deliverables": [
      "Creator research and shortlisting by language, region and audience quality",
      "Outreach, negotiation and brief preparation",
      "Content review before publishing and campaign coordination",
      "Paid social amplification planning",
      "Performance tracking per creator"
    ]
  },
  {
    "id": "wa",
    "category": "Ads & lead generation",
    "name": "WhatsApp Marketing",
    "price": 10000,
    "currency": "INR",
    "billing": "month",
    "billedAtActuals": [
      "WhatsApp Business API message charges – as per Meta rates"
    ],
    "deliverables": [
      "Broadcast campaigns using the Digital One Box database",
      "Client data cleaned, de-duplicated and segmented",
      "Flow: teaser → countdown → launch → invite → follow-up",
      "Message templates and creatives in required languages",
      "Delivery and response report after every campaign"
    ]
  },
  {
    "id": "gads",
    "category": "Ads & lead generation",
    "name": "Google Ads Management",
    "price": 10000,
    "currency": "INR",
    "billing": "month",
    "billedAtActuals": [
      "Google ad spend – paid by client"
    ],
    "sampleRate": true,
    "deliverables": [
      "Search campaign setup and keyword research",
      "Ad copy and landing page suggestions",
      "Conversion tracking",
      "Weekly optimisation and report"
    ]
  },
  {
    "id": "tg",
    "category": "Telegram Marketing",
    "name": "Telegram Marketing & Community Management",
    "price": 400,
    "currency": "USD",
    "billing": "month",
    "billedAtActuals": [
      "Paid Telegram placements, admin fees, giveaways – with prior approval"
    ],
    "deliverables": [
      "Team of 10 moderators and shillers",
      "Daily monitoring and replies using approved FAQs",
      "Welcome messages, announcements and official links",
      "Spam, scam and suspicious-link moderation",
      "Approved promotional outreach to relevant communities",
      "Welcome / goodbye automation and pinned rules"
    ]
  },
  {
    "id": "tgmod",
    "category": "Telegram Marketing",
    "name": "Dedicated Telegram Moderator",
    "price": 15,
    "currency": "USD",
    "billing": "once",
    "unit": "week",
    "defaultQty": 4,
    "deliverables": [
      "One dedicated moderator, 8–12 hours a day",
      "Member support and spam control"
    ]
  },
  {
    "id": "tgads",
    "category": "Telegram Marketing",
    "name": "Telegram Ads Management",
    "price": 0,
    "currency": "USD",
    "currencies": [
      "TON",
      "USDS",
      "USD"
    ],
    "rateRequired": true,
    "billing": "month",
    "billedAtActuals": [
      "Telegram ad spend – as per approved budget, paid by client"
    ],
    "deliverables": [
      "Telegram Ads campaign setup",
      "Channel, topic and audience targeting",
      "Ad copy as per Telegram ad guidelines",
      "Campaign monitoring and optimisation",
      "Performance report"
    ]
  },
  {
    "id": "tgSub",
    "category": "Telegram Marketing",
    "name": "Telegram Channel Subscribers",
    "price": 0,
    "currency": "USD",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "subscriber",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Subscriber boost for the Telegram channel",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "tgMem",
    "category": "Telegram Marketing",
    "name": "Telegram Group Members",
    "price": 0,
    "currency": "USD",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "member",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Member boost for the Telegram group",
      "Starting count noted before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "tgReact",
    "category": "Telegram Marketing",
    "name": "Telegram Post Reactions",
    "price": 0,
    "currency": "USD",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "unit": "reaction",
    "per": 1000,
    "defaultQty": 1000,
    "deliverables": [
      "Reactions on selected Telegram posts",
      "Post links confirmed before the work begins",
      "Final count shared on completion"
    ]
  },
  {
    "id": "tgRose",
    "category": "Telegram Marketing",
    "name": "Telegram Rose Bot Setup",
    "price": 0,
    "currency": "USD",
    "currencies": [
      "INR",
      "USD"
    ],
    "rateRequired": true,
    "billing": "once",
    "deliverables": [
      "Rose Bot added to the group with the required admin rights",
      "Welcome message and group rules",
      "Anti-spam, anti-flood and link controls",
      "Filters and saved notes for common questions",
      "Warning, mute and ban settings"
    ]
  },
  {
    "id": "zoom1",
    "category": "Community & events",
    "name": "Zoom Session Hosting (Hindi or English)",
    "price": 15000,
    "currency": "INR",
    "billing": "once",
    "unit": "session",
    "defaultQty": 1,
    "billedAtActuals": [
      "Zoom Webinar licence above 100 participants – at actuals"
    ],
    "deliverables": [
      "Professional host, 45–60 minute session",
      "Session script and run-sheet approved before the event",
      "Welcome, presentation flow and speaker handovers",
      "Audience Q&A, chat moderation and time management",
      "Zoom setup: links, waiting room, screen share, recording",
      "Post-session summary with attendance and key questions"
    ]
  },
  {
    "id": "zoom2",
    "category": "Community & events",
    "name": "Zoom Session Hosting – Bilingual (Hindi + English)",
    "price": 20000,
    "currency": "INR",
    "billing": "once",
    "unit": "session",
    "defaultQty": 1,
    "deliverables": [
      "Bilingual professional host, 45–60 minutes",
      "Script, run-sheet, Q&A and moderation",
      "Recording and post-session summary"
    ]
  },
  {
    "id": "zoom4",
    "category": "Community & events",
    "name": "Zoom Hosting Monthly Pack (4 sessions)",
    "price": 50000,
    "currency": "INR",
    "billing": "month",
    "deliverables": [
      "4 hosted sessions per month (Hindi or English)",
      "Scripts approved in advance and rehearsal before the first session",
      "Fixed glossary of key terms for the host",
      "Q&A, moderation and post-session summaries"
    ]
  },
  {
    "id": "zoomP",
    "category": "Community & events",
    "name": "Zoom Business Presentation Host",
    "price": 25000,
    "currency": "INR",
    "billing": "once",
    "unit": "session",
    "defaultQty": 1,
    "note": "₹25,000 without face reveal · ₹35,000 with face reveal",
    "deliverables": [
      "Presentation script preparation",
      "Welcome, project overview, roadmap and utility explanation",
      "Guest speaker introduction",
      "Audience interaction, Q&A and time management",
      "Closing with next-step instructions and meeting summary"
    ]
  },
  {
    "id": "speaker",
    "category": "Community & events",
    "name": "International Guest Speaker Session",
    "price": 45000,
    "currency": "INR",
    "billing": "once",
    "unit": "session",
    "defaultQty": 1,
    "note": "₹45,000–₹90,000 depending on speakers",
    "deliverables": [
      "Two or three genuine international guest speakers",
      "Project introduction, vision and roadmap discussion",
      "Moderated Q&A",
      "Professional recording and editing",
      "Promotional clips for social media"
    ]
  },
  {
    "id": "fp30",
    "category": "Video marketing",
    "name": "Foreign Presenter Short Video (15–30 sec)",
    "price": 30,
    "currency": "USD",
    "billing": "once",
    "unit": "video",
    "defaultQty": 5,
    "note": "$30–$60 per video",
    "deliverables": [
      "Genuine presenters with verified identity and usage permission",
      "Brand introduction and community storytelling",
      "Professional mobile-camera recording"
    ]
  },
  {
    "id": "fp90",
    "category": "Video marketing",
    "name": "Foreign Presenter Explainer (60–90 sec)",
    "price": 100,
    "currency": "USD",
    "billing": "once",
    "unit": "video",
    "defaultQty": 2,
    "note": "$100–$150 per video",
    "deliverables": [
      "Project introduction explainer by an international presenter",
      "Script provided by us, recorded and delivered edit-ready"
    ]
  },
  {
    "id": "aivid",
    "category": "Video marketing",
    "name": "Multi-language AI Video",
    "price": 800,
    "currency": "INR",
    "billing": "once",
    "unit": "minute",
    "defaultQty": 3,
    "perLanguage": true,
    "note": "₹800 per started minute, per language",
    "deliverables": [
      "Script adaptation and storyboard approval",
      "Modern AI animation with motion graphics",
      "AI voiceover, subtitles and on-screen text",
      "Native-language review for spelling and pronunciation",
      "Two revision rounds at script and final stage"
    ]
  },
  {
    "id": "airdrop",
    "category": "Community & events",
    "name": "Airdrop & Refer-and-Earn Campaign",
    "price": 0,
    "currency": "USD",
    "rateRequired": true,
    "billing": "once",
    "billedAtActuals": [
      "Token rewards, gas fees and wallet development – excluded"
    ],
    "deliverables": [
      "Airdrop strategy and landing page / platform",
      "User registration and referral tracking",
      "Telegram, X and YouTube engagement tasks",
      "Eligibility and anti-bot verification",
      "Reward distribution coordination and reporting"
    ]
  },
  {
    "id": "vShort",
    "category": "Video marketing",
    "name": "Short Video / Reel (up to 30 sec)",
    "price": 600,
    "currency": "INR",
    "billing": "once",
    "unit": "video",
    "defaultQty": 8,
    "perLanguage": true,
    "deliverables": [
      "Hook-first script and concept",
      "Editing with motion graphics, captions and music",
      "Vertical 9:16 format for Reels, Shorts and WhatsApp Status",
      "Two revision rounds"
    ]
  },
  {
    "id": "vLong",
    "category": "Video marketing",
    "name": "Promo / Intro Video (up to 1 min)",
    "price": 800,
    "currency": "INR",
    "billing": "once",
    "unit": "video",
    "defaultQty": 4,
    "perLanguage": true,
    "deliverables": [
      "Script built for curiosity and sharing",
      "Modern motion-graphics / AI animation with brand visuals",
      "Voiceover, subtitles and on-screen text",
      "Vertical 9:16; square 1:1 cut on request"
    ]
  },
  {
    "id": "vMlm",
    "category": "Video marketing",
    "name": "MLM / Business Plan Explainer Video (approx. 3 min)",
    "price": 2400,
    "currency": "INR",
    "billing": "once",
    "unit": "video",
    "defaultQty": 1,
    "perLanguage": true,
    "note": "₹800 per minute, per language",
    "deliverables": [
      "Point-by-point breakdown of the business plan",
      "Animated icons, infographics and data visuals",
      "Script and storyboard approved before animation",
      "Voiceover, subtitles and on-screen text"
    ]
  },
  {
    "id": "vPres",
    "category": "Video marketing",
    "name": "Long-Form Presentation Video (approx. 10 min)",
    "price": 8000,
    "currency": "INR",
    "billing": "once",
    "unit": "video",
    "defaultQty": 1,
    "perLanguage": true,
    "note": "₹800 per minute, per language",
    "deliverables": [
      "Chapter-based flow: introduction, vision, plan, process, FAQs, call to action",
      "Slide-style animated visuals with voiceover",
      "Suitable for YouTube, Zoom replays and WhatsApp sharing"
    ]
  },
  {
    "id": "vYt",
    "category": "Video marketing",
    "name": "YouTube Explainer Video (16:9)",
    "price": 800,
    "currency": "INR",
    "billing": "once",
    "unit": "minute",
    "defaultQty": 3,
    "perLanguage": true,
    "note": "₹800 per minute",
    "deliverables": [
      "AI or regular explainer in YouTube 16:9 format",
      "Script, visuals, voiceover and subtitles",
      "Thumbnail and title suggestions"
    ]
  },
  {
    "id": "vVoice",
    "category": "Video marketing",
    "name": "Human Native Voice Artist (optional)",
    "price": 0,
    "currency": "INR",
    "billing": "once",
    "note": "As per artist quote, per language",
    "billedAtActuals": [
      "Human voice artist fees – as per artist quote"
    ],
    "deliverables": [
      "Professional native voice artist instead of AI voice",
      "Pronunciation guide for brand names and key terms"
    ]
  },
  {
    "id": "cvlm",
    "category": "CallVexo / LeadVexo",
    "name": "CallVexo – AI Calling & Lead Management",
    "price": 29000,
    "currency": "INR",
    "billing": "year",
    "deliverables": [
      "AI agent calls new leads and qualifies them",
      "Centralised lead management dashboard",
      "Lead assignment and follow-up management",
      "Lead status and sales pipeline tracking",
      "Call recordings and lead conversion monitoring"
    ]
  },
  {
    "id": "lvx",
    "category": "CallVexo / LeadVexo",
    "name": "LeadVexo – Annual Subscription",
    "price": 35000,
    "currency": "INR",
    "billing": "year",
    "deliverables": [
      "Annual LeadVexo platform subscription",
      "Onboarding and setup support"
    ]
  },
  {
    "id": "landing",
    "category": "Website & development",
    "name": "Single Landing Page Development",
    "price": 5000,
    "currency": "INR",
    "billing": "once",
    "deliverables": [
      "Professional, mobile-responsive landing page",
      "Modern UI/UX design",
      "Lead enquiry form integration",
      "WhatsApp contact integration",
      "Basic on-page SEO structure",
      "Deployment and website launch"
    ]
  },
  {
    "id": "web",
    "category": "Website & development",
    "name": "Website Development (multi-page)",
    "price": 40000,
    "currency": "INR",
    "billing": "once",
    "sampleRate": true,
    "deliverables": [
      "Up to 6 page responsive website",
      "Lead capture form + WhatsApp button",
      "Basic on-page SEO",
      "Speed optimisation and hosting setup",
      "1 month free support"
    ]
  },
  {
    "id": "wpC",
    "category": "Website & development",
    "name": "Whitepaper Content Creation (up to 50 pages)",
    "price": 20000,
    "currency": "INR",
    "billing": "once",
    "deliverables": [
      "Research and structuring of the whitepaper",
      "Professional content writing, up to 50 pages",
      "Project vision, problem, solution, technology, tokenomics and roadmap sections as applicable",
      "Two revision rounds"
    ]
  },
  {
    "id": "wpD",
    "category": "Website & development",
    "name": "Whitepaper Graphic Design (A4, presentable)",
    "price": 300,
    "currency": "INR",
    "billing": "once",
    "unit": "page",
    "defaultQty": 50,
    "deliverables": [
      "Presentable A4 page layout and design",
      "Custom graphics, charts and infographics",
      "Brand colours and typography",
      "Print-ready and digital PDF"
    ]
  },
  {
    "id": "uiux",
    "category": "Website & development",
    "name": "UI/UX Design (Figma)",
    "price": 25000,
    "currency": "INR",
    "billing": "once",
    "sampleRate": true,
    "deliverables": [
      "User flow and wireframes",
      "High-fidelity Figma screens",
      "Clickable prototype",
      "Design handoff for developers"
    ]
  },
  {
    "id": "app",
    "category": "Website & development",
    "name": "Mobile App Development",
    "price": 150000,
    "currency": "INR",
    "billing": "once",
    "sampleRate": true,
    "deliverables": [
      "Android and iOS app (cross-platform)",
      "Admin panel",
      "Push notifications",
      "Store publishing",
      "2 months free support"
    ]
  },
  {
    "id": "ai",
    "category": "Website & development",
    "name": "AI Chatbot & Automation",
    "price": 35000,
    "currency": "INR",
    "billing": "once",
    "sampleRate": true,
    "deliverables": [
      "WhatsApp / website AI chatbot",
      "Trained on your business FAQs",
      "CRM / Google Sheet integration",
      "Automated follow-up messages"
    ]
  },
  {
    "id": "web3",
    "category": "Website & development",
    "name": "Blockchain / Web3 Development",
    "price": 200000,
    "currency": "INR",
    "billing": "once",
    "sampleRate": true,
    "deliverables": [
      "Smart contract development",
      "Token / NFT / dApp as per scope",
      "Wallet integration",
      "Testnet testing before mainnet",
      "Deployment support"
    ]
  }
] as ProposalCatalogEntry[]);

export interface ProposalPackageItem {
  id: string;
  qty?: number;
  languages?: number;
}
export interface ProposalPackage {
  name: string;
  items: ProposalPackageItem[];
}

export const PROPOSAL_PACKAGES: readonly ProposalPackage[] = Object.freeze([
  { name: "Basic social media", items: [{ id: "smm20" }] },
  { name: "Crypto marketing", items: [{ id: "smmC" }] },
  { name: "Growth", items: [{ id: "smm20" }, { id: "meta10" }, { id: "landing" }] },
  { name: "Lead machine", items: [{ id: "smm20" }, { id: "meta10" }, { id: "cvlm" }] },
  { name: "Crypto launch", items: [{ id: "brand" }, { id: "smmC" }, { id: "meta15" }, { id: "tg" }, { id: "zoom4" }] },
  { name: "Video marketing", items: [{ id: "smm20" }, { id: "vShort", qty: 8 }, { id: "vLong", qty: 4 }] },
  { name: "MLM launch", items: [{ id: "vMlm" }, { id: "vPres" }, { id: "vShort", qty: 6 }, { id: "zoom4" }, { id: "wa" }] },
  { name: "Multi-language launch", items: [{ id: "vLong", qty: 3, languages: 5 }, { id: "vMlm", languages: 5 }, { id: "smmC" }, { id: "infl" }] },
  { name: "CallVexo", items: [{ id: "cvlm" }] },
  { name: "LeadVexo", items: [{ id: "lvx" }] },
]);

/** Retired names, so an older request or saved proposal still finds its replacement. */
export const PROPOSAL_PACKAGE_ALIASES: Readonly<Record<string, string>> = Object.freeze({ starter: "Basic social media" });
export const PROPOSAL_SERVICE_ALIASES: Readonly<Record<string, string>> = Object.freeze({ smm50: "smmC", smm24: "smmC" });

/** The builder's industry list. Anything else is stored as a custom industry. */
export const PROPOSAL_INDUSTRIES: readonly string[] = Object.freeze([
  "Real Estate",
  "Crypto / Token Project",
  "Restaurant / Cafe",
  "Clinic / Healthcare",
  "Education / Coaching",
  "E-commerce / D2C",
  "Startup / SaaS",
  "Local Business / Other",
]);

export const PROPOSAL_TITLES: readonly string[] = Object.freeze([
  "Digital Marketing & Business Growth Proposal",
  "3-Month Marketing Partnership Proposal",
  "90-Day Integrated Marketing & Community Growth Strategy",
  "Pre-Launch Campaign Proposal",
  "Lead Management & Automation Proposal",
  "Website & Technology Proposal",
  "Video Marketing Proposal",
  "MLM / Network Launch Proposal",
]);

export const PROPOSAL_STATUSES: readonly string[] = Object.freeze([
  "Idea / planning",
  "In development",
  "Developed \u2013 ready to launch",
  "Pre-launch",
  "Launching soon",
  "Launched / live",
  "Growth / scaling",
  "Rebranding",
]);

/** The builder's word for "the person typed their own value". */
export const PROPOSAL_CUSTOM = "Custom\u2026";

export const PROPOSAL_DEFAULT_TERMS: readonly string[] = Object.freeze([
  "Work will commence after confirmation and advance payment.",
  "Monthly service charges are payable in advance.",
  "One-time work: 50% advance, remaining 50% before final delivery.",
  "Ad spend, creator fees and other third-party costs are paid separately by the client, with prior approval.",
  "Two rounds of revisions are included; changes after approval may be charged extra.",
  "Any work outside the agreed scope will be charged separately.",
  "No guarantee of specific reach, leads, sales or financial results.",
]);

// ---------------------------------------------------------------------------
// Settings — one document, edited on the Proposals page
// ---------------------------------------------------------------------------

export interface ProposalRateOverride {
  price?: number;
  /** The currency `price` is in, for a service with a choice or a non-INR default. */
  cur?: ProposalCurrency;
  qty?: number;
  name?: string;
  bill?: ProposalBilling;
  del?: string[];
}

export interface ProposalPaymentDetails {
  accName: string;
  bank: string;
  accNo: string;
  ifsc: string;
  upi: string;
  gstin: string;
  /** The company's WhatsApp number for the accept link. Digits. */
  wa: string;
}

export interface ProposalSettings {
  rates: Record<string, ProposalRateOverride>;
  extra: Record<ProposalContentKey, number>;
  pay: ProposalPaymentDetails;
  co: { address: string };
  team: { name: string; phone: string }[];
  social: Record<ProposalBrand, Partial<Record<ProposalSocialKey, string>>>;
}

export const DEFAULT_PROPOSAL_SETTINGS: Readonly<ProposalSettings> = Object.freeze({
  "co": {
    "address": "Balaghat, Madhya Pradesh, India"
  },
  "extra": {
    "blogs": 500,
    "carousel": 500,
    "graphics": 300,
    "reels": 800,
    "static": 300
  },
  "pay": {
    "accName": "",
    "accNo": "",
    "bank": "",
    "gstin": "",
    "ifsc": "",
    "upi": "",
    "wa": "917223927732"
  },
  "rates": {},
  "social": {
    "callvexo": {},
    "dob": {
      "instagram": "https://www.instagram.com/digitalonebox",
      "linkedin": "https://www.linkedin.com/company/digitalonebox/",
      "website": "https://digitalonebox.com",
      "whatsapp": "https://wa.me/917223927732"
    },
    "leadvexo": {}
  },
  "team": [
    {
      "name": "Surendra Nagpure",
      "phone": ""
    },
    {
      "name": "Rakesh Nagpure",
      "phone": ""
    },
    {
      "name": "Dhruv Shukla",
      "phone": ""
    }
  ]
} as ProposalSettings);

/** The largest settings document accepted, serialized. */
export const PROPOSAL_SETTINGS_MAX_BYTES = 200_000;

const MAX_TEXT = 300;
const MAX_DELIVERABLE = 400;
const MAX_TEAM = 30;
const MAX_DELIVERABLES = 30;
const BILLINGS: readonly ProposalBilling[] = ["month", "year", "once"];
const BRANDS: readonly ProposalBrand[] = ["dob", "callvexo", "leadvexo"];

export type ProposalSettingsParse = { ok: true; value: ProposalSettings } | { ok: false; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, max = MAX_TEXT): string | null {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return t.length > max ? null : t;
}

function amount(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100_000_000 ? v : null;
}

/** An https link, or nothing. Anything else is not a link we print. */
function link(v: unknown): string | null {
  const s = str(v, 500);
  if (s === null) return null;
  if (s === "") return "";
  if (!/^https?:\/\//i.test(s) && /^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // another scheme
  const u = /^https?:\/\//i.test(s) ? s.replace(/^http:/i, "https:") : `https://${s}`;
  if (!/^https:\/\/[^\s<>"']+$/i.test(u)) return null;
  try {
    const host = new URL(u).hostname;
    return host.includes(".") ? u : null;
  } catch {
    return null;
  }
}

/**
 * Validate a settings document from the page. Unknown top-level keys are
 * refused, not dropped, so a typo never silently loses a change.
 */
export function parseProposalSettings(input: unknown): ProposalSettingsParse {
  if (!isRecord(input)) return { ok: false, reason: "Settings must be an object." };
  let size = 0;
  try {
    size = JSON.stringify(input).length;
  } catch {
    return { ok: false, reason: "Settings could not be read." };
  }
  if (size > PROPOSAL_SETTINGS_MAX_BYTES) return { ok: false, reason: "Settings are too large." };
  const allowed = new Set(["rates", "extra", "pay", "co", "team", "social"]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) return { ok: false, reason: `Unknown settings field: ${key}.` };

  const d = DEFAULT_PROPOSAL_SETTINGS;
  const known = new Set(PROPOSAL_CATALOG.map((s) => s.id));

  const rates: Record<string, ProposalRateOverride> = {};
  if (input.rates !== undefined) {
    if (!isRecord(input.rates)) return { ok: false, reason: "Rates must be an object." };
    for (const [id, raw] of Object.entries(input.rates)) {
      if (!known.has(id)) continue; // a service that no longer exists is let go
      if (!isRecord(raw)) return { ok: false, reason: `Rate for ${id} is not valid.` };
      const o: ProposalRateOverride = {};
      const entry = PROPOSAL_CATALOG.find((s) => s.id === id)!;
      if (raw.cur !== undefined) {
        if (!proposalCurrenciesOf(entry).includes(raw.cur as ProposalCurrency)) return { ok: false, reason: `Currency for ${id} is not valid.` };
        o.cur = raw.cur as ProposalCurrency;
      }
      if (raw.price !== undefined) {
        const p = amount(raw.price);
        if (p === null) return { ok: false, reason: `Price for ${id} is not valid.` };
        // Saved while this service was priced in rupees: that figure is not a dollar rate.
        if (!(id === "airdrop" && raw.cur === undefined)) o.price = p;
      }
      if (raw.qty !== undefined) {
        const q = amount(raw.qty);
        if (q === null || q < 1) return { ok: false, reason: `Quantity for ${id} is not valid.` };
        o.qty = Math.round(q);
      }
      if (raw.name !== undefined) {
        const n = str(raw.name);
        if (!n) return { ok: false, reason: `Name for ${id} is not valid.` };
        o.name = n;
      }
      if (raw.bill !== undefined) {
        if (!BILLINGS.includes(raw.bill as ProposalBilling)) return { ok: false, reason: `Billing for ${id} is not valid.` };
        o.bill = raw.bill as ProposalBilling;
      }
      if (raw.del !== undefined) {
        if (!Array.isArray(raw.del) || raw.del.length === 0 || raw.del.length > MAX_DELIVERABLES) return { ok: false, reason: `Deliverables for ${id} are not valid.` };
        const list: string[] = [];
        for (const line of raw.del) {
          const t = str(line, MAX_DELIVERABLE);
          if (!t) return { ok: false, reason: `Deliverables for ${id} are not valid.` };
          list.push(t);
        }
        o.del = list;
      }
      rates[id] = o;
    }
  }

  const extra = { ...d.extra };
  if (input.extra !== undefined) {
    if (!isRecord(input.extra)) return { ok: false, reason: "Extra content rates must be an object." };
    for (const k of PROPOSAL_CONTENT_KEYS) {
      if (input.extra[k] === undefined) continue;
      const v = amount(input.extra[k]);
      if (v === null) return { ok: false, reason: `Extra rate for ${k} is not valid.` };
      extra[k] = v;
    }
  }

  const pay = { ...d.pay };
  if (input.pay !== undefined) {
    if (!isRecord(input.pay)) return { ok: false, reason: "Payment details must be an object." };
    for (const k of Object.keys(pay) as (keyof ProposalPaymentDetails)[]) {
      if (input.pay[k] === undefined) continue;
      const v = str(input.pay[k], 120);
      if (v === null) return { ok: false, reason: `Payment field ${k} is not valid.` };
      pay[k] = k === "wa" ? v.replace(/\D/g, "") : v;
    }
  }

  const co = { ...d.co };
  if (input.co !== undefined) {
    if (!isRecord(input.co)) return { ok: false, reason: "Company details must be an object." };
    const a = str(input.co.address, 400);
    if (a === null) return { ok: false, reason: "Address is not valid." };
    co.address = a;
  }

  let team = d.team.map((t) => ({ ...t }));
  if (input.team !== undefined) {
    if (!Array.isArray(input.team) || input.team.length > MAX_TEAM) return { ok: false, reason: "Team must be a short list." };
    team = [];
    for (const t of input.team) {
      if (!isRecord(t)) return { ok: false, reason: "A team member is not valid." };
      const name = str(t.name, 80);
      const phone = str(t.phone, 30);
      if (name === null || phone === null) return { ok: false, reason: "A team member is not valid." };
      if (name || phone) team.push({ name, phone });
    }
  }

  const social: ProposalSettings["social"] = { dob: { ...d.social.dob }, callvexo: { ...d.social.callvexo }, leadvexo: { ...d.social.leadvexo } };
  if (input.social !== undefined) {
    if (!isRecord(input.social)) return { ok: false, reason: "Social links must be an object." };
    for (const brand of BRANDS) {
      const raw = input.social[brand];
      if (raw === undefined) continue;
      if (!isRecord(raw)) return { ok: false, reason: `Social links for ${brand} are not valid.` };
      const links: Partial<Record<ProposalSocialKey, string>> = {};
      for (const k of PROPOSAL_SOCIAL_KEYS) {
        if (raw[k] === undefined) continue;
        const u = link(raw[k]);
        if (u === null) return { ok: false, reason: `The ${k} link for ${brand} is not a web address.` };
        if (u) links[k] = u;
      }
      social[brand] = links;
    }
  }

  return { ok: true, value: { rates, extra, pay, co, team, social } };
}

/** The currencies a proposal may price a service in. */
export function proposalCurrenciesOf(s: ProposalCatalogEntry): readonly ProposalCurrency[] {
  return s.currencies ?? [s.currency];
}

/** The catalogue with this owner's rate, name, billing and deliverable overrides applied. */
export function resolveProposalCatalog(settings: ProposalSettings): ProposalCatalogEntry[] {
  return PROPOSAL_CATALOG.map((s) => {
    const o = settings.rates[s.id] ?? {};
    return {
      ...s,
      ...(o.price !== undefined ? { price: o.price } : {}),
      ...(o.cur ? { currency: o.cur } : {}),
      ...(o.qty !== undefined ? { defaultQty: o.qty } : {}),
      ...(o.name ? { name: o.name } : {}),
      ...(o.bill ? { billing: o.bill } : {}),
      ...(o.del ? { deliverables: [...o.del] } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Pricing — identical to the builder's lineOf / calc
// ---------------------------------------------------------------------------

export interface ProposalPricingItem {
  id: string;
  qty?: number;
  languages?: number;
  /** A negotiated price for this proposal only. */
  price?: number;
  /** One of the service's own currencies. Without a price, another currency leaves the rate unset. */
  currency?: ProposalCurrency;
  content?: Partial<Record<ProposalContentKey, number>>;
}

export interface ProposalPricingInput {
  items: ProposalPricingItem[];
  months: number;
  discountPct: number;
  /** 18 adds GST, 0 says amounts are exclusive of GST, -1 does not mention it. */
  gstPct: number;
  markupPct: number;
}

export interface ProposalQuoteLine {
  id: string;
  name: string;
  currency: ProposalCurrency;
  billing: ProposalBilling;
  unit?: string;
  per?: number;
  /** No rate is set: the amount is unknown, and in no total. */
  rateUnset?: boolean;
  unitPrice: number;
  qty: number;
  languages: number;
  extraContent: number;
  content?: Record<ProposalContentKey, number>;
  /** One period: a month, a year, or the one-time amount. */
  amount: number;
  /** For the whole engagement: monthly x months. */
  periodAmount: number;
  deliverables: string[];
  note?: string;
}

export interface ProposalCurrencyTotals {
  currency: ProposalCurrency;
  monthly: number;
  oneTime: number;
  yearly: number;
  subtotal: number;
  discount: number;
  gst: number;
  total: number;
  monthlyNet: number;
  oneTimeNet: number;
  yearlyNet: number;
}

export interface ProposalQuote {
  lines: ProposalQuoteLine[];
  months: number;
  discountPct: number;
  gstPct: number;
  markupPct: number;
  totals: ProposalCurrencyTotals[];
  billedAtActuals: string[];
  unknownServices: string[];
  /** Names of the services whose rate is not set. */
  rateUnset: string[];
}

/** Rounds a marked-up price to a figure that reads well. */
export function proposalMarkupRound(value: number, currency: ProposalCurrency): number {
  if (currency !== "INR") return value >= 10 ? Math.round(value) : Math.round(value * 100) / 100;
  if (value >= 1000) return Math.round(value / 100) * 100;
  if (value >= 100) return Math.round(value / 10) * 10;
  return Math.round(value);
}

export function formatProposalMoney(value: number, currency: ProposalCurrency): string {
  if (currency === "TON" || currency === "USDS") return `${value.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${currency}`;
  if (currency === "USD") return "$" + value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return "\u20b9" + Math.round(value).toLocaleString("en-IN");
}

export function priceProposal(input: ProposalPricingInput, settings: ProposalSettings): ProposalQuote {
  const catalog = new Map(resolveProposalCatalog(settings).map((s) => [s.id, s]));
  const months = [1, 3, 6, 12].includes(input.months) ? input.months : 1;
  const discountPct = Math.min(Math.max(Number.isFinite(input.discountPct) ? input.discountPct : 0, 0), 90);
  const gstPct = input.gstPct === 18 || input.gstPct === 0 || input.gstPct === -1 ? input.gstPct : 18;
  const markupPct = Math.min(Math.max(Number.isFinite(input.markupPct) ? input.markupPct : 0, 0), 300);
  const d = discountPct / 100;
  const mk = markupPct / 100;
  const lines: ProposalQuoteLine[] = [];
  const unknownServices: string[] = [];
  const seen = new Set<string>();

  for (const item of input.items) {
    const s = catalog.get(item.id);
    if (!s) {
      unknownServices.push(item.id);
      continue;
    }
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const currency = item.currency && proposalCurrenciesOf(s).includes(item.currency) ? item.currency : s.currency;
    // A rate is in one currency: it never carries over to another.
    const ownRate = currency === s.currency ? s.price : 0;
    const base = item.price !== undefined && Number.isFinite(item.price) && item.price >= 0 ? item.price : ownRate;
    let extra = 0;
    let content: Record<ProposalContentKey, number> | undefined;
    if (s.content) {
      content = { ...s.content };
      for (const k of PROPOSAL_CONTENT_KEYS) {
        const v = item.content?.[k];
        if (v !== undefined && Number.isFinite(v) && v >= 0) content[k] = Math.round(v);
        extra += Math.max(0, content[k] - (s.content[k] ?? 0)) * (settings.extra[k] ?? 0);
      }
    }
    const unitPrice = mk ? proposalMarkupRound((base + extra) * (1 + mk), currency) : base + extra;
    const qty = s.unit ? Math.max(1, Math.round(item.qty ?? s.defaultQty ?? 1)) : 1;
    const languages = s.perLanguage ? Math.min(30, Math.max(1, Math.round(item.languages ?? 1))) : 1;
    const amountValue = (unitPrice * qty * languages) / (s.per ?? 1);
    const rateUnset = s.rateRequired === true && unitPrice === 0;
    const deliverables = s.deliverables.flatMap((line) => {
      if (line !== "{QTY}" || !content) return line === "{QTY}" ? [] : [line];
      const parts = PROPOSAL_CONTENT_KEYS.filter((k) => content![k] > 0).map((k) => `${content![k]} ${PROPOSAL_CONTENT_LABELS[k]}`);
      const total = PROPOSAL_CONTENT_KEYS.reduce((a, k) => a + content![k], 0);
      return [`${parts.join(" + ")} \u2014 ${total} content pieces per month`];
    });
    if (languages > 1) deliverables.push(`Delivered in ${languages} languages`);
    lines.push({
      id: s.id,
      name: s.name,
      currency,
      billing: s.billing,
      ...(s.unit ? { unit: s.unit } : {}),
      ...(s.per ? { per: s.per } : {}),
      ...(rateUnset ? { rateUnset } : {}),
      unitPrice,
      qty,
      languages,
      extraContent: extra,
      ...(content ? { content } : {}),
      amount: amountValue,
      periodAmount: s.billing === "month" ? amountValue * months : amountValue,
      deliverables,
      ...(s.note ? { note: s.note } : {}),
    });
  }

  const currencies = [...new Set(lines.filter((l) => !l.rateUnset).map((l) => l.currency))].sort((a, b) => PROPOSAL_CURRENCIES.indexOf(a) - PROPOSAL_CURRENCIES.indexOf(b));
  const totals = currencies.map((currency): ProposalCurrencyTotals => {
    const rs = lines.filter((l) => l.currency === currency);
    const sum = (b: ProposalBilling) => rs.filter((l) => l.billing === b).reduce((a, l) => a + l.amount, 0);
    const monthly = sum("month");
    const oneTime = sum("once");
    const yearly = sum("year");
    const subtotal = monthly * months + oneTime + yearly;
    const discount = subtotal * d;
    const taxable = subtotal - discount;
    const gst = currency === "INR" && gstPct > 0 ? (taxable * gstPct) / 100 : 0;
    return {
      currency,
      monthly,
      oneTime,
      yearly,
      subtotal,
      discount,
      gst,
      total: taxable + gst,
      monthlyNet: monthly * (1 - d),
      oneTimeNet: oneTime * (1 - d),
      yearlyNet: yearly * (1 - d),
    };
  });

  const billedAtActuals = [...new Set(lines.flatMap((l) => catalog.get(l.id)?.billedAtActuals ?? []))];
  return { lines, months, discountPct, gstPct, markupPct, totals, billedAtActuals, unknownServices, rateUnset: lines.filter((l) => l.rateUnset).map((l) => l.name) };
}

/** Totals as one readable figure, e.g. "\u20b92,92,640 + $1,200". */
export function joinProposalTotals(totals: ProposalCurrencyTotals[], field: keyof Omit<ProposalCurrencyTotals, "currency">): string {
  const parts = totals.filter((t) => t[field] > 0).map((t) => formatProposalMoney(t[field], t.currency));
  return parts.length ? parts.join(" + ") : formatProposalMoney(0, "INR");
}

// ---------------------------------------------------------------------------
// Views — what the proposal tools return
// ---------------------------------------------------------------------------

export type ProposalResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export interface ProposalSummaryView {
  id: string;
  reference: string;
  clientName: string;
  createdAt: string;
  /** "₹2,92,640" or "₹21,240 + $360". */
  total: string;
}

export interface ProposalView extends ProposalSummaryView {
  brand: ProposalBrand | "white-label";
  months: number;
  monthly: string | null;
  oneTime: string | null;
  yearly: string | null;
  services: { id: string; name: string; amount: string }[];
  billedAtActuals: string[];
  /** Services whose rate the owner has still to set. They are in no total. */
  rateToBeConfirmed: string[];
  /**
   * The Proposals page's builder state for this proposal: opening it there
   * renders the same document, ready to download as PDF or Word. No payment
   * details — the page adds the owner's own.
   */
  builderState: Record<string, unknown>;
}
