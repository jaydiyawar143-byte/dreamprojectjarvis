// ---------------------------------------------------------------------------
// Sprint 6.8 — Server-controlled agent resolution.
//
// Routing is a pure, deterministic function of the message and its history. No
// model call decides which agent runs, because the agent choice is what selects
// a tool allowlist: letting the model pick would let it pick its own privileges.
//
// The router returns a RANKED CANDIDATE LIST rather than a single id. The
// Orchestrator walks it and takes the first candidate that is actually
// registered and healthy, so a deployment where WhatsApp or n8n is unconfigured
// (and its agent therefore never registered) degrades to the general assistant
// instead of failing. That also keeps the router honest about ambiguity: two
// plausible domains produce two candidates, not a coin flip.
//
// The Meta heuristic is carried over from Sprint 2.4 UNCHANGED. Its behaviour is
// pinned by twenty routing tests, and Sprint 6 has no mandate to re-tune it —
// the new domains are layered around it, never over it.
// ---------------------------------------------------------------------------

import type { AgentDomain, ConversationMessage } from "@jarvis/core";
import { looksLikeDesktopRequest } from "@jarvis/core";
import { AGENT_IDS } from "./agent-policy.js";
import { KNOWN_SITE_NAMES } from "./known-sites.js";

export interface RouteCandidate {
  agentId: string;
  domain: AgentDomain;
  /** 0-1 heuristic strength. Only compared within a single routing decision. */
  confidence: number;
  reason: string;
}

// ---------------------------------------------------------------------------
// Domain signals
// ---------------------------------------------------------------------------

/**
 * Automation: n8n by name, or an explicit workflow/automation request.
 *
 * "trigger" alone is excluded — it is far too common in ad copy and general
 * speech ("what triggered the CPA spike") to be evidence of anything.
 */
const AUTOMATION_SIGNALS: RegExp[] = [
  /\bn8n\b/i,
  /\bworkflow(s)?\b/i,
  /\bautomation(s)?\b/i,
  /\bautomate\b/i,
];

/**
 * Communication: WhatsApp by name only.
 *
 * A bare "send a message" is not routed here. The communication agent is the
 * only agent holding `whatsapp.send`, and guessing a user into an agent that
 * can message real customers is exactly the guess worth not making.
 */
const COMMUNICATION_SIGNALS: RegExp[] = [
  /\bwhatsapp\b/i,
  /\bwhats app\b/i,
  /\bwa\s+message\b/i,
];

/**
 * Google Ads: the platform named together with advertising, or "adwords".
 *
 * "google" on its own is not enough, and Gmail deliberately does not match:
 * Sprint 5 implemented Google ADS only, so a Gmail request must fall through to
 * the general assistant that can say so, not to an agent that cannot help.
 */
const GOOGLE_ADS_SIGNALS: RegExp[] = [
  /\badwords\b/i,
  /\bgoogle\s+ads?\b/i,
  /\bgoogle\s+(ad\s+)?(campaign|account|insight|spend|performance)/i,
  /\bgoogle\b[^.!?]*\b(ads?|campaign|adwords)\b/i,
];

/** Knowledge: an explicit appeal to the user's own uploaded material. */
const KNOWLEDGE_SIGNALS: RegExp[] = [
  /\bknowledge\s*base\b/i,
  /\bmy\s+(document|documents|docs|files|notes)\b/i,
  /\b(uploaded|attached)\s+(document|documents|doc|docs|file|files|pdf)\b/i,
  /\baccording\s+to\s+(the|my|our)\s+(doc|docs|document|documents|handbook|policy|manual|guide)/i,
  /\b(handbook|policy\s+document|manual|sop|standard\s+operating\s+procedure)\b/i,
  /\bwhat\s+do(es)?\s+(the|my|our)\s+(doc|docs|document|documents|handbook|policy|manual)/i,
];

/** Analytics: measurement language that is not tied to one ad platform. */
/**
 * Sprint 7 — an actual link. Unambiguous, so it is ranked above everything.
 *
 * Deliberately only http(s): a `file:` or `javascript:` string in a message is
 * not a browsing request, and routing it here would send it to an agent whose
 * tools would refuse it anyway.
 */
const BROWSER_URL_SIGNALS: RegExp[] = [/\bhttps?:\/\/[^\s<>"']+/i];

/**
 * Softer browsing phrasings.
 *
 * Narrow on purpose. "check the site" is a browsing request; "check the
 * campaign" is not, and a greedy pattern here would quietly steal traffic from
 * the Meta and analytics agents that this repo's routing tests pin.
 */
const BROWSER_SIGNALS: RegExp[] = [
  /\bweb\s?site\b/i,
  /\bweb\s?page\b/i,
  /\b(open|visit|browse|check|read|look at)\s+(this|that|the)\s+(link|url|site|page|website)\b/i,
  /\bscrape\b/i,
  /\bcrawl\s+(this|that|the)\b/i,
  /\b(fill|complete)\s+(in\s+|out\s+)?(this|that|the)\s+form\b/i,
  /\bsubmit\s+(this|that|the)\s+form\b/i,
  /\bscreenshot\s+(this|that|the)\b/i,
];

/**
 * Phase 19 — the verbs that ask for a page to be opened, read or captured.
 * A CLOSED list, like the work detector's: widening it is a decision with a
 * test, not a synonym that felt obvious.
 */
const BROWSING_VERBS =
  "open|visit|browse|go\\s+to|navigate\\s+to|load|check|read|look\\s+at|view|search|screenshot|capture|summari[sz]e|extract|scrape|fetch|inspect|khol(?:o|na|iye)?|dekho|padho";
const LINK = "https?:\\/\\/[^\\s<>\"']+";
/** "open https://…", "take a screenshot of https://…": the verb, then the link within a few words. */
const VERB_THEN_LINK = new RegExp(`\\b(?:${BROWSING_VERBS})\\b(?:\\s+\\S+){0,4}?\\s+${LINK}`, "i");
/** "https://… summarize this", "https://… kholo": the link, then the verb within a few words. */
const LINK_THEN_VERB = new RegExp(`${LINK}(?:\\s+\\S+){0,3}?\\s+(?:${BROWSING_VERBS})\\b`, "i");
/** A message that is nothing but a link: pasting one is asking for it to be opened. */
const ONLY_A_LINK = new RegExp(`^\\s*${LINK}\\s*$`, "i");
/**
 * A well-known site named by name. Not "Amazon ads" or "Amazon Web Services",
 * and not the company's possessive ("Amazon's results"): those are about
 * something else that shares the word.
 */
const SITE = `(?:www\\.)?(?:${KNOWN_SITE_NAMES})(?!\\s+(?:ads?|web\\s+services|aws)\\b)(?!['’]s?\\b)`;
/** "open amazon", "go to amazon.in", "search amazon for ...": the verb, then the site within a few words. */
const VERB_THEN_SITE = new RegExp(`\\b(?:${BROWSING_VERBS})\\b(?:\\s+\\S+){0,3}?\\s+\\b${SITE}\\b`, "i");
/** "Amazon kholo", "flipkart.com dekho": the site, then the verb within a few words. */
const SITE_THEN_VERB = new RegExp(`\\b${SITE}\\b(?:\\s+\\S+){0,3}?\\s+(?:${BROWSING_VERBS})\\b`, "i");
/**
 * A price asked of a shop with no browsing verb at all: "Price of iPhone 17 on
 * Flipkart", "iPhone 17 ka price Amazon par batao", "Flipkart par laptop ka
 * price kya hai". The shop AND a price word, within a few words of each other.
 */
const PRICE = "price|prices|cost|rate|daam|kimat";
const PRICE_THEN_SITE = new RegExp(`\\b(?:${PRICE})\\b(?:\\s+\\S+){0,6}?\\s+(?:(?:on|at|from|in)\\s+)?\\b${SITE}\\b`, "i");
const SITE_THEN_PRICE = new RegExp(`\\b${SITE}\\b(?:\\s+\\S+){0,4}?\\s+\\b(?:${PRICE})\\b`, "i");
/** "Amazon stock price", "Flipkart ka share price": a company's value, not a product's price. */
const COMPANY_VALUE = /\b(?:stock|shares?|market\s+cap|valuation|ipo)\b/i;

/**
 * Phase 19 — whether a message asks for a web page to be opened, read or
 * captured: an explicit http(s) link AND a browsing verb that governs it (or a
 * link and nothing else). A message that merely contains a link — "write a
 * tagline for https://…" — is not one.
 *
 * FOR ROUTING ONLY. It decides where a turn is answered and authorizes
 * nothing: the Browser Agent still chooses a tool, its policy still allowlists
 * it, and the executor still checks it.
 */
export function looksLikeBrowsingRequest(message: string): boolean {
  const text = typeof message === "string" ? message : "";
  return (
    ONLY_A_LINK.test(text) ||
    VERB_THEN_LINK.test(text) ||
    LINK_THEN_VERB.test(text) ||
    VERB_THEN_SITE.test(text) ||
    SITE_THEN_VERB.test(text) ||
    (!COMPANY_VALUE.test(text) && (PRICE_THEN_SITE.test(text) || SITE_THEN_PRICE.test(text)))
  );
}

/**
 * Task management — JARVIS's OWN work-task list.
 *
 * A match means the user is talking about tasks JARVIS holds, not about the
 * work a task happens to name. "Create three JARVIS work tasks: SEO Audit,
 * Competitor Research, LeadVexo Strategy" is task management even though the
 * titles contain marketing words. Without this tier the marketing signals
 * below claimed that turn, the marketing agent answered it, and — holding no
 * `task.*` tool — it substituted its campaign workspaces, which include
 * COMPLETED ones, under the heading "Active Tasks". That was a live UAT
 * failure, not a hypothetical.
 *
 * A match returns the general assistant ALONE, because it is the only agent
 * whose policy holds `task.create`, `task.list` and `task.updateStatus`. The
 * patterns require the word "task" (or "to-do list") beside an act of
 * managing one, so a marketing request that only mentions "campaign",
 * "report" or "published" is left exactly where it was.
 */
const WORK_TASK_SIGNALS: RegExp[] = [
  /\bjarvis\s+(work\s+)?tasks?\b/i,
  /\bwork\s+tasks?\b/i,
  /\btask[-\s]?management\b/i,
  /\btask\.(create|list|get|updateStatus|delete)\b/i,
  /\btasks?\s+(list|lists|queue|history|board|status|statuses)\b/i,
  /\b(active|pending|completed?|done|failed|open|unresolved)\s+tasks?\b/i,
  /\b(mark|set|update)\b[^.!?]*\btasks?\b[^.!?]*\b(completed?|done|pending|running|failed)\b/i,
  /\b(mark|set|update)\b[^.!?]*\b(completed?|done|pending|running|failed)\b[^.!?]*\btasks?\b/i,
  /\b(create|add|make|remove|delete|list|show|update|assign)\b[^.!?]{0,40}\btasks?\b/i,
  /\bto[-\s]?do\s+list\b/i,
];

/**
 * Indian market questions. Only the general assistant holds `trading.analyze`,
 * so another domain claiming one of these leaves it with no tool to answer.
 */
const TRADING_SIGNALS: RegExp[] = [
  /\b(?:nifty|banknifty|sensex)\b/i,
  /\bstock\s+screen(?:s|er|ers)?\b/i,
  /\bmarket\s+regime\b/i,
  /\bmarket(?:\s+(?:ke|ki|ka|mein|me))?\s+events?\b/i,
  /\boption\s+chain\b/i,
  /\bsector\s+rotation\b/i,
  /\bfibonacci\b/i,
  /\bpair\s+trad(?:e|ing)\b/i,
  /\bmarket\s+breadth\b/i,
  /\bfii\b[^.!?]{0,8}\bdii\b/i,
  /\btrading\s+discipline\b/i,
  /\brevenge\s+trad(?:e|es|ed|ing)\b/i,
  /\bresults?\s+(?:reaction|season)\b/i,
  // "new IPOs", "upcoming IPO", "IPO ke bare me batao", "SME IPO list".
  /\bipos?\b/i,
  /\bthesis\b[^.!?]{0,40}\b(?:stop|target|breakout|kill)\b/i,
];

const ANALYTICS_SIGNALS: RegExp[] = [
  /\bkpi(s)?\b/i,
  /\banomal(y|ies)\b/i,
  /\btrend(s|ing)?\b/i,
  /\bweek\s+over\s+week\b/i,
  /\bmonth\s+over\s+month\b/i,
  /\bcompare\b/i,
  /\bcomparison\b/i,
  /\bvs\.?\s+last\s+(week|month|quarter|year)\b/i,
  /\banalytics\b/i,
  /\binsight(s)?\b/i,
  /\bperformance\s+(report|summary|metrics|overview)\b/i,
  /\bperformance\b/i,
  /\bsummar(y|ise|ize)\b.*\b(metric|number|result)/i,
];

/**
 * Location: maps, routing, distance and "near me".
 *
 * Every pattern here needs a MAP word, a ROUTING word or an explicit
 * proximity phrase. "show Gondia" alone is deliberately not enough — it is
 * indistinguishable from asking about a campaign named Gondia, and routing on
 * a bare place name would make the router guess at every proper noun.
 *
 * The Hindi and Hinglish forms are first-class, not an afterthought: this
 * product is used in both, and "Balaghat se Gondia ka route dikhao" is the
 * literal example the feature was specified against.
 *
 * `route` is safe next to the automation agent because n8n is named explicitly
 * there and ranks higher, so "route the workflow" still goes to automation.
 */
const LOCATION_SIGNALS: RegExp[] = [
  // Named product.
  /\bgoogle\s*maps?\b/i,
  /\bon\s+(the\s+)?map\b/i,
  /\bmap\s+(par|pe|pr)\b/i,

  // Routing and directions.
  /\broutes?\b/i,
  /\bdirections?\s+(to|from|for)\b/i,
  /\b(driving|walking|cycling|biking|transit|public\s+transport)\s+(route|directions?)\b/i,
  /\brasta\b/i,

  // Distance and travel time.
  /\bdistance\b/i,
  /\bhow\s+far\b/i,
  // `kitna` / `kitni` / `kitne` — Hindi adjectives agree with the noun's
  // gender, and `door`/`doori` are feminine, so "kitni door hai" is the form
  // people actually type. Matching only `kitna` sent the commonest phrasing of
  // the commonest question straight past this agent; caught by a live run.
  /\bkitn[aie]\s+(door|doori|dur|duur|distance)\b/i,
  /\btravel\s+time\b/i,
  /\bhow\s+long\b[^.!?]*\b(drive|driving|walk|walking|to\s+get\s+to|to\s+reach)\b/i,

  // Proximity.
  /\bnear\s*by\b/i,
  /\bnear\s+me\b/i,
  /\bnearest\b/i,
  /\bmere\s+(paas|pass)\b/i,
  /\baas\s*paas\b/i,

  // The user's own position.
  /\b(my|current)\s+location\b/i,
  /\b(meri|mera)\s+(current\s+)?location\b/i,

  // ---------------------------------------------------------------------
  // Finding a KIND OF PLACE.
  //
  // The signals above cover maps, routes, distances and proximity, and miss
  // the commonest map question there is: "Balaghat mein best restaurants
  // dikhao". Nothing in it names a map, a route or "near me", so it fell
  // through to the Meta Ads heuristic — which claims it on `best` and
  // `dikhao` — and came back "Meta Ads data could not be fetched". Caught by
  // a live run of the place-search surface.
  //
  // A place NOUN is required, not just a verb: `dikhao` and `show` appear in
  // half the sentences this product receives, and routing all of them to the
  // maps agent would be worse than the bug it fixes.
  /\b(restaurants?|cafes?|coffee\s+shops?|hotels?|dhaba|pharmac(?:y|ies)|chemist|hospitals?|clinics?|atms?|banks?|petrol\s*(?:pump|station)?|fuel|gas\s+station|airports?|bus\s+stand|railway\s+station|shops?|stores?|markets?|malls?|supermarkets?|gyms?|salons?|parks?|temples?|mandir|police\s+station|post\s+office)\b/i,
];

/**
 * Phase 15 — the marketing workspace.
 *
 * Every pattern names a marketing ARTIFACT or ACTIVITY: a content calendar, a
 * caption, an SEO audit, a competitor, a client report, publishing a post. A
 * bare "campaign", "post" or "report" is deliberately not enough — "campaign"
 * is the Meta heuristic's word, and "the report" could be anything.
 *
 * These are judged against the message WITH ITS LINKS TAKEN OUT (see
 * `withoutLinks`): "open https://example.com/blog/seo-tips" mentions SEO only
 * inside an address, and is a request to open a page, not to audit one.
 *
 * "performance report" and "campaign report" are claimed here although
 * analytics words appear in them, because producing a REPORT — a saved
 * document with its sources — is this workspace's tool. A question about
 * performance with no report in it ("why did CPA rise") still goes where it
 * always went.
 */
const MARKETING_SIGNALS: RegExp[] = [
  // Content planning and the calendar.
  /\bcontent\s+(calendar|plan|plans|planning|planner|schedule|ideas?|strategy|pipeline|pillars?)\b/i,
  /\b(editorial|posting|social)\s+(calendar|schedule|plan)\b/i,
  /\bsocial\s+media\b/i,
  /\bcaptions?\b/i,
  /\bhashtags?\b/i,
  /\b(facebook|instagram|insta|linkedin|twitter|youtube)\s+(post|posts|caption|captions|reel|reels|story|stories|carousel)\b/i,
  /\b(post|posts|reel|reels)\s+(for|on)\s+(facebook|instagram|insta|linkedin|twitter|youtube|x)\b/i,
  /\bpost\s+ideas?\b/i,

  // Writing content, in English or Hinglish. The marketing agent holds the
  // written guides for these. "copy" counts only as a noun with its kind beside
  // it: "copy this campaign" is not a request to write.
  /\bcarousels?\b/i,
  /\b(reels?|shorts|video|ad)\s+(scripts?|hooks?|ideas?|headlines?)\b/i,
  /\bad\s+cop(y|ies)\b/i,
  /\b(landing\s+page|sales\s+page|website|marketing|sales)\s+copy\b/i,
  /\b(edit|polish|tighten|proofread|rewrite)\s+(this|my|our|the)\s+(\w+\s+)?copy\b/i,
  /\bcopy\s+(ko\s+)?(edit|polish|rewrite|theek|improve)\b/i,
  /\b(hooks?|headlines?|taglines?)\s+(likho|likh|banao|bana|do|suggest)\b/i,
  /\b(facebook|instagram|insta|linkedin|twitter|youtube)\b[^.!?\n]{0,30}\b(posts?|reels?|stories|story)\s+(likho|likh|banao|bana)\b/i,

  // Campaign workspace.
  /\bcampaign\s+(workspace|brief|plan)\b/i,
  /\bmarketing\s+(workspace|plan|calendar|strategy|recommendations?|report|campaign)\b/i,

  // Publishing a content item.
  /\bpublish(ed|ing|es)?\b/i,
  /\bpost\s+(it|this|that)\s+(on|to)\b/i,
  /\bmark(ed)?\b[^.!?]*\bas\s+(published|posted)\b/i,

  // SEO research.
  /\bseo\b/i,
  /\bon[-\s]?page\b/i,
  /\bmeta\s+(description|title|tags?)\b/i,
  /\btitle\s+tag\b/i,
  // "keywords" alone is an ad-platform word too ("my Google Ads keywords"), so
  // it counts only with a research word beside it.
  /\bkeyword(s)?\s+(research|ideas?|analysis|gap|strategy|density)\b/i,
  /\b(seo|search|organic)\s+keyword(s)?\b/i,
  /\b(site|page|website)\s+audit\b/i,
  /\bsearch\s+engine\b/i,

  // Competitor intelligence.
  /\bcompetitors?\b/i,
  /\bcompetitive\s+(analysis|research|intel|intelligence)\b/i,
  /\bpratiyogi\b/i,

  // Reports as documents.
  /\bclient\s+report\b/i,
  /\b(performance|campaign|monthly|weekly|marketing)\s+report\b/i,
  /\breport\s+for\s+(the\s+|my\s+|our\s+)?client\b/i,
];

/**
 * Managing the user's own to-do list: "create three tasks", "add a to-do",
 * "show my tasks".
 *
 * A request like this can carry marketing words — "tasks: write Instagram
 * captions, plan the content calendar" — and used to be claimed by the
 * marketing agent, which has no task tool and so used the nearest one it did
 * have (`marketing.content.update`, with a priority as its status and a title
 * as its id). The words that name the ACTIVITY on the list are the content of a
 * task; the words that name the list are what decide where the request goes.
 *
 * Each pattern needs the word "task" or "to-do" in a management sentence, so a
 * bare mention ("the task of writing captions is hard") is not enough.
 */
const TASK_MANAGEMENT_SIGNALS: RegExp[] = [
  // "create / add / make / log … tasks" — the verb within a short reach of the noun.
  /\b(?:create|add|make|new|log|record|save|set\s*up)\b[^.!?\n]{0,40}?\b(?:to-?dos?|tasks?)\b/i,
  // Listing: "show my tasks", "what are my pending to-dos".
  /\b(?:list|show|see|view|what\s+are|what's|whats|check)\b[^.!?\n]{0,25}?\b(?:my|our|pending|open|overdue)\s+(?:to-?do\s+list|to-?dos?|tasks?)\b/i,
  /\bmy\s+(?:to-?do\s+list|to-?dos?|tasks?)\b/i,
  // Hinglish.
  /\b(?:to-?dos?|tasks?)\b[^.!?\n]{0,20}?\b(?:banao|bana\s+do|add\s+karo|create\s+karo|dikhao|batao)\b/i,
  // Changing one: "mark the task as done", "complete task X", "reopen it",
  // "update the task", "tick off the task". The TITLE of a task can be full of
  // marketing words ("finalize the social media draft captions"); what decides
  // where "mark it done" goes is that it is about a task.
  /\b(?:mark|set|tick|untick|check|cross)\b[^.!?\n]{0,60}?\b(?:to-?dos?|tasks?)\b/i,
  /\b(?:complete|finish|reopen|re-open|update|edit|rename|reschedule|prioriti[sz]e)\b[^.!?\n]{0,40}?\b(?:to-?dos?|tasks?)\b/i,
  /\b(?:to-?dos?|tasks?)\b[^.!?\n]{0,80}?\b(?:as\s+(?:done|complete|completed|finished)|to\s+(?:done|complete|completed)|reopen|re-open|(?:high|low|normal)\s+priority)\b/i,
];

/** A message with every http(s) link replaced by a space. */
function withoutLinks(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s<>"']+/gi, " ");
}

function matches(signals: RegExp[], text: string): boolean {
  return signals.some((re) => re.test(text));
}

/** Words of a new request, as opposed to an answer. "Tum batao" hands the choice back, so it is an answer. */
const NEW_REQUEST_SIGNALS: RegExp[] = [
  /\?/,
  /\b(show|open|send|pause|resume|check|remind|search|find|what|how|why|when)\b/i,
  /\b(dikhao|dikha|kholo|bhejo|roko|dhundo|kitn[aei]|kais[aei]|kyu|kyun|kab|mausam|weather|reminder)\b/i,
  /(?<!\b(?:tum|aap|tumhi|khud|hi)\s)\bbatao\b/i,
];

/**
 * Is this the user's answer to the Marketing Agent asking what to write about?
 *
 * "Real estate, first-time buyers, friendly" carries no marketing signal, and
 * "Facebook ads tips for dentists" carries another agent's, so without this the
 * answer would leave the agent that asked. It holds only for the turn right
 * after the question, and only when the message before it asked for content.
 */
function answersATopicQuestion(text: string, history?: ConversationMessage[]): boolean {
  const last = history?.at(-1);
  if (last?.role !== "assistant" || !/\btopics?\b/i.test(last.content) || !last.content.includes("?")) return false;
  if (!text.trim() || matches(NEW_REQUEST_SIGNALS, text)) return false;
  const asked = history!.filter((m) => m.role === "user").at(-1);
  return asked !== undefined && matches(MARKETING_SIGNALS, withoutLinks(asked.content));
}

// ---------------------------------------------------------------------------
// Meta Ads heuristic — carried over verbatim from Sprint 2.4
// ---------------------------------------------------------------------------

export function isMetaAdsQuery(
  message: string,
  history?: ConversationMessage[]
): boolean {
  const normalized = message.toLowerCase();

  // 1. Explicit non-Meta platforms or generic tech tools (Highest priority overrides context / keywords)
  const nonMetaPlatformTriggers = [
    /\bgoogle\b/i,
    /\blinkedin\b/i,
    /\badwords\b/i,
    /\bgmail\b/i,
    /\bemail\b/i,
    /\bpython\b/i,
    /\bjavascript\b/i,
    /\btypescript\b/i,
    /\bcalendar\b/i,
    /\bpdf\b/i,
    /\bwebsite\b/i,
    /\bexcel\b/i,
  ];

  const hasExplicitNonMetaPlatform = nonMetaPlatformTriggers.some((pattern) =>
    pattern.test(normalized)
  );
  if (hasExplicitNonMetaPlatform) {
    return false;
  }

  // 2. Explicit Meta Ads triggers
  const explicitMetaTriggers = [
    /\bmeta\b/i,
    /\bfacebook\b/i,
    /\binsta\b/i,
    /\binstagram\b/i,
  ];

  const hasExplicitMeta = explicitMetaTriggers.some((pattern) => pattern.test(normalized));
  if (hasExplicitMeta) {
    return true;
  }

  // 3. Strong Meta Ads domain terminologies
  const strongDomainTriggers = [
    /\bcpa\b/i,
    /\broas\b/i,
    /\bctr\b/i,
    /\bcpc\b/i,
    /\bcpm\b/i,
    /\badset\b/i,
    /\badsets\b/i,
    /\bad\s+set\b/i,
    /\bad\s+sets\b/i,
    /\bcreatives?\b/i,
    /\bbadh\s+raha\b/i,
    /\bworst\s+perform\b/i,
  ];

  const hasStrongDomainIntent = strongDomainTriggers.some((pattern) =>
    pattern.test(normalized)
  );
  if (hasStrongDomainIntent) {
    return true;
  }

  // 4. Generic Meta keywords (requires history context to disambiguate)
  const genericMetaKeywords = [
    /\bcampaign\b/i,
    /\bcampaigns\b/i,
    /\bad\b/i,
    /\bads\b/i,
    /\bbudget\b/i,
    /\bbudgets\b/i,
    /\bperformance\b/i,
    /\boptimize\b/i,
    /\bpause\b/i,
    /\bresume\b/i,
    /\banalytics\b/i,
    /\baccount\b/i,
  ];

  const hasGenericMetaKeyword = genericMetaKeywords.some((pattern) =>
    pattern.test(normalized)
  );
  if (hasGenericMetaKeyword) {
    if (history && history.length > 0) {
      const recentMessages = history.slice(-3); // Look at the last 3 turns
      for (const msg of recentMessages) {
        const content = msg.content.toLowerCase();
        const isMeta =
          explicitMetaTriggers.some((p) => p.test(content)) ||
          strongDomainTriggers.some((p) => p.test(content));
        if (isMeta) {
          return true;
        }
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

/**
 * Ranks candidate agents for a message, most specific first.
 *
 * Ordering encodes which signal is the more reliable evidence, not which agent
 * is more useful. A named platform or system (n8n, WhatsApp, Google Ads) is an
 * unambiguous statement of intent, so those lead. The Meta heuristic sits ahead
 * of analytics deliberately: "why did CPA rise" is both a Meta question and an
 * analytics question, and Meta owns the deeper pipeline for it — Sprint 6.4 asks
 * that domain logic stay in the domain agent rather than being re-derived.
 *
 * The general assistant is always appended, so the list is never empty and the
 * Orchestrator always has a terminal fallback.
 */
export function rankAgentCandidates(
  message: string,
  history?: ConversationMessage[]
): RouteCandidate[] {
  const candidates: RouteCandidate[] = [];
  const text = typeof message === "string" ? message : "";

  // Task management is claimed by the one agent that holds the task tools,
  // before any domain signal is read. The signals are about managing the task
  // RECORD (create, list, mark complete, remove), never about the work a record
  // names — so a title such as "SEO Audit" inside it must not hand the turn to
  // marketing, which has no `task.*` tool and would answer with campaign
  // workspaces instead.
  if (
    matches(WORK_TASK_SIGNALS, withoutLinks(text)) &&
    !matches(AUTOMATION_SIGNALS, text) &&
    !matches(COMMUNICATION_SIGNALS, text)
  ) {
    return [
      {
        agentId: AGENT_IDS.general,
        domain: "general",
        confidence: 0.9,
        reason: "message asks to create, list or change JARVIS's own work tasks",
      },
    ];
  }

  if (answersATopicQuestion(text, history)) {
    return [
      {
        agentId: AGENT_IDS.marketing,
        domain: "marketing",
        confidence: 0.9,
        reason: "message answers the marketing agent's question about what to write",
      },
      {
        agentId: AGENT_IDS.general,
        domain: "general",
        confidence: 0.2,
        reason: "fallback when no specialized agent is available",
      },
    ];
  }

  // Phase 15 — the marketing workspace.
  //
  // Its phrases are specific ("content calendar", "SEO audit", "competitor"),
  // so a match is strong evidence, and it is ranked FIRST: an SEO audit or a
  // competitor comparison names a page by its address, and without this the
  // link below would send "audit the SEO of https://…" to the browser agent,
  // which can open the page and has no tool to audit it.
  //
  // The one thing that outranks it is a system named outright. "WhatsApp the
  // content calendar to Priya" and "run the n8n workflow that posts our
  // content" name where the request has to go, so there marketing is offered
  // AFTER those agents instead — see below. Either way no existing candidate
  // changes place relative to another.
  const marketing = matches(MARKETING_SIGNALS, withoutLinks(text));
  const namesASystem = matches(AUTOMATION_SIGNALS, text) || matches(COMMUNICATION_SIGNALS, text);

  if (
    matches(TRADING_SIGNALS, withoutLinks(text)) &&
    !namesASystem &&
    !marketing &&
    !matches(BROWSER_URL_SIGNALS, text) &&
    !looksLikeBrowsingRequest(text)
  ) {
    return [
      {
        agentId: AGENT_IDS.general,
        domain: "general",
        confidence: 0.9,
        reason: "message asks about the Indian stock market",
      },
    ];
  }

  // Managing the user's own to-do list goes to the assistant that holds the
  // to-do tools, AHEAD of marketing. Not when a system is named outright
  // ("add a task to the n8n workflow"): that still goes where it always did.
  if (matches(TASK_MANAGEMENT_SIGNALS, text) && !namesASystem) {
    candidates.push({
      agentId: AGENT_IDS.general,
      domain: "general",
      confidence: 0.9,
      reason: "message asks to create, list or manage the user's own tasks or to-dos",
    });
  }
  const marketingCandidate: RouteCandidate = {
    agentId: AGENT_IDS.marketing,
    domain: "marketing",
    confidence: namesASystem ? 0.8 : 0.9,
    reason: "message asks about content planning, writing content, the content calendar, SEO, competitors, a marketing report or publishing",
  };
  if (marketing && !namesASystem) candidates.push(marketingCandidate);

  // Sprint 7 — an explicit http(s) URL in the message is the least ambiguous
  // signal the router has, so it outranks every keyword heuristic. Somebody
  // who pastes a link wants that link opened, whatever else the sentence says.
  if (matches(BROWSER_URL_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.browser,
      domain: "browser",
      confidence: 0.95,
      reason: "message contains an explicit web URL",
    });
  } else if (looksLikeBrowsingRequest(text)) {
    // Phase 19 — a well-known site named without a link ("Amazon kholo ...").
    candidates.push({
      agentId: AGENT_IDS.browser,
      domain: "browser",
      confidence: 0.9,
      reason: "message asks for a well-known website to be opened or read",
    });
  }

  // Phase 19.7 — a request for the owner's own computer. Below a pasted link,
  // which names a page, and above every keyword heuristic: "open Chrome" names
  // an application, not a web search. Reaching this agent authorizes nothing.
  if (looksLikeDesktopRequest(text)) {
    candidates.push({
      agentId: AGENT_IDS.desktop,
      domain: "desktop",
      confidence: 0.92,
      reason: "message asks to open an application or type on the paired computer",
    });
  }

  if (matches(AUTOMATION_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.automation,
      domain: "automation",
      confidence: 0.9,
      reason: "message names a workflow or automation system",
    });
  }

  if (matches(COMMUNICATION_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.communication,
      domain: "communication",
      confidence: 0.9,
      reason: "message names WhatsApp",
    });
  }

  // Phase 15 — marketing, behind the system that was named.
  if (marketing && namesASystem) candidates.push(marketingCandidate);

  // Ranked here — above Google Ads, below the explicitly-named systems.
  //
  // Its signals are specific (a map word, a routing word, or "near me"), so a
  // match is strong evidence. It sits above Google Ads because "search Google
  // Maps for cafes" names Google without naming Google ADS, and below n8n and
  // WhatsApp because those name a system outright.
  if (matches(LOCATION_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.location,
      domain: "location",
      confidence: 0.88,
      reason: "message asks about a map, a route, a distance or somewhere nearby",
    });
  }

  if (matches(GOOGLE_ADS_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.googleAds,
      domain: "google-ads",
      confidence: 0.85,
      reason: "message names Google Ads",
    });
  }

  if (matches(KNOWLEDGE_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.knowledge,
      domain: "knowledge",
      confidence: 0.8,
      reason: "message appeals to the user's own documents",
    });
  }

  // Placed after knowledge and before Meta. A bare mention of "the website"
  // is weaker evidence than a document appeal, and `isMetaAdsQuery` already
  // treats \bwebsite\b as a veto on the Meta heuristic, so the two agree
  // rather than competing.
  if (matches(BROWSER_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.browser,
      domain: "browser",
      confidence: 0.75,
      reason: "message asks for a web page to be opened, read or filled in",
    });
  }

  if (isMetaAdsQuery(text, history)) {
    candidates.push({
      agentId: AGENT_IDS.metaAds,
      domain: "meta-ads",
      confidence: 0.85,
      reason: "message matches the Meta Ads domain heuristic",
    });
  }

  if (matches(ANALYTICS_SIGNALS, text)) {
    candidates.push({
      agentId: AGENT_IDS.analytics,
      domain: "analytics",
      confidence: 0.6,
      reason: "message asks for measurement, comparison or anomaly analysis",
    });
  }

  // The terminal fallback — once. A task request already ranked the general
  // assistant first, and a second entry for the same agent would only repeat it.
  if (!candidates.some((c) => c.agentId === AGENT_IDS.general)) {
    candidates.push({
      agentId: AGENT_IDS.general,
      domain: "general",
      confidence: candidates.length === 0 ? 0.5 : 0.2,
      reason:
        candidates.length === 0
          ? "no domain signal matched"
          : "fallback when no specialized agent is available",
    });
  }

  return candidates;
}

/**
 * True when two or more DISTINCT specialized domains claimed the message.
 *
 * Used for observability rather than control flow: the Orchestrator still picks
 * the highest-ranked available agent, but records that the choice was contested
 * so a persistently ambiguous phrasing is visible in the audit trail instead of
 * silently resolving one way forever.
 */
export function isAmbiguous(candidates: RouteCandidate[]): boolean {
  return candidates.filter((c) => c.domain !== "general").length > 1;
}
