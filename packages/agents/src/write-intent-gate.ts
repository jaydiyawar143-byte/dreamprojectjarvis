// ---------------------------------------------------------------------------
// Write-intent gate — BUG-INTENT-001 / BUG-SAFETY-001.
//
// Decides ONE thing, in front of ANY side-effecting tool call in the chat
// path: did the user actually ask for this write? A statement of context —
// "My project budget is ₹50,000" — must never become a pending action or an
// approval request, and with this gate it cannot. The LLM inside the agent is
// the one that decides what tool to call, and a contextual statement is
// exactly the input that has been observed to summon `budget.update` with no
// request behind it.
//
// This is a PURE heuristic — no model call, no network, no I/O. It sits
// beside the other pure detectors (`intent-detector.ts`,
// `work-request-detector.ts`) and reuses their proven signals.
//
// THE VERDICTS:
//
//   ACTION      the message instructs this write. Proceed to the existing
//               permission / pending-action / approval gates unchanged.
//
//   AMBIGUOUS   the message touches the thing being written but does not
//               clearly instruct it, or hedges the instruction with
//               uncertainty. The write does NOT run; the agent asks for a
//               real instruction.
//
//   INFO        the message is a statement, a question, or a planning request
//               (a declared fact, "what is", "kya hai", "prepare/plan"). The
//               write does NOT run; the agent answers conversationally.
//
// THE DEFAULT IS "DO NOT WRITE". Uncertainty and unasked writes resolve to
// AMBIGUOUS/INFO — never to ACTION. A write we refuse is a conversation that
// behaves as before plus a clarifying question; a write we wrongly allow is a
// side-effect nobody requested. That asymmetry is the safety argument, and it
// is the same default-as-no philosophy as `work-request-detector.ts`.
// ---------------------------------------------------------------------------

import { CONFIRM_PATTERNS } from "./intent-detector.js";

export type WriteIntentVerdict =
  | { verdict: "ACTION" }
  | { verdict: "AMBIGUOUS"; reason: "hedged" | "underspecified" | "relevant" }
  | {
      verdict: "INFO";
      reason: "declarative" | "question" | "planning" | "irrelevant";
    };

/**
 * Direct write verbs, English. A CLOSED list, kept deliberately narrower than
 * "everything that could possibly mutate something": each entry is a verb
 * whose simple imperative is a side-effecting action on a running system.
 * "Think about it" verbs — prepare, plan, draft, propose, recommend — are
 * excluded on purpose and live in PLAN_VERBS, never here.
 */
const ACTION_VERBS =
  "change|update|modify|set|adjust|revise|edit|alter|amend|increase|decrease|" +
  "raise|lower|reduce|cut|boost|bump|double|halve|reset|pause|resume|start|stop|" +
  "activate|deactivate|enable|disable|connect|disconnect|reconnect|configure|" +
  "deploy|rollout|release|" +
  "send|create|make|delete|remove|add|rename|archive|restore|publish|share|submit|" +
  "trigger|run|execute|launch|click|open|close|approve|do|tell|inform|notify|message|" +
  // Phase 15 — the content calendar's own imperatives. "Save these to the
  // calendar", "schedule the post for Friday", "move it to Monday" and "mark
  // it as ready" were each read as a musing about a calendar and refused.
  // Each is an order when it opens a clause, and none is a "think about it"
  // verb. "post" is deliberately NOT here: "Post-campaign analysis shows…"
  // opens with it and instructs nothing — the word for that order is publish.
  "save|schedule|reschedule|move|mark|" +
  // Phase 18.2 — the workflow library's imperative. "Sync the n8n library"
  // and "refresh the workflow catalog" are orders; without these words they
  // were read as statements and the sync was refused as not requested.
  "sync|synchronize|synchronise|resync|refresh";

/**
 * Information-request framings that must beat a coincidental instruction:
 * "tell me about the campaign", "show me the budget", "update me on the
 * project", "how do I change the budget?", "do you know…". The user is asking
 * to be told, not ordering the write. Checked BEFORE the imperative test so
 * the new tell/show/update/do verbs never demote these to ACTION.
 */
/**
 * "Tell/show/brief… me" — a request to BE TOLD something. It frames the clause
 * it sits in and nothing else: "Create a task, then show me all tasks" asks for
 * a write and a read, and the read must not veto the write.
 */
const INFO_FRAMING_ME = /\b(?:tell|show|brief|update|inform|notify|explain|describe)\s+(?:me|us)\b/i;

/**
 * Knowledge and instruction framings ("do you know…", "how do I…", "how to…").
 * These govern the WHOLE message: "tell me how to create a task and add a
 * note" asks how to do both, and no part of it is an order.
 */
const INFO_FRAMING_OTHER =
  /\b(?:do|could|would|will)\s+(?:you|i|we|they)\s+(?:know|have|need|want)\b|\bhow\s+(?:do|does|can|could|would|should|to)\b/i;

const INFO_FRAMING = new RegExp(`${INFO_FRAMING_ME.source}|${INFO_FRAMING_OTHER.source}`, "i");

/**
 * A write verb in IMPERATIVE POSITION — the strongest instruction signal.
 * The same positional grammar as `work-request-detector.ts`: a verb that opens
 * the message or a clause ("and then set…", "…, resume it") reads as an order,
 * while a verb merely sitting inside a sentence may be a mention or part of a
 * statement ("and change is expected" is not an instruction, so a verb
 * immediately followed by a copula or "will" is rejected).
 */
const WRITE_IMPERATIVE = new RegExp(
  `(?:^|[.;!]\\s+|,\\s*(?:and|then|aur|phir)?\\s*|\\b(?:and|then|please|kindly|ab|now)\\s+)` +
    `(?:please\\s+|kindly\\s+)?(?:${ACTION_VERBS})\\b` +
    `(?!\\s+(?:is|are|was|were|has|have|had|being|will)\\b)`,
  "i"
);

/**
 * Completing, finishing or reopening a TASK, as an order.
 *
 * "complete", "finish" and "reopen" are not in `ACTION_VERBS` — as general verbs
 * they would turn "finish the analysis" into a write order for every tool. But
 * "Complete task <id>" and "Reopen the task" are plain orders on a person's own
 * to-do list, and without this they were read as musings about a task and
 * refused as unclear. Narrow on purpose: the verb must open a clause and the
 * word "task" or "to-do" must follow it, and everything downstream (hedges, the
 * information framings, the need for a target) still applies unchanged.
 */
const TASK_LIFECYCLE_ORDER = new RegExp(
  `(?:^|[.;!]\\s+|,\\s*(?:and|then|aur|phir)?\\s*|\\b(?:and|then|please|kindly|ab|now)\\s+)` +
    `(?:please\\s+|kindly\\s+)?(?:complete|finish|reopen|re-open|untick|tick\\s+off|check\\s+off|cross\\s+off)\\b` +
    `[^.!?\\n]{0,60}?\\b(?:to-?dos?|tasks?)\\b`,
  "i"
);

/**
 * Asking for, deciding or withdrawing ACCESS to a workflow, as an order (n8n
 * B.3). "revoke", "reject" and "request" are not in `ACTION_VERBS` — "the
 * request was rejected" is not an order — so the verb must open a clause and
 * "access", "request", "workflow" or "automation" must follow. "I want access
 * to …" is the other plain way of asking. Hedges and questions still apply.
 */
const ACCESS_ORDER = new RegExp(
  `(?:^|[.;!]\\s+|,\\s*(?:and|then)?\\s*|\\b(?:and|then|please|kindly|now)\\s+)` +
    `(?:please\\s+|kindly\\s+)?(?:revoke|reject|deny|decline|request)\\b` +
    `[^.!?\\n]{0,80}?\\b(?:access|request|workflow|automation)\\b`,
  "i"
);
const ACCESS_ASK = /\bi\s+(?:want|need|would\s+like)\s+access\s+to\b[^.!?\n]{0,80}?\b(?:workflow|automation)s?\b/i;

/** An action verb ANYWHERE. Used only with a request opener, never alone. */
const ACTION_VERB_ANYWHERE = new RegExp(`\\b(?:${ACTION_VERBS})\\b`, "i");

/**
 * Explicit request openers. "Can you set…", "please set…", "I want to set…"
 * are requests, not statements — but only count as instructions when an
 * action verb actually follows.
 */
const REQUEST_OPENER =
  /^\s*(?:please|kindly|plz|pls|can\s+i|can\s+you|could\s+i|could\s+you|will\s+you|would\s+you|i\s+would\s+like|i\s+want|i\s+need|i\s+want\s+you\s+to|i\s+need\s+you\s+to)\b/i;

/**
 * Hinglish imperatives. Commands wherever they appear, mirroring the work
 * detector's HINGLISH_IMPERATIVE — Hindi verbs sit at the END of the clause
 * ("Meta mein campaign pause kar do").
 */
const HINGLISH_IMPERATIVE =
  /\b(?:karo|kar\s+do|kar\s+de|banao|bana\s+do|bana\s+de|bhejo|bhej\s+do|badhao|badha\s+do|kam\s+karo|kam\s+kar\s+do|band\s+karo|chalu\s+karo|shuru\s+karo|roko|pause\s+karo|resume\s+karo|set\s+karo|change\s+karo|update\s+karo|delete\s+karo|create\s+karo|send\s+karo|add\s+karo|remove\s+karo|connect\s+karo|disconnect\s+karo|enable\s+karo|disable\s+karo|submit\s+karo|save\s+karo|approve\s+karo|cancel\s+karo)\b/i;

/**
 * Planning / preparation verbs want a RECOMMENDATION, not an action:
 * "prepare a campaign", "draft a plan", "what should I plan?". Only consulted
 * when no hard instruction is present, so "change the plan's budget to X"
 * still routes as ACTION and past-tense "created" statements stay facts.
 */
const PLAN_VERBS =
  "prepare|plan|propose|draft|recommend|suggest|outline|brainstorm|strategize|blueprint|present";
const PLAN_SIGNALS = new RegExp(`\\b(?:${PLAN_VERBS})\\b`, "i");

/**
 * Uncertainty content words. Consulted ONLY when a hard instruction already
 * exists, so a hedge demotes it ("change it, maybe" -> AMBIGUOUS) but a
 * request-opener modal ("can/could you change…") is never mistaken for one.
 */
const HEDGE =
  /\b(?:maybe|perhaps|possibly|probably|ideally|hoping|hopefully|not\s+sure|what\s+if|i\s+guess|thinking\s+of|thinking\s+about|considering|contemplating|if\s+it'?s\s+not\s+too\s+much)\b/i;

/**
 * Informational openers — a question or an explanation request. Reuses the
 * shape of `work-request-detector.ts`'s INFORMATION_SIGNALS. A message with
 * one of these and no hard instruction is answered, not executed.
 */
const QUESTION_SIGNALS =
  /^\s*(?:what|why|how|when|where|who|which|should\s+i|shall\s+i|can\s+i|could\s+i|is\s+it|explain|define|describe|tell\s+me|kya|kaise|kyun|kab|kahan|kaun|samjhao|batao)\b|\b(?:what\s+is|what\s+are|how\s+much|how\s+many|kya\s+ha[ie])\b/i;

/**
 * Declarative fact: a subject ("my project budget", "the campaign") followed
 * within a short window by a copula / ownership / naming verb, or a bare
 * first-person preference statement ("I prefer concise reports").
 *
 * "My Meta campaign has a monthly budget of ₹50,000" is the exact shape of the
 * observed unintended write. It is a fact, and only a fact.
 */
const DECLARATIVE_FACT =
  /\b(?:my|our|its|their|his|her|the|this|that|it|project|account|campaign|company|test)\b.{0,60}\b(?:is|are|was|were|has|have|had|named|called|stands?\s+at|sits?\s+at|is\s+set|is\s+set\s+to|hai)\b|\bi\s+(?:prefer|like|would\s+like)\b/i;

/**
 * Something a write tool can act on — the subject of a write. Used twice:
 * once to prove a hard instruction HAS a target (ACTION), and once to decide
 * that an instruction-less message is ABOUT an entity (AMBIGUOUS) rather
 * than irrelevant (INFO).
 */
const WRITABLE_ENTITY =
  /\b(?:campaign|campaigns|ad\s+set|adsets?|ad|ads|budget|spend|daily\s+budget|monthly\s+budget|annual\s+budget|ad\s+account|account|page|lead\s+form|audience|targeting|creative|name|status|schedule|objective|bidding|bid|placement|copy|image|video|post|comment|message|template|email|mail|document|doc|file|folder|sheet|report|event|meeting|calendar|contact|customer|client|recipient|list|segment|tag|workflow|trigger|sync|cron|automation|task|project|integration|connection|credential|google|meta|facebook|instagram|whatsapp|gmail|n8n)\b/i;

/**
 * A target for the write: the named entity ("Create a campaign named Test"),
 * a pronoun standing in for one, a concrete value ("₹50,000", "to 50k/day"),
 * or a prepositional object ("deploy to prod", "send a draft for the
 * client"). A command with none of these has no object and must be asked
 * about.
 */
const HAS_TARGET = new RegExp(
  `${WRITABLE_ENTITY.source}` +
    `|\\b(?:it|this|that|them|these|those|things?)\\b` +
    `|\\d` +
    `|(?:₹|rs\\.?|inr|usd|eur|gbp|[$€£])` +
    `|\\b(?:to|for|on|into|at|from|under)\\s+(?:[a-z][a-z0-9_-]*(?:\\s+[a-z0-9_-]+){0,2})\\b`,
  "i"
);

export interface WriteIntentOptions {
  /**
   * The tool the model proposed. It never loosens a verdict. It only narrows
   * the one new path: a clause counts for this tool only when it is about the
   * tool's subject ("task" for `task.create`), so one instruction in a message
   * does not authorize every other write the model happens to propose.
   */
  toolId?: string;
}

/** Clause boundaries: sentence punctuation, line breaks, commas and the usual conjunctions. */
const CLAUSE_BOUNDARY = /[.!?;]\s+|\r?\n+|,\s*|\s+(?:and|then|also|plus|aur|phir|fir)\s+/i;

function splitClauses(text: string): string[] {
  return text
    .split(CLAUSE_BOUNDARY)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
}

const ACTION_VERB_SET: ReadonlySet<string> = new Set(ACTION_VERBS.split("|"));
/** Words in a tool id that name a platform, not a subject. */
const PLATFORM_WORDS: ReadonlySet<string> = new Set(["meta", "google"]);

/** The subject words of a tool id: `task.updateStatus` -> task, status. Verbs and platforms are not subjects. */
function toolSubjects(toolId: string): string[] {
  return toolId
    .replace(/([a-z0-9])([A-Z])/g, "$1.$2")
    .split(/[._-]+/)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length > 1 && !ACTION_VERB_SET.has(word) && !PLATFORM_WORDS.has(word));
}

const mentions = (text: string, word: string): boolean => new RegExp(`\\b${word}s?\\b`, "i").test(text);
const PRONOUN_TARGET = /\b(?:it|this|that|them|these|those)\b/i;

/**
 * An instruction the "show/tell me" framing did not govern: some clause that is
 * not itself so framed is a hard instruction with a target, and nothing in the
 * unframed text hedges it. With a tool named, that clause must be about the
 * tool — by its subject word, or by a bare pronoun ("mark it completed") when
 * the message names the subject somewhere.
 */
function hasIndependentInstruction(message: string, toolId?: string): boolean {
  const clauses = splitClauses(message);
  const unframed = clauses.filter((clause) => !INFO_FRAMING_ME.test(clause));
  // Nothing was framed (the phrase straddles a separator), or nothing is left.
  if (unframed.length === 0 || unframed.length === clauses.length) return false;
  if (HEDGE.test(unframed.join(". "))) return false;

  const subjects = toolId ? toolSubjects(toolId) : null;
  if (subjects !== null && subjects.length === 0) return false;

  return unframed.some((clause) => {
    const instructs =
      WRITE_IMPERATIVE.test(clause) ||
      HINGLISH_IMPERATIVE.test(clause) ||
      (REQUEST_OPENER.test(clause) && ACTION_VERB_ANYWHERE.test(clause));
    if (!instructs || !HAS_TARGET.test(clause)) return false;
    if (subjects === null) return true;
    if (subjects.some((word) => mentions(clause, word))) return true;
    return PRONOUN_TARGET.test(clause) && subjects.some((word) => mentions(message, word));
  });
}

/**
 * Classify whether a chat message instructs the given side-effecting action.
 *
 * `message` is the ORIGINAL user turn, verbatim — never the composed prompt
 * passed to the model and never a string the model generated. `options.toolId`
 * can only NARROW the one clause-scoped path (see `WriteIntentOptions`): it
 * never turns a refusal into an ACTION that the message alone would not allow.
 */
export function classifyWriteIntent(message: string, options: WriteIntentOptions = {}): WriteIntentVerdict {
  const trimmed = message.trim();
  if (trimmed.length === 0) return { verdict: "INFO", reason: "irrelevant" };

  const imperative = WRITE_IMPERATIVE.test(trimmed);
  const hinglish = HINGLISH_IMPERATIVE.test(trimmed);
  const requested =
    REQUEST_OPENER.test(trimmed) && ACTION_VERB_ANYWHERE.test(trimmed);
  const hasStrongAction =
    imperative || hinglish || requested || TASK_LIFECYCLE_ORDER.test(trimmed) || ACCESS_ORDER.test(trimmed) || ACCESS_ASK.test(trimmed);

  // Confirmations — "yes", "haan kar do", "go ahead", "please do", "sure" —
  // are consent to an action the assistant already proposed. Same signal
  // `intent-detector.ts` trusts for pending actions, checked FIRST so a
  // consent that also reads as a bare imperative ("haan kar do") stays an
  // authorization and is not demoted to "underspecified".
  for (const pattern of CONFIRM_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { verdict: "ACTION" };
    }
  }

  // Information-request framings beat a coincidental verb: the user asked to
  // be TOLD about something ("tell me about the campaign", "how do I change
  // the budget?", "do you know…"). Answer, do not act.
  //
  // Only the "show/tell me" kind is scoped to its own clause. When the message
  // ALSO carries an independent, unframed, unhedged instruction with a target —
  // and, where the caller names the tool, one that is about that tool — the
  // instruction stands and only the framed clause is a question. Every other
  // veto (a hedge, "how to…", a missing target) still applies to the whole.
  if (INFO_FRAMING.test(trimmed)) {
    if (!INFO_FRAMING_OTHER.test(trimmed) && hasIndependentInstruction(trimmed, options.toolId)) {
      return { verdict: "ACTION" };
    }
    return { verdict: "INFO", reason: "question" };
  }

  // A hard instruction exists: this is a command-shaped turn. The only
  // remaining questions are whether it is hedged and whether it names a
  // target. Neither resolves to ACTION silently.
  if (hasStrongAction) {
    if (HEDGE.test(trimmed)) {
      return { verdict: "AMBIGUOUS", reason: "hedged" };
    }
    if (!HAS_TARGET.test(trimmed)) {
      return { verdict: "AMBIGUOUS", reason: "underspecified" };
    }
    return { verdict: "ACTION" };
  }

  // No hard instruction. Planning and question turns are answered, facts are
  // acknowledged, entity-adjacent musings are asked about.
  if (PLAN_SIGNALS.test(trimmed)) {
    return { verdict: "INFO", reason: "planning" };
  }

  if (QUESTION_SIGNALS.test(trimmed) || trimmed.endsWith("?")) {
    return { verdict: "INFO", reason: "question" };
  }

  if (DECLARATIVE_FACT.test(trimmed)) {
    return { verdict: "INFO", reason: "declarative" };
  }

  if (WRITABLE_ENTITY.test(trimmed) || /\d/.test(trimmed)) {
    // "The campaign budget should be ₹50,000" — a value and a wish, no
    // command. Relevant but uncommitted: ask rather than act.
    return { verdict: "AMBIGUOUS", reason: "relevant" };
  }

  return { verdict: "INFO", reason: "irrelevant" };
}