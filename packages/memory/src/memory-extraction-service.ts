import type {
  IAIProvider,
  IMemoryStore,
  IEmbeddingProvider,
  MemoryCandidate,
  MemoryExtractionRequest,
  MemoryExtractionResult,
  ExtractionMessage,
  IMemoryExtractor,
  MemoryType,
  MemoryRecord,
  LearningDecision,
  LearningEvidence,
  LearningEvidenceKind,
  LearningProvenance,
  MemoryLearningControl,
  LearningValidationResult,
  ProvenanceCitation,
  ProvenanceSource,
  MemoryCorrectionOutcome,
  MemoryExactScope,
} from "@jarvis/core";
import {
  ExtractionResultSchema,
  JarvisError,
  LEARNING_RULES,
  MEMORY_CORRECTION_MAX_LENGTH,
  MEMORY_DEDUP_THRESHOLDS,
  decideLearningCandidate,
  hasNegationConflict,
  isLearningBlocked,
  isLearningEvidence,
  isLearningValidationResult,
  resolveLearningEvidence,
  resolveUserProvenance,
  validateLearningCandidate,
  statedUserName,
} from "@jarvis/core";
import { validateEmbeddingBatch } from "./embedding/embedding-validator.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface MemoryExtractionServiceConfig {
  aiProvider: IAIProvider;
  store: IMemoryStore;
  embeddingProvider: IEmbeddingProvider;
  embeddingModel?: string;
  extractionModel?: string;
  deduplicationThreshold?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  expiryDays?: number;
  /**
   * S7.2 L5 — the user's own learning controls: a pause, and the messages
   * they said not to learn from. Absent: learning is exactly as before.
   */
  learningControl?: { get(userId: string): Promise<MemoryLearningControl> };
}

// ---------------------------------------------------------------------------
// Deterministic Pre-Filter — secrets and low-value transient content
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:api[_-]?key|apikey)\s*[:=]\s*\S+/i,
  /\bsk[_-][a-zA-Z0-9]{20,}/,
  /\b(?:password|passwd|pwd)\s*[:=]\s*\S+/i,
  /\b(?:secret|token|credential)\s*[:=]\s*\S+/i,
  /\bbearer\s+[a-zA-Z0-9._-]{20,}/i,
  /-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----/,
  /\b(?:jwt|refresh[_-]?token)\s*[:=]\s*\S+/i,
  /\b(?:DATABASE_URL|DB_PASSWORD|DB_PASS)\s*[:=]\s*\S+/i,
  /\bghp_[a-zA-Z0-9]{36,}/,
  /\bsk_live_[a-zA-Z0-9]{20,}/,
  /\bsk_test_[a-zA-Z0-9]{20,}/,
];

const TRANSIENT_PATTERNS: RegExp[] = [
  /^(?:hi|hello|hey|yo|sup|ok|okay|yes|no|yeah|nah|sure|cool|nice|great|awesome|thanks|thank you|bye|goodbye|see you|good morning|good afternoon|good evening|good night)[!.?]*$/i,
  /^(?:yes|no|ok|okay|sure|yep|nope|y|n)[!.?]*$/i,
  /\b(?:what(?:'s| is) the (?:time|date|weather))\b/i,
  /\b(?:i (?:am|'m) (?:fine|good|ok|busy))\b/i,
  /\b(?:how are you|how's it going|what's up)\b/i,
];

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((p) => p.test(text));
}

function isTransient(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3) return true;
  return TRANSIENT_PATTERNS.some((p) => p.test(trimmed));
}

function characterOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/));
  const wordsB = new Set(b.toLowerCase().split(/\s+/));
  let overlap = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) overlap++;
  }
  const maxLen = Math.max(wordsA.size, wordsB.size);
  return maxLen === 0 ? 0 : overlap / maxLen;
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

// S7.2 L1c — only a known decision with a known rule is a verdict.
const LEARNING_DECISIONS: ReadonlySet<unknown> = new Set(["REJECT", "NOT_A_CANDIDATE", "ACCEPT", "UNDECIDED"]);
const LEARNING_RULE_SET: ReadonlySet<unknown> = new Set(LEARNING_RULES);

function validLearningVerdict(value: unknown): LearningDecision | null {
  if (typeof value !== "object" || value === null) return null;
  const { decision, rule } = value as Record<string, unknown>;
  return LEARNING_DECISIONS.has(decision) && LEARNING_RULE_SET.has(rule) ? (value as LearningDecision) : null;
}

// S7.2 L2 — the turn's messages, labelled M1, M2, … for the model, with the
// speaker and ids the service knows. Only a USER message can carry the ids
// a memory points at; JARVIS's reply is labelled ASSISTANT and has none.
function labelSources(messages: ExtractionMessage[], conversationId: string | undefined): ProvenanceSource[] {
  return messages.map((m, i) =>
    m.role === "user"
      ? {
          ref: `M${i + 1}`,
          sourceType: "USER",
          statement: m.content,
          ...(conversationId ? { sourceConversationId: conversationId } : {}),
          ...(m.messageId ? { sourceMessageId: m.messageId } : {}),
          ...(m.traceId ? { sourceTraceId: m.traceId } : {}),
        }
      : { ref: `M${i + 1}`, sourceType: "ASSISTANT", statement: m.content },
  );
}

/** A candidate with USER provenance (L2), the citation that earned it, and the cited message's text. */
interface GroundedCandidate {
  candidate: MemoryCandidate;
  provenance: LearningProvenance;
  citation: ProvenanceCitation;
  userMessage: string | undefined;
  /** Its position among the model's validated candidates, for content-free events. */
  index: number;
  /** S7.2 L4 — set by L3 on a VALID candidate: a direct statement or an explicit endorsement. */
  evidenceKind?: LearningEvidenceKind;
}

/** One dedup outcome, before anything is written. */
type DedupPlan =
  | { kind: "new"; candidate: EvidencedCandidate; embedding: number[]; index: number }
  | { kind: "corroborate"; candidate: EvidencedCandidate; existing: MemoryRecord }
  | { kind: "revise"; candidate: EvidencedCandidate; existing: MemoryRecord; embedding: number[]; index: number };

/** A candidate on its way to the dedup step, with the evidence kind L3 gave it. */
type EvidencedCandidate = MemoryCandidate & { evidenceKind?: LearningEvidenceKind };

/** What L4 decided for one dedup outcome. */
interface EvidenceOutcome {
  evidence: LearningEvidence;
  confidence: number;
  changed: boolean;
  refreshExpiry: boolean;
}

/** A well-formed accepted result from the L4 contract, or null. */
function evidenceOutcome(value: unknown): EvidenceOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const ok =
    r.accepted === true &&
    isLearningEvidence(r.evidence) &&
    typeof r.confidence === "number" &&
    r.confidence >= 0 &&
    r.confidence <= 0.95 &&
    typeof r.changed === "boolean" &&
    typeof r.refreshExpiry === "boolean";
  return ok ? (r as unknown as EvidenceOutcome) : null;
}

function isoOf(date: unknown): string | undefined {
  return date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Phase 14 — one confirmed correction, as the composition root hands it over. */
export interface MemoryCorrectionRequest {
  userId: string;
  /** The memory to change, and the version (`changedAt`) the user was shown. */
  memoryId: string;
  version: string;
  /** The new value: the user's own words, verbatim. */
  statement: string;
  /** The saved USER message the statement is part of, and its own ids. */
  userMessage: string;
  conversationId: string;
  messageId: string;
  traceId?: string;
}

/** Phase 14 — whether a statement may replace a memory, and the provenance it would carry. */
export type MemoryCorrectionCheck = { ok: true; provenance: LearningProvenance } | { ok: false; reason: string };

// S7.2 L3 — results that mean the validator was handed a broken input. L2
// makes them impossible, so they are treated as a failure, not a rejection.
const VALIDATION_FAILURE_RULES: ReadonlySet<string> = new Set(["MALFORMED_INPUT", "PROVENANCE_MISSING"]);

/**
 * "mera naam सिरीष है" — the model may write the name in another script or
 * spelling, which L3 rightly refuses as words the user never used. When the
 * cited message states only the user's name, a claim about the name is written
 * from the message itself. L3 still judges it.
 */
function inUsersOwnName(candidate: MemoryCandidate, userMessage: string | undefined): MemoryCandidate {
  const name = userMessage === undefined ? null : statedUserName(userMessage);
  if (name === null || !/\bna+me?\b|नाम/i.test(candidate.content)) return candidate;
  return { ...candidate, content: `User's name is ${name}`, summary: undefined };
}

/** The model's citation fields for one raw candidate, still untrusted. */
function citationOf(raw: unknown): ProvenanceCitation {
  if (typeof raw !== "object" || raw === null) return {};
  const { source, evidence } = raw as Record<string, unknown>;
  return { source, evidence };
}

// ---------------------------------------------------------------------------
// S7 Step 8 — embedding failure policy: DROP + STRUCTURED EVENT.
//
// A memory is stored only with a valid, storable embedding, because a memory
// without one can never be recalled — and would still block later
// restatements of the same fact through the text-overlap dedup. When no such
// embedding can be had, the candidate is dropped and `memory_embedding_failed`
// is logged. There is no retry queue and no re-embedding state.
// ---------------------------------------------------------------------------

interface EmbeddingFailure {
  stage: "embed" | "validate" | "persist";
  reason: "provider_error" | "invalid_response" | "invalid_vector" | "storage_rejected";
  problem?: "dimensions" | "non_finite" | "empty_or_malformed";
  operation?: "create" | "merge";
  candidateIndex?: number;
  candidateCount: number;
  error?: unknown;
}

/** Why a vector was rejected — a category, never the values themselves. */
function vectorProblem(
  vector: unknown,
  dimensions: number,
): "dimensions" | "non_finite" | "empty_or_malformed" {
  if (!Array.isArray(vector) || vector.length === 0) return "empty_or_malformed";
  if (vector.length !== dimensions) return "dimensions";
  if (vector.some((value) => typeof value !== "number" || !Number.isFinite(value))) return "non_finite";
  return "empty_or_malformed";
}

/** An error's machine code, only when it looks like one. Never the message. */
function safeErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/** The store refused the vector itself (its write has rolled back). */
function isEmbeddingStorageFailure(error: unknown): boolean {
  return error instanceof JarvisError && error.code === "MEMORY_EMBEDDING_FAILED";
}

// ---------------------------------------------------------------------------
// Extraction Prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are a memory extraction assistant. Your task is to analyze a conversation and extract durable, user-relevant information that should be stored for future interactions.

EXTRACTION RULES:
1. Extract ONLY explicit user statements or clearly stated facts, preferences, goals, projects, decisions, or workflows.
2. Do NOT invent or infer information not directly stated by the user.
3. Do NOT store secrets, passwords, API keys, tokens, credentials, or any sensitive authentication data.
4. Do NOT store transient, ephemeral, or one-time information (greetings, acknowledgments, weather, time).
5. Prefer explicit user statements over implied information.
6. If nothing in the conversation is worth remembering, return an empty candidates array.
7. The user may write in Hindi or Hinglish (e.g. "mera naam Amit hai"). Extract from it as from English, write the content in English, and keep every name exactly as the user wrote it.

SOURCES:
- Each message is labelled with an id and its speaker, e.g. "[M1] USER:" or "[M2] ASSISTANT (context only, never a source):".
- A memory may come ONLY from a USER message: something the user stated, or something the user explicitly endorsed (e.g. "yes, make that my default").
- ASSISTANT messages are JARVIS's own replies. Use them only to understand what a USER message refers to; never extract a memory from something only the assistant said.
- For every candidate, "source" is the id of the USER message it comes from, and "evidence" is an exact quote copied word for word from that USER message.

MEMORY TYPES:
- FACT: Verifiable information (e.g., "User's name is John", "Company uses PostgreSQL")
- PREFERENCE: User preferences or opinions (e.g., "Prefers dark mode", "Likes Python over Java")
- GOAL: User goals or objectives (e.g., "Wants to launch product by Q3")
- PROJECT: Project information (e.g., "Building a SaaS app", "Working on Phase 4")
- DECISION: Decisions made (e.g., "Chose PostgreSQL over MongoDB")
- WORKFLOW: Process or workflow patterns (e.g., "Deploys to staging first, then prod")

IMPORTANCE (0.0-1.0):
- 0.9-1.0: Critical长期 information (name, key goals, major decisions)
- 0.7-0.8: Important preferences, project details, regular workflows
- 0.5-0.6: Nice-to-have facts, minor preferences
- 0.0-0.4: Low value (avoid storing these)

CONFIDENCE (0.0-1.0):
- 1.0: Explicitly stated by the user
- 0.8-0.9: Strongly implied by context
- 0.5-0.7: Reasonably inferred
- Below 0.5: Uncertain (avoid storing these)

OUTPUT FORMAT: Return a valid JSON object with a "candidates" array. Each candidate has: type, content, importance, confidence, source, evidence, and optional summary.
If nothing is worth remembering, return {"candidates": []}.`;

/**
 * S7.2 L2 — the model sees each message's label and speaker, never an id.
 * JARVIS's reply is marked as context so it is never taken as a source.
 */
function buildExtractionMessages(
  sources: ProvenanceSource[],
): { role: "system" | "user" | "assistant"; content: string }[] {
  const conversation = sources
    .map((s) =>
      s.sourceType === "USER"
        ? `[${s.ref}] USER: ${s.statement}`
        : `[${s.ref}] ASSISTANT (context only, never a source): ${s.statement}`,
    )
    .join("\n");

  return [
    { role: "system" as const, content: SYSTEM_PROMPT },
    {
      role: "user" as const,
      content: `Analyze this conversation and extract durable memories:\n\n${conversation}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// MemoryExtractionService
// ---------------------------------------------------------------------------

export class MemoryExtractionService implements IMemoryExtractor {
  readonly id = "memory-extraction";
  readonly name = "Memory Extraction Service";

  private aiProvider: IAIProvider;
  private store: IMemoryStore;
  private embeddingProvider: IEmbeddingProvider;
  private embeddingModel: string;
  private extractionModel: string;
  private deduplicationThreshold: number;
  private maxRetries: number;
  private retryDelayMs: number;
  private expiryDays: number;
  private learningControl: MemoryExtractionServiceConfig["learningControl"];

  constructor(config: MemoryExtractionServiceConfig) {
    this.aiProvider = config.aiProvider;
    this.store = config.store;
    this.embeddingProvider = config.embeddingProvider;
    this.embeddingModel = config.embeddingModel ?? "text-embedding-3-small";
    this.extractionModel = config.extractionModel ?? config.aiProvider.defaultModel;
    this.deduplicationThreshold = config.deduplicationThreshold ?? MEMORY_DEDUP_THRESHOLDS.revise;
    this.maxRetries = config.maxRetries ?? 2;
    this.retryDelayMs = config.retryDelayMs ?? 1000;
    this.expiryDays = config.expiryDays ?? 90;
    this.learningControl = config.learningControl;
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  async extract(
    request: MemoryExtractionRequest,
  ): Promise<MemoryExtractionResult> {
    const start = Date.now();

    if (!request.userId) {
      throw new JarvisError("INVALID_REQUEST", "userId is required");
    }

    if (!request.messages || request.messages.length === 0) {
      return this.emptyResult(start);
    }

    const filteredMessages = this.preFilter(request.messages);
    if (filteredMessages.length === 0) return this.emptyResult(start);

    const hasUserMessage = filteredMessages.some((m) => m.role === "user");
    if (!hasUserMessage) return this.emptyResult(start);

    // S7.2 L5 — paused, or this message vetoed: not even the model reads it.
    const allowed = await this.learningAllowed(
      request.userId,
      filteredMessages.filter((m) => m.role === "user").map((m) => m.messageId),
    );
    if (!allowed || !allowed.some(Boolean)) return this.emptyResult(start);

    // S7.2 L1c — the learning gate. A turn the contract refuses never reaches
    // the model, so nothing from it can be stored.
    if (this.learningGateRefuses(filteredMessages)) return this.emptyResult(start);

    // S7.2 L2 — the turn as the service recorded it: each message's label,
    // speaker and ids. The model sees the labels; a candidate's citation is
    // resolved only against this record.
    const sources = labelSources(filteredMessages, request.conversationId);

    const rawCandidates = await this.extractFromLLM(sources);
    const validated = this.validateCandidates(rawCandidates);
    const grounded = this.groundInUserSources(validated, sources);

    // S7.2 L3 — only a candidate the user's own words support goes on. A
    // validator failure stops the whole turn here: nothing is embedded,
    // stored or updated.
    const supported = this.keepSupportedCandidates(grounded, validated.length);
    if (supported === null) return this.emptyResult(start);

    const expiresAt = request.expiryDays
      ? new Date(Date.now() + request.expiryDays * 86400000)
      : request.expiryDays === undefined
        ? new Date(Date.now() + this.expiryDays * 86400000)
        : undefined;

    // Phase 14 — the scope of everything this turn teaches: the project of
    // the conversation it was said in, as the server read it from the
    // conversation row. No model and no request body chooses it.
    const scope: MemoryExactScope = { projectId: request.projectId ?? null };

    const enriched = supported.map(({ candidate, provenance, evidenceKind }) => ({
      ...candidate,
      evidenceKind,
      sourceType: provenance.sourceType,
      sourceConversationId: provenance.sourceConversationId,
      sourceMessageId: provenance.sourceMessageId,
      ...(provenance.sourceTraceId ? { sourceTraceId: provenance.sourceTraceId } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      expiresAt,
    }));

    // S7.2 L4 — null: the evidence contract failed and nothing was written.
    const deduplicated = await this.deduplicateAndStore(enriched, request.userId, scope);
    if (!deduplicated) return this.emptyResult(start);
    const { accepted, duplicatesSkipped } = deduplicated;

    const created = accepted.filter(
      (c) => !c.metadata?.existingMemoryId,
    ).length;
    const updated = accepted.filter(
      (c) => c.metadata?.existingMemoryId,
    ).length;

    return {
      candidates: accepted,
      meta: {
        candidatesFound: rawCandidates.length,
        candidatesValidated: validated.length,
        candidatesFiltered: validated.length - enriched.length,
        duplicatesSkipped,
        memoriesCreated: created,
        memoriesUpdated: updated,
        processingTimeMs: Date.now() - start,
      },
    };
  }

  async processConversation(
    request: MemoryExtractionRequest,
  ): Promise<MemoryExtractionResult> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.extract(request);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if (error instanceof JarvisError) {
          if (
            error.code === "AUTHENTICATION_REQUIRED" ||
            error.code === "AUTHORIZATION_FAILED" ||
            error.code === "INVALID_REQUEST"
          ) {
            throw error;
          }
        }

        if (attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    throw new JarvisError(
      "MEMORY_EXTRACTION_FAILED",
      `Extraction failed after ${this.maxRetries + 1} attempts`,
      { lastError: lastError?.message },
    );
  }

  async isAvailable(): Promise<boolean> {
    const [aiOk, storeOk, embOk] = await Promise.all([
      this.aiProvider.isAvailable(),
      this.store.isAvailable(),
      this.embeddingProvider.isAvailable(),
    ]);
    return aiOk && storeOk && embOk;
  }

  // -----------------------------------------------------------------------
  // Pre-filter — deterministic, no LLM
  // -----------------------------------------------------------------------

  preFilter(messages: ExtractionMessage[]): ExtractionMessage[] {
    return messages.filter((m) => {
      if (m.role !== "user") return true;
      const text = m.content.trim();
      if (containsSecret(text)) return false;
      if (isTransient(text)) return false;
      return true;
    });
  }

  // -----------------------------------------------------------------------
  // S7.2 L1c — the learning gate
  // -----------------------------------------------------------------------

  /**
   * Classifies each of the user's own messages with the pure learning
   * contract, logs each verdict, and says whether the TURN must be refused.
   *
   * The statement is the user's message VERBATIM with statedBy "USER": never
   * JARVIS's reply, a model candidate, a paraphrase or a recalled memory. The
   * event carries the decision and the rule only: never text, ids or secrets.
   *
   * L1c-2 — the most serious verdict decides the turn:
   *   REJECT > NOT_A_CANDIDATE > PERMISSION_LANGUAGE > UNDECIDED > ACCEPT.
   * The first three refuse the turn; UNDECIDED and ACCEPT let the existing
   * pipeline run exactly as before. ACCEPT is eligibility, never a write.
   *
   * The gate FAILS CLOSED: if the contract throws or returns anything but a
   * known decision and rule, the whole turn is refused at once — no model
   * call, no write, no update — and the only log line is the content-free
   * { event: "memory_learning_decision_failed" }. The error itself is never
   * logged: it could carry the user's text.
   */
  private learningGateRefuses(messages: ExtractionMessage[]): boolean {
    let refused = false;
    for (const message of messages) {
      if (message.role !== "user") continue;
      let verdict: LearningDecision | null;
      try {
        verdict = validLearningVerdict(decideLearningCandidate({ statement: message.content, statedBy: "USER" }));
      } catch {
        verdict = null;
      }
      if (!verdict) {
        console.log(JSON.stringify({ event: "memory_learning_decision_failed" }));
        return true;
      }
      const { decision, rule } = verdict;
      console.log(JSON.stringify({ event: "memory_learning_decision", decision, rule }));
      if (decision === "REJECT" || decision === "NOT_A_CANDIDATE" || rule === "PERMISSION_LANGUAGE") refused = true;
    }
    return refused;
  }

  // -----------------------------------------------------------------------
  // LLM extraction
  // -----------------------------------------------------------------------

  private async extractFromLLM(
    sources: ProvenanceSource[],
  ): Promise<unknown[]> {
    const llmMessages = buildExtractionMessages(sources);

    const response = await this.aiProvider.complete({
      messages: llmMessages,
      model: this.extractionModel,
      temperature: 0.0,
      maxTokens: 2048,
    });

    const content = response.message.content;
    if (!content) return [];

    try {
      const parsed = JSON.parse(content);
      if (parsed && Array.isArray(parsed.candidates)) {
        return parsed.candidates;
      }
      return [];
    } catch {
      return [];
    }
  }

  // -----------------------------------------------------------------------
  // Schema validation
  // -----------------------------------------------------------------------

  private validateCandidates(raw: unknown[]): Array<{ candidate: MemoryCandidate; citation: ProvenanceCitation }> {
    const result = ExtractionResultSchema.safeParse({ candidates: raw });
    if (!result.success) {
      return [];
    }

    return result.data.candidates.map((c, i) => ({
      candidate: {
        type: c.type as MemoryType,
        content: c.content,
        summary: c.summary,
        importance: c.importance,
        confidence: c.confidence,
      },
      // S7.2 L2 — the model's claim about where the candidate came from, kept
      // untrusted until resolveUserProvenance checks it.
      citation: citationOf(raw[i]),
    }));
  }

  // -----------------------------------------------------------------------
  // S7.2 L2 — USER provenance
  // -----------------------------------------------------------------------

  /**
   * Keeps only the candidates whose citation resolves to a USER message of
   * this turn, with a quote that is really in it, and a message id to point
   * at. Every id comes from the service's record, never from the model.
   *
   * A candidate citing JARVIS's reply, citing nothing, or quoting words the
   * user never wrote is dropped on its own — a valid neighbour is kept — and
   * logged as a content-free `memory_candidate_provenance_rejected` event.
   */
  private groundInUserSources(
    validated: Array<{ candidate: MemoryCandidate; citation: ProvenanceCitation }>,
    sources: ProvenanceSource[],
  ): GroundedCandidate[] {
    const grounded: GroundedCandidate[] = [];
    validated.forEach(({ candidate, citation }, index) => {
      const resolution = resolveUserProvenance(citation, sources);
      if (resolution.accepted) {
        // The cited message itself, found with L2's own check: the one USER
        // message that the citation resolves to on its own.
        const cited = sources.find((s) => s.sourceType === "USER" && resolveUserProvenance(citation, [s]).accepted);
        grounded.push({
          candidate: inUsersOwnName(candidate, cited?.statement),
          provenance: resolution.provenance,
          citation,
          userMessage: cited?.statement,
          index,
        });
        return;
      }
      console.log(
        JSON.stringify({
          event: "memory_candidate_provenance_rejected",
          reason: resolution.reason,
          candidateIndex: index,
          candidateCount: validated.length,
        }),
      );
    });
    return grounded;
  }

  // -----------------------------------------------------------------------
  // S7.2 L3 — validation
  // -----------------------------------------------------------------------

  /**
   * Asks the L3 contract, candidate by candidate, whether the user's own
   * evidence establishes a durable memory. Only VALID with scope MEMORY goes
   * on to the existing write path. Everything else — HOLD, INVALID, and the
   * GOAL / TASK / PROJECT / DECISION / TEMPORARY scopes — is dropped on its
   * own (a VALID neighbour is kept) with a content-free
   * `memory_candidate_validation_rejected` event.
   *
   * FAILS CLOSED: if the contract throws, answers with anything but a
   * well-formed result (a known rule with its own decision, one of its
   * scopes, a category exactly when it is a direct statement), or reports
   * that it was given a malformed input or provenance (which L2 makes
   * impossible), the whole turn is refused — `null` — and only
   * `memory_learning_validation_failed` is logged. The error is never
   * logged: it could carry the user's words.
   */
  private keepSupportedCandidates(grounded: GroundedCandidate[], candidateCount: number): GroundedCandidate[] | null {
    const kept: GroundedCandidate[] = [];
    for (const item of grounded) {
      let result: LearningValidationResult | null;
      try {
        const answer: unknown = validateLearningCandidate({
          claim: item.candidate.content,
          evidence: item.citation.evidence as string,
          userMessage: item.userMessage as string,
          provenance: item.provenance,
        });
        result = isLearningValidationResult(answer) && !VALIDATION_FAILURE_RULES.has(answer.rule) ? answer : null;
      } catch {
        result = null;
      }
      if (!result) {
        console.log(JSON.stringify({ event: "memory_learning_validation_failed" }));
        return null;
      }
      if (result.decision === "VALID" && result.scope === "MEMORY") {
        kept.push({ ...item, evidenceKind: result.rule === "EXPLICIT_ENDORSEMENT" ? "ENDORSEMENT" : "DIRECT" });
        continue;
      }
      console.log(
        JSON.stringify({
          event: "memory_candidate_validation_rejected",
          decision: result.decision,
          rule: result.rule,
          scope: result.scope,
          candidateIndex: item.index,
          candidateCount,
        }),
      );
    }
    return kept;
  }

  // -----------------------------------------------------------------------
  // Deduplication + storage
  // -----------------------------------------------------------------------

  private async deduplicateAndStore(
    candidates: EvidencedCandidate[],
    userId: string,
    scope: MemoryExactScope = { projectId: null },
  ): Promise<{ accepted: MemoryCandidate[]; duplicatesSkipped: number } | null> {
    if (candidates.length === 0) {
      return { accepted: [], duplicatesSkipped: 0 };
    }

    const embeddings = await this.embedCandidates(candidates);
    const existingMemories = await this.fetchExistingMemories(userId, scope, embeddings);

    // S7 — plans in CANDIDATE ORDER. Each new memory carries its OWN
    // embedding (skipped or dropped candidates never shift another's vector),
    // and is only reported as accepted once it has actually been stored.
    const plans: DedupPlan[] = [];
    let duplicatesSkipped = 0;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const emb = embeddings[i];

      // S7 Step 8 — DROP: no valid embedding means the memory could never be
      // recalled, so it is not stored. embedCandidates() already logged why.
      if (!emb) {
        continue;
      }

      if (existingMemories.length === 0) {
        plans.push({ kind: "new", candidate, embedding: emb, index: i });
        continue;
      }

      let bestMatch: MemoryRecord | null = null;
      let bestScore = 0;
      let bestConflicts = false;

      for (const existing of existingMemories) {
        // S7.2 L4.1 — a statement and its negation are never duplicates, so a
        // conflicting memory takes no shortcut and can never corroborate; it
        // can still be the one a revision replaces.
        const conflicts = hasNegationConflict(candidate.content, existing.content);
        const textOverlap = characterOverlap(
          candidate.content,
          existing.content,
        );

        if (textOverlap > 0.85 && !conflicts) {
          bestMatch = existing;
          bestScore = 1.0;
          bestConflicts = false;
          break;
        }

        if (existing.metadata?.embedding) {
          const existingEmb = existing.metadata.embedding as number[];
          const score = cosineSimilarity(emb, existingEmb);
          if (score > bestScore) {
            bestScore = score;
            bestMatch = existing;
            bestConflicts = conflicts;
          }
        }
      }

      // S7.2 L4 — a duplicate is no longer just skipped: it corroborates.
      if (bestScore >= MEMORY_DEDUP_THRESHOLDS.corroborate && bestMatch && !bestConflicts) {
        duplicatesSkipped++;
        plans.push({ kind: "corroborate", candidate, existing: bestMatch });
        continue;
      }

      if (bestScore >= this.deduplicationThreshold && bestMatch) {
        plans.push({ kind: "revise", candidate, existing: bestMatch, embedding: emb, index: i });
        continue;
      }

      plans.push({ kind: "new", candidate, embedding: emb, index: i });
    }

    // S7.2 L4 — the evidence of every plan, before anything is written.
    const evidence = this.evidenceFor(plans);
    if (!evidence) return null;

    // S7.2 L5 — the user's controls, read AGAIN just before anything is
    // written: a pause or a "forget that" that arrived while the model was
    // extracting still stops it. A blocked plan writes nothing at all.
    const allowed = await this.learningAllowed(userId, plans.map((p) => p.candidate.sourceMessageId));
    if (!allowed || !allowed.some(Boolean)) return null;
    duplicatesSkipped -= plans.filter((plan, p) => !allowed[p] && plan.kind === "corroborate").length;

    const outcomes: Array<
      | { kind: "merged"; candidate: MemoryCandidate; memoryId: string }
      | { kind: "new"; candidate: MemoryCandidate; embedding: number[]; index: number; l4: EvidenceOutcome; modelConfidence: number }
    > = [];

    for (let p = 0; p < plans.length; p++) {
      if (!allowed[p]) continue;
      const plan = plans[p]!;
      const l4 = evidence[p]!;
      // L4 — the stored confidence is derived from evidence, never the model's number.
      const candidate: MemoryCandidate = { ...plan.candidate, confidence: l4.confidence };
      const expiresAt = l4.refreshExpiry ? plan.candidate.expiresAt : undefined;

      if (plan.kind === "new") {
        outcomes.push({ kind: "new", candidate, embedding: plan.embedding, index: plan.index, l4, modelConfidence: plan.candidate.confidence });
        continue;
      }

      // A message already counted — a retry, a replay — writes nothing.
      if (!l4.changed) {
        if (plan.kind === "revise") duplicatesSkipped++;
        continue;
      }

      if (plan.kind === "corroborate") {
        // Evidence, confidence and expiry only: content, vector, type and
        // provenance stay as they are.
        await this.store.update({
          userId,
          memoryId: plan.existing.id,
          confidence: l4.confidence,
          metadata: {
            ...plan.existing.metadata,
            evidence: l4.evidence,
            // A pre-L4 memory's confidence was the model's number: kept, not lost.
            modelConfidence: plan.existing.metadata?.modelConfidence ?? plan.existing.confidence,
          },
          ...(expiresAt ? { expiresAt } : {}),
        });
        continue;
      }

      let merged: MemoryRecord;
      try {
        merged = await this.mergeMemory(candidate, plan.existing, userId, plan.embedding, {
          evidence: l4.evidence,
          modelConfidence: plan.candidate.confidence,
          expiresAt,
        });
      } catch (error) {
        // The merge's vector could not be stored: its transaction rolled
        // back, so the existing memory is unchanged. Drop this candidate.
        if (!isEmbeddingStorageFailure(error)) throw error;
        this.reportEmbeddingFailure({
          stage: "persist",
          reason: "storage_rejected",
          operation: "merge",
          candidateIndex: plan.index,
          candidateCount: candidates.length,
          error,
        });
        continue;
      }
      outcomes.push({ kind: "merged", candidate, memoryId: merged.id });
    }

    const stored = await this.storeMemories(
      outcomes.flatMap((o) => (o.kind === "new" ? [o] : [])),
      userId,
      candidates.length,
    );

    const accepted: MemoryCandidate[] = [];
    for (const outcome of outcomes) {
      if (outcome.kind === "merged") {
        accepted.push({ ...outcome.candidate, metadata: { existingMemoryId: outcome.memoryId } });
      } else if (stored.has(outcome.index)) {
        accepted.push(outcome.candidate);
      }
    }

    return { accepted, duplicatesSkipped };
  }

  // -----------------------------------------------------------------------
  // S7.2 L5 — the user's learning controls
  // -----------------------------------------------------------------------

  /**
   * Which of these source messages may still be learned from: none while the
   * user has paused learning, never one they vetoed. Separate from the L1c
   * per-turn veto, which is unchanged.
   *
   * FAILS CLOSED: controls that cannot be read allow nothing, and only
   * `memory_learning_control_failed` is logged.
   */
  private async learningAllowed(userId: string, sourceMessageIds: Array<string | undefined>): Promise<boolean[] | null> {
    if (!this.learningControl) return sourceMessageIds.map(() => true);

    let control: MemoryLearningControl;
    try {
      control = await this.learningControl.get(userId);
    } catch {
      console.log(JSON.stringify({ event: "memory_learning_control_failed" }));
      return null;
    }

    const allowed = sourceMessageIds.map((id) => !isLearningBlocked(control, id));
    const blocked = allowed.filter((a) => !a).length;
    if (blocked > 0) {
      console.log(JSON.stringify({ event: "memory_learning_blocked", reason: control.learningPaused ? "PAUSED" : "VETOED", candidates: blocked }));
    }
    return allowed;
  }

  // -----------------------------------------------------------------------
  // S7.2 L4 — evidence
  // -----------------------------------------------------------------------

  /**
   * The L4 evidence of every dedup plan, computed before anything is
   * written. The source is always the candidate's L2 USER provenance — its
   * saved message, conversation and trace — never JARVIS, S5 or S6.
   *
   * Within a turn, a memory's evidence carries forward from one plan to the
   * next, so a second candidate from the same message is a replay, not new
   * evidence.
   *
   * FAILS CLOSED: if the contract throws, refuses, or answers with anything
   * but well-formed evidence and a confidence in [0, 0.95], the whole turn
   * writes nothing and only `memory_learning_evidence_failed` is logged.
   */
  private evidenceFor(plans: DedupPlan[]): EvidenceOutcome[] | null {
    const occurredAt = new Date().toISOString();
    const carried = new Map<string, LearningEvidence>();
    const outcomes: EvidenceOutcome[] = [];

    for (const plan of plans) {
      const existing = plan.kind === "new" ? null : plan.existing;
      let outcome: EvidenceOutcome | null;
      try {
        outcome = evidenceOutcome(
          resolveLearningEvidence(
            {
              kind: plan.kind === "new" ? "NEW" : plan.kind === "corroborate" ? "CORROBORATE" : "REVISE",
              evidenceKind: plan.candidate.evidenceKind as LearningEvidenceKind,
              sourceMessageId: plan.candidate.sourceMessageId as string,
              conversationId: plan.candidate.sourceConversationId as string,
              ...(plan.candidate.sourceTraceId ? { traceId: plan.candidate.sourceTraceId } : {}),
              occurredAt,
            },
            existing ? (carried.get(existing.id) ?? existing.metadata?.evidence) : undefined,
            existing
              ? {
                  memorySource: {
                    messageId: existing.sourceMessageId,
                    conversationId: existing.sourceConversationId,
                    createdAt: isoOf(existing.createdAt),
                  },
                }
              : {},
          ),
        );
      } catch {
        outcome = null;
      }
      if (!outcome) {
        console.log(JSON.stringify({ event: "memory_learning_evidence_failed" }));
        return null;
      }
      if (existing) carried.set(existing.id, outcome.evidence);
      outcomes.push(outcome);
    }
    return outcomes;
  }

  // -----------------------------------------------------------------------
  // Embedding helpers
  // -----------------------------------------------------------------------

  /**
   * One validated embedding per candidate, or null where none could be had.
   *
   * S7 Step 8 — failures are handled PER CANDIDATE: one bad vector drops only
   * its own candidate, never a valid neighbour. Every failure is logged as
   * memory_embedding_failed; a null is never stored (see deduplicateAndStore).
   */
  private async embedCandidates(
    candidates: MemoryCandidate[],
  ): Promise<(number[] | null)[]> {
    const texts = candidates.map((c) => c.content);
    const none = () => candidates.map(() => null);

    let response: { embeddings?: unknown };
    try {
      response = await this.embeddingProvider.embed({
        input: texts,
        model: this.embeddingModel,
      });
    } catch (error) {
      this.reportEmbeddingFailure({
        stage: "embed",
        reason: "provider_error",
        candidateCount: texts.length,
        error,
      });
      return none();
    }

    const vectors = response?.embeddings;
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
      this.reportEmbeddingFailure({
        stage: "embed",
        reason: "invalid_response",
        candidateCount: texts.length,
      });
      return none();
    }

    const dimensions = this.embeddingProvider.dimensions;
    return vectors.map((vector: unknown, index) => {
      try {
        // The same strict check document ingestion uses (a non-empty array of
        // finite numbers of the provider's declared size), applied per
        // vector. The store additionally enforces the column's own size.
        return validateEmbeddingBatch([vector], 1, dimensions, {
          stage: "memory_extraction",
          position: index,
        })[0]!;
      } catch {
        this.reportEmbeddingFailure({
          stage: "validate",
          reason: "invalid_vector",
          problem: vectorProblem(vector, dimensions),
          candidateIndex: index,
          candidateCount: texts.length,
        });
        return null;
      }
    });
  }

  /**
   * Logs one embedding failure. Only structured, non-identifying fields:
   * never the memory text, the conversation, the vector, the user, or the
   * provider's or database's own error message.
   */
  private reportEmbeddingFailure(failure: EmbeddingFailure): void {
    const errorName =
      failure.error === undefined
        ? undefined
        : failure.error instanceof Error
          ? failure.error.name
          : typeof failure.error;
    const errorCode = safeErrorCode(failure.error);
    console.log(JSON.stringify({
      level: "warn",
      event: "memory_embedding_failed",
      stage: failure.stage,
      reason: failure.reason,
      ...(failure.problem ? { problem: failure.problem } : {}),
      ...(failure.operation ? { operation: failure.operation } : {}),
      ...(failure.candidateIndex !== undefined ? { candidateIndex: failure.candidateIndex } : {}),
      candidateCount: failure.candidateCount,
      embeddingModel: this.embeddingModel,
      ...(errorName ? { errorName } : {}),
      ...(errorCode ? { errorCode } : {}),
      action: "dropped",
    }));
  }

  // -----------------------------------------------------------------------
  // Fetch existing memories for dedup
  // -----------------------------------------------------------------------

  /**
   * The memories a candidate is compared with.
   *
   * Phase 14 — ONE SCOPE. A statement made in a project is compared with that
   * project's memories only, and a personal one with personal memories only,
   * so a statement can never corroborate — or, worse, overwrite — a memory of
   * another scope.
   *
   * Phase 14 — NOT ONLY THE NEWEST 100. The newest 100 were all dedup ever
   * saw, so restating an older memory created a second copy of it. Each
   * candidate's nearest stored neighbours (at or above the merge threshold,
   * ten at most) are now added by vector search, however old they are. The
   * read stays bounded: 100 rows plus ten per candidate. If the vector search
   * is unavailable the newest 100 are used alone, exactly as before.
   */
  private async fetchExistingMemories(
    userId: string,
    scope: MemoryExactScope = { projectId: null },
    embeddings: ReadonlyArray<number[] | null> = [],
  ): Promise<MemoryRecord[]> {
    const result = await this.store.list({
      userId,
      limit: 100,
      includeExpired: false,
      scope: scope.projectId ? { kind: "PROJECT", projectId: scope.projectId } : { kind: "PERSONAL" },
    });

    const byId = new Map(result.memories.map((memory) => [memory.id, memory]));
    for (const embedding of embeddings) {
      if (!embedding) continue;
      let neighbours: MemoryRecord[];
      try {
        neighbours = await this.store.findSimilar(userId, embedding, this.deduplicationThreshold, 10, scope);
      } catch {
        neighbours = [];
      }
      for (const neighbour of neighbours ?? []) {
        if (!byId.has(neighbour.id)) byId.set(neighbour.id, neighbour);
      }
    }
    return [...byId.values()];
  }

  // -----------------------------------------------------------------------
  // Merge existing memory
  // -----------------------------------------------------------------------

  private async mergeMemory(
    candidate: MemoryCandidate,
    existing: MemoryRecord,
    userId: string,
    embedding: number[],
    l4: { evidence: LearningEvidence; modelConfidence: number; expiresAt?: Date },
  ): Promise<MemoryRecord> {
    const updatedImportance = Math.min(
      1.0,
      Math.max(existing.importance, candidate.importance),
    );

    const metadata: Record<string, unknown> = {
      ...existing.metadata,
      embedding,
      lastMergedAt: new Date().toISOString(),
      mergeCount: ((existing.metadata?.mergeCount as number) ?? 0) + 1,
      // S7.2 L4 — a revision: evidence restarts with this statement.
      evidence: l4.evidence,
      modelConfidence: l4.modelConfidence,
    };
    // S7.2 L2 — the merged memory's provenance is the candidate's, trace
    // included: never the new message beside the earlier message's trace.
    if (candidate.sourceTraceId) metadata.sourceTraceId = candidate.sourceTraceId;
    else delete metadata.sourceTraceId;

    return this.store.update({
      userId,
      memoryId: existing.id,
      content: candidate.content,
      summary: candidate.summary ?? existing.summary,
      importance: updatedImportance,
      // S7.2 L4 — derived from the new evidence; the old confidence is never inherited.
      confidence: candidate.confidence,
      metadata,
      sourceType: candidate.sourceType ?? existing.sourceType,
      sourceConversationId:
        candidate.sourceConversationId ?? existing.sourceConversationId,
      sourceMessageId:
        candidate.sourceMessageId ?? existing.sourceMessageId,
      // S7 — the merged content's embedding: the store replaces the vector in
      // the same transaction, so new content never keeps the old vector.
      embedding,
      ...(l4.expiresAt ? { expiresAt: l4.expiresAt } : {}),
    });
  }

  // -----------------------------------------------------------------------
  // Store new memories
  // -----------------------------------------------------------------------

  /**
   * Stores each new memory in its own write and returns the candidate indexes
   * that were stored.
   *
   * S7 Step 8 — one write per memory, so a vector the store cannot accept
   * drops only that memory (its transaction rolled back; nothing remains) and
   * is logged, while its valid neighbours are still stored. Any other storage
   * failure propagates exactly as before.
   */
  private async storeMemories(
    pending: Array<{ candidate: MemoryCandidate; embedding: number[]; index: number; l4: EvidenceOutcome; modelConfidence: number }>,
    userId: string,
    candidateCount: number,
  ): Promise<Set<number>> {
    const stored = new Set<number>();

    for (const { candidate, embedding, index, l4, modelConfidence } of pending) {
      try {
        await this.store.store({
          userId,
          memories: [
            {
              type: candidate.type,
              content: candidate.content,
              summary: candidate.summary,
              importance: candidate.importance,
              confidence: candidate.confidence,
              sourceType: candidate.sourceType,
              sourceConversationId: candidate.sourceConversationId,
              sourceMessageId: candidate.sourceMessageId,
              expiresAt: candidate.expiresAt,
              // Phase 14 — the project of the turn; absent for a personal memory.
              ...(candidate.projectId ? { projectId: candidate.projectId } : {}),
              // S7.2 L2 — the source trace has no column; it lives beside the embedding.
              metadata: {
                embedding,
                ...(candidate.sourceTraceId ? { sourceTraceId: candidate.sourceTraceId } : {}),
                // S7.2 L4 — ids and times only; the model's own number kept beside it.
                evidence: l4.evidence,
                modelConfidence,
              },
              // S7 — also written to the vector column, atomically with the row.
              embedding,
            },
          ],
        });
        stored.add(index);
      } catch (error) {
        if (!isEmbeddingStorageFailure(error)) throw error;
        this.reportEmbeddingFailure({
          stage: "persist",
          reason: "storage_rejected",
          operation: "create",
          candidateIndex: index,
          candidateCount,
          error,
        });
      }
    }

    return stored;
  }

  // -----------------------------------------------------------------------
  // Phase 14 — correction
  // -----------------------------------------------------------------------

  /**
   * Whether `statement` may replace a memory. Deterministic, no I/O, no
   * model; it never throws.
   *
   *   L1  the statement, as the user's own, must be ACCEPTed
   *   L2  it must really be in the saved message, which must be a USER
   *       message with a conversation id and a message id
   *   L3  it must be VALID with scope MEMORY — a durable preference, personal
   *       fact or working convention, not a goal, a task or project state
   *
   * The statement is the claim, its own evidence and the user's own sentence:
   * nothing is paraphrased, so nothing can exceed what was said.
   */
  checkCorrection(input: {
    statement: string;
    userMessage: string;
    conversationId: string;
    messageId: string;
    traceId?: string;
  }): MemoryCorrectionCheck {
    try {
      const statement = typeof input.statement === "string" ? input.statement.trim() : "";
      if (statement.length === 0) return { ok: false, reason: "EMPTY" };
      if (statement.length > MEMORY_CORRECTION_MAX_LENGTH) return { ok: false, reason: "TOO_LONG" };
      if (containsSecret(statement)) return { ok: false, reason: "CONTAINS_SECRET" };

      const gate = validLearningVerdict(decideLearningCandidate({ statement, statedBy: "USER" }));
      if (!gate) return { ok: false, reason: "GATE_FAILED" };
      if (gate.decision !== "ACCEPT") return { ok: false, reason: gate.rule };

      const resolution = resolveUserProvenance({ source: "M1", evidence: statement }, [
        {
          ref: "M1",
          sourceType: "USER",
          statement: input.userMessage,
          sourceConversationId: input.conversationId,
          sourceMessageId: input.messageId,
          ...(input.traceId ? { sourceTraceId: input.traceId } : {}),
        },
      ]);
      if (!resolution.accepted) return { ok: false, reason: resolution.reason };

      const answer: unknown = validateLearningCandidate({
        claim: statement,
        evidence: statement,
        userMessage: statement,
        provenance: resolution.provenance,
      });
      if (!isLearningValidationResult(answer)) return { ok: false, reason: "VALIDATION_FAILED" };
      if (answer.decision !== "VALID" || answer.scope !== "MEMORY") return { ok: false, reason: answer.rule };

      return { ok: true, provenance: resolution.provenance };
    } catch {
      return { ok: false, reason: "CHECK_FAILED" };
    }
  }

  /**
   * Replaces one memory's content with the user's own statement.
   *
   * Reached only for a confirmed pending action, through the `memory.correct`
   * tool. It is an L4 REVISE of that one memory: the same write a merge makes
   * — content, vector, provenance, evidence and expiry together, in one
   * transaction — with the target chosen by id instead of by similarity, and
   * no model anywhere in it.
   *
   * FAILS CLOSED at every step, and a refusal writes nothing at all:
   *   - the user's controls are read before anything else and again just
   *     before the write (paused, vetoed or unreadable: BLOCKED);
   *   - the memory must be this user's, at the version they were shown;
   *   - the statement must pass checkCorrection();
   *   - no valid embedding, or evidence that cannot be resolved: FAILED.
   *
   * The memory keeps its type, its importance and its project. Only the
   * content-free `memory_correction` event is logged.
   */
  async correct(request: MemoryCorrectionRequest): Promise<MemoryCorrectionOutcome> {
    const done = (status: MemoryCorrectionOutcome["status"]): MemoryCorrectionOutcome => {
      console.log(JSON.stringify({ event: "memory_correction", status }));
      return { status };
    };

    const allowed = await this.learningAllowed(request.userId, [request.messageId]);
    if (!allowed || !allowed[0]) return done("BLOCKED");

    const existing = await this.store.getById(request.userId, request.memoryId);
    if (!existing) return done("NOT_FOUND");
    if (existing.updatedAt.toISOString() !== request.version) return done("STALE");

    const check = this.checkCorrection(request);
    if (!check.ok) return done("NOT_LEARNABLE");
    const statement = request.statement.trim();

    const [embedding] = await this.embedCandidates([
      { type: existing.type, content: statement, importance: existing.importance, confidence: 0 },
    ]);
    if (!embedding) return done("FAILED");

    let l4: EvidenceOutcome | null;
    try {
      l4 = evidenceOutcome(
        resolveLearningEvidence(
          {
            kind: "REVISE",
            evidenceKind: "DIRECT",
            sourceMessageId: check.provenance.sourceMessageId,
            conversationId: check.provenance.sourceConversationId,
            ...(check.provenance.sourceTraceId ? { traceId: check.provenance.sourceTraceId } : {}),
            occurredAt: new Date().toISOString(),
          },
          existing.metadata?.evidence,
          {
            memorySource: {
              messageId: existing.sourceMessageId,
              conversationId: existing.sourceConversationId,
              createdAt: isoOf(existing.createdAt),
            },
          },
        ),
      );
    } catch {
      l4 = null;
    }
    if (!l4) {
      console.log(JSON.stringify({ event: "memory_learning_evidence_failed" }));
      return done("FAILED");
    }
    // This message already replaced the memory: a retry, a replay.
    if (!l4.changed) return done("ALREADY_APPLIED");

    // The controls again, just before the write, as extraction does.
    const stillAllowed = await this.learningAllowed(request.userId, [request.messageId]);
    if (!stillAllowed || !stillAllowed[0]) return done("BLOCKED");

    try {
      await this.mergeMemory(
        {
          type: existing.type,
          content: statement,
          // The old summary described the old content.
          summary: "",
          importance: existing.importance,
          // Derived from the new evidence, never inherited and never a model's.
          confidence: l4.confidence,
          sourceType: check.provenance.sourceType,
          sourceConversationId: check.provenance.sourceConversationId,
          sourceMessageId: check.provenance.sourceMessageId,
          ...(check.provenance.sourceTraceId ? { sourceTraceId: check.provenance.sourceTraceId } : {}),
        },
        existing,
        request.userId,
        embedding,
        {
          evidence: l4.evidence,
          // No model took part; the number kept beside the evidence stays as it was.
          modelConfidence: (existing.metadata?.modelConfidence as number | undefined) ?? existing.confidence,
          ...(l4.refreshExpiry ? { expiresAt: new Date(Date.now() + this.expiryDays * 86400000) } : {}),
        },
      );
    } catch (error) {
      if (!isEmbeddingStorageFailure(error)) throw error;
      this.reportEmbeddingFailure({ stage: "persist", reason: "storage_rejected", operation: "merge", candidateCount: 1, error });
      return done("FAILED");
    }
    return done("CORRECTED");
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private emptyResult(start: number): MemoryExtractionResult {
    return {
      candidates: [],
      meta: {
        candidatesFound: 0,
        candidatesValidated: 0,
        candidatesFiltered: 0,
        duplicatesSkipped: 0,
        memoriesCreated: 0,
        memoriesUpdated: 0,
        processingTimeMs: Date.now() - start,
      },
    };
  }
}
