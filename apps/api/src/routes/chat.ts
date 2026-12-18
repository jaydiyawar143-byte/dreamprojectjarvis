import { generateConversationTitle, titleFromMessage, type TitleModel } from "../services/conversation-title.js";
import { Router } from "express";
import type { Response } from "express";
import { randomUUID } from "crypto";
import { DESKTOP_CHAT_EXECUTION_TIMEOUT_MS, CHAT_TIMEOUT_MESSAGE, JarvisRequestSchema, JarvisError, isDesktopChatTool, looksLikeDesktopRequest, raceWithDeadline, resolveChatTurnTimeoutMs, voiceConfirmationRefusal } from "@jarvis/core";
import { N8N_TRIGGER_TOOL_ID, isSafeToSurface, maskIdentifiersInText, readWorkflowRunConfirmation, reportApprovedExecution } from "@jarvis/core";
import type { SessionContext, AuthContext } from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { classifyChatError, writeChatDiagnostic, type OperationalLog } from "../services/observability/index.js";
import { detectIntent, detectMemoryCommand, detectWorkRequest, looksLikeBrowsingRequest, PendingActionConflictError, type PendingActionService } from "@jarvis/agents";
import type {
  AuditLogger,
  ConversationStorePort,
  DeadlineOutcome,
  InputMode,
  IOrchestrator,
  ITokenService,
  IToolExecutor,
  JarvisResponse,
  PendingAction,
  Role,
  WorkflowRunReader,
} from "@jarvis/core";
import type { GoogleWriteService } from "../services/google/write-service.js";
import {
  executeApprovedGoogleWrite,
  isGoogleWriteApprovalAction,
} from "../services/google/execute-approved-action.js";
import { clientExecutionResult, clientMessageMetadata, clientPendingActionRecord } from "../services/client-views.js";
import {
  guardMemoryConfirmation,
  handleMemoryCommand,
  type MemoryCommandPort,
  type MemoryCorrectionCheckPort,
} from "./memory-commands.js";

/**
 * The four pending-action operations a chat turn performs.
 *
 * Derived with `Pick` from the service itself rather than hand-written: a
 * duplicated interface would silently drift the first time a signature
 * changed, whereas this cannot — if `PendingActionService` changes, this
 * changes with it. `Pick` over a class also drops its private fields, which is
 * what makes the result satisfiable by an ordinary object in a test.
 */
export type PendingActionPort = Pick<
  PendingActionService,
  | "getActivePendingAction"
  | "confirmPendingAction"
  | "rejectPendingAction"
  | "modifyPendingAction"
  // S7.2 L5 — a memory deletion is proposed as an ordinary pending action.
  | "createPendingAction"
  // A3 — the waiting n8n run, and the server's own words for it.
  | "getWaitingWorkflowRun"
  | "buildPendingActionMessage"
>;

/**
 * What a chat turn actually needs — six dependencies, not the 23-field
 * `Container`.
 *
 * The `Container` still satisfies this structurally, so `index.ts` passes the
 * same object it always did and the production object graph is unchanged. The
 * gain is that this signature now states the truth about what a chat request
 * can reach: it cannot touch approvals, the agent registry, knowledge or the
 * integration command service — and memory only through the narrow L5 port,
 * which cannot delete — and a reader no longer has to take that on trust from
 * the body of the file.
 *
 * `googleWrites` stays the concrete `GoogleWriteService` on purpose:
 * `executeApprovedGoogleWrite` takes that type, and narrowing it would mean
 * changing a shared helper that `pending-actions.ts` also uses. That is a
 * separate decision, deliberately not made here.
 */
/**
 * The conversational work path. One method, so the route cannot reach the
 * planner or the executor directly.
 *
 * It answers NULL for a turn that turned out not to be work — nothing it has
 * can carry it out. The route then gives the turn to the assistant, with the
 * conversation history the work path never sees.
 */
export interface TaskConversationPort {
  handle(input: {
    userId: string;
    role: Role;
    goal: string;
    planOnly: boolean;
    scheduledAt?: Date;
    traceId?: string;
    conversationId?: string;
    ipAddress?: string;
    /** Phase 18.3A — the turn's server-established input mode. */
    inputMode?: InputMode;
  }): Promise<{
    message: string;
    taskId: string;
    plan?: unknown;
    execution?: unknown;
    /** A confirmed read-only tool's result, already sanitized by the service. */
    result?: unknown;
    /** Present when the turn scheduled the task instead of running it. */
    scheduledAt?: string;
  } | null>;
}

export interface ChatRouterDeps {
  tokenService: ITokenService;
  conversationRepo: ConversationStorePort;
  /** Names a new conversation from its first exchange. Absent: the first line is kept. */
  titleProvider?: TitleModel | null;
  orchestrator: IOrchestrator;
  executor: IToolExecutor;
  /** Absent on deployments without the pending-action flow. */
  pendingActionService?: PendingActionPort;
  /**
   * Task Planner V1.1 — handles a turn that asks JARVIS to DO something.
   *
   * Optional, like `pendingActionService`: a deployment without it simply
   * routes every message to the orchestrator, which is the behaviour that
   * existed before this branch. Nothing else in this file depends on it.
   */
  taskConversation?: TaskConversationPort;
  googleWrites: GoogleWriteService | null;
  /**
   * UEE-4.2B — what JARVIS recorded about an n8n run, by the caller's own user id.
   * A confirmed workflow trigger is reported from that record, not from the tool's
   * word. Absent where n8n is not configured; the trigger is then reported as pending.
   */
  workflowRuns?: WorkflowRunReader;
  /**
   * S7.2 L5 — memory commands. A narrow port: it can read the user's memories
   * and set their learning controls, and it cannot delete anything — a
   * deletion is a pending action confirmed by the user and run by
   * ToolExecutor. Absent: every message flows exactly as before.
   */
  memoryManagement?: MemoryCommandPort;
  /**
   * Phase 14 — the user's own projects, for one question: does this project
   * belong to this user? Asked once, when a conversation is created with a
   * `projectId`. Absent: no conversation can be put in a project.
   */
  projects?: { findOwned(userId: string, projectId: string): Promise<{ id: string } | null> };
  /**
   * Phase 14 — whether a statement may replace a memory. Answered by the
   * memory writer; the route decides nothing about learning. Absent: "that's
   * wrong" only ever offers to forget, as before.
   */
  memoryCorrections?: MemoryCorrectionCheckPort;
  /**
   * Phase 18.2 — the server's memory of its own recent transcripts. A turn
   * whose text it recognises is marked spoken. Absent: only the client's
   * `inputMode` marks one.
   */
  recentTranscripts?: { recognises(userId: string, text: string): boolean };
  /**
   * Phase 18.3A — where a refused spoken confirmation is recorded. Absent: it
   * is refused all the same, unrecorded.
   */
  auditLogger?: AuditLogger;
  /**
   * P0 — how long this route waits for the orchestrator before answering
   * `CHAT_TIMEOUT` and aborting the turn. Absent: the shared default, bounded
   * by `resolveChatTurnTimeoutMs`. The orchestrator has its own bound; this one
   * is the hard one, because it also covers a dependency that never returns.
   */
  chatTimeoutMs?: number;
  /**
   * P0 — where a failed turn writes its one diagnostic line. Absent: nothing is
   * written, which is how this route behaved before.
   */
  log?: OperationalLog;
}

export function createChatRouter(container: ChatRouterDeps): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);
  const turnTimeoutMs = resolveChatTurnTimeoutMs(container.chatTimeoutMs);
  const chatLog = container.log?.child("chat") ?? null;

  // ---------------------------------------------------------------------------
  // Phase 10.4 — CLIENT DISCONNECT POLICY (authoritative)
  // ---------------------------------------------------------------------------
  router.post("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const traceId = randomUUID();

    try {
      if (!req.auth) {
        res.status(401).json({
          success: false,
          error: {
            code: "AUTHENTICATION_REQUIRED",
            message: "Authentication required",
          },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const authContext: AuthContext = req.auth;

      const parsed = JarvisRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Invalid request body",
            details: parsed.error.flatten().fieldErrors,
          },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const jarvisRequest = parsed.data;

      const sessionContext: SessionContext = {
        auth: authContext,
        conversationId: jarvisRequest.conversationId,
        agentId: jarvisRequest.agentId,
        traceId,
        ipAddress: req.ip,
      };

      // Phase 18.2 — a spoken turn. The client's word, or the server's own
      // memory of transcribing this text for this account a moment ago:
      // either marks it, and the mark only narrows what may run (the
      // executor refuses what speech may not start). Set here, by the
      // server, and carried on the session from now on.
      if (
        jarvisRequest.inputMode === "voice" ||
        container.recentTranscripts?.recognises(authContext.userId, jarvisRequest.message) === true
      ) {
        sessionContext.inputMode = "voice";
      }

      let conversationId = jarvisRequest.conversationId;
      // The title this conversation was given at creation, while it is still
      // the automatic one. Set only for a conversation this request created.
      let provisionalTitle: string | null = null;

      // -----------------------------------------------------------------------
      // Phase 14 — THE ACTIVE PROJECT IS THE CONVERSATION'S.
      //
      // A request may name a project only when it creates the conversation,
      // and only one of the user's OWN projects: another user's id is the same
      // "not found" as an unknown one. From then on the project is read from
      // the conversation row, here, on every turn — so no later request can
      // put a conversation, or a memory, into a different project. A request
      // that names a different one is refused rather than ignored.
      // -----------------------------------------------------------------------
      let projectId: string | null = null;
      const projectNotFound = () =>
        res.status(404).json({
          success: false,
          error: { code: "PROJECT_NOT_FOUND", message: "Project not found or access denied" },
          traceId,
          timestamp: new Date().toISOString(),
        });

      if (!conversationId) {
        if (jarvisRequest.projectId) {
          const project = await container.projects?.findOwned(authContext.userId, jarvisRequest.projectId);
          if (!project) {
            projectNotFound();
            return;
          }
          projectId = project.id;
        }
        const conversation = await container.conversationRepo.create({
          userId: authContext.userId,
          agentId: jarvisRequest.agentId,
          ...(projectId ? { projectId } : {}),
        });
        conversationId = conversation.id;
        // Named after the first thing asked. Only fills an empty title, so a
        // name the user later chooses is never replaced.
        const autoTitle = titleFromMessage(jarvisRequest.message);
        if (autoTitle) {
          provisionalTitle = autoTitle;
          await container.conversationRepo
            .setTitleIfEmpty?.(conversation.id, authContext.userId, autoTitle)
            .catch(() => undefined);
        }
      } else {
        const existing = await container.conversationRepo.findByIdAndUserId(
          conversationId,
          authContext.userId
        );
        if (!existing) {
          res.status(404).json({
            success: false,
            error: {
              code: "CONVERSATION_NOT_FOUND",
              message: "Conversation not found or access denied",
            },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
        projectId = existing.projectId ?? null;
        if (jarvisRequest.projectId && jarvisRequest.projectId !== projectId) {
          res.status(409).json({
            success: false,
            error: {
              code: "PROJECT_MISMATCH",
              message: "This conversation belongs to a different project. Start a new conversation to use another project.",
            },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // A3 — WHILE AN n8n RUN WAITS, ONLY THE SERVER SPEAKS ABOUT IT, AND ONLY
      // ITS CARD RUNS IT.
      //
      // No typed or spoken word confirms a workflow run: the one way is the
      // Confirm button of its card, which carries the approval's id. So the
      // reply is the server's record, never a model's words beside it, and the
      // card goes with every reminder. The record is this turn's own when the
      // turn created it, whether or not the turn then failed. Where it cannot
      // be known whether a run waits, that is said and no model's words are
      // shown.
      // -----------------------------------------------------------------------
      const turnId = conversationId;
      const UNKNOWN_WAITING = "I could not check whether an approval is waiting, so nothing was confirmed or run, and the assistant's reply is not shown. Try again.";
      const cardFor = (run: PendingAction, record: string) =>
        clientPendingActionRecord({ ...run, summary: record }) as unknown as Record<string, unknown>;
      const sayWhatWaits = async () => {
        const service = container.pendingActionService;
        if (!service) return null;
        const created = sessionContext.n8nPendingAction;
        let stored: PendingAction | null = null;
        let known = true;
        try {
          stored = await service.getWaitingWorkflowRun(turnId, authContext.userId);
        } catch {
          known = false;
        }
        const waiting = created ?? (known ? stored : null);
        if (!waiting) return known ? null : { fresh: false, unknown: true as const, message: UNKNOWN_WAITING, card: undefined };
        const fresh = created !== undefined;
        const record = service.buildPendingActionMessage(waiting);
        const lines = [
          ...(fresh ? [] : ["A workflow run is still waiting for you. The assistant's own words are not shown while it waits."]),
          record,
          ...(sessionContext.n8nSecondRunRefused ? ["Another action was asked for and was not set up. Resolve this workflow run first."] : []),
        ];
        return { fresh, unknown: false as const, message: lines.join("\n\n"), card: cardFor(waiting, record) };
      };

      sessionContext.conversationId = conversationId;
      // Server-set, like the traceId: from the conversation row, never the body.
      if (projectId) sessionContext.projectId = projectId;

      // -----------------------------------------------------------------------
      // REQUEST-TO-TRACE EVIDENCE (S6 prerequisite, PD-2).
      //
      // Every branch below saves the user's message through this one function,
      // so every saved user message carries the traceId of the request that
      // handled it. Before this only the assistant reply carried it, and a
      // request could be tied to its trace only by message ORDER — which two
      // overlapping sends in one conversation break, and which a failed turn
      // (no reply is stored) cannot do at all.
      //
      // Correlation metadata ONLY. The traceId is the one this route generated
      // above, never a value from the request body; the content is the user's
      // words unchanged; and agents rebuild history from role and content, so
      // metadata never reaches the model, the write-intent gate or the router.
      // -----------------------------------------------------------------------
      const turnConversationId = conversationId;
      const saveUserMessage = () =>
        container.conversationRepo.addMessage({
          conversationId: turnConversationId,
          role: "user",
          content: jarvisRequest.message,
          metadata: { traceId },
        });

      const existingMessages = await container.conversationRepo.getMessages(conversationId);

      const conversationHistory = existingMessages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({
          id: m.id,
          role: m.role as "user" | "assistant",
          content: m.content,
          createdAt: m.createdAt,
          ...(m.metadata && { metadata: m.metadata }),
        }));

      // -----------------------------------------------------------------------
      // PHASE 11.9 — INTENT DETECTION + PENDING ACTION RESOLUTION
      // -----------------------------------------------------------------------
      let pendingAction: PendingAction | null = null;
      if (container.pendingActionService && conversationId) {
        pendingAction = await container.pendingActionService.getActivePendingAction(
          conversationId,
          authContext.userId
        );
      }

      let intent = detectIntent(jarvisRequest.message, pendingAction);

      // S7.2 L5 — a memory action is confirmed only as its kind allows (a
      // forget-all needs the exact phrase or the on-screen button) and is
      // never modified. Every other pending action is untouched by this.
      if (pendingAction) {
        const guarded = guardMemoryConfirmation(jarvisRequest.message, pendingAction, intent);
        if ("reply" in guarded) {
          await saveUserMessage();
          await container.conversationRepo.addMessage({ conversationId, role: "assistant", content: guarded.reply, metadata: { traceId } });
          res.status(200).json({ success: true, data: { message: guarded.reply, conversationId }, traceId, timestamp: new Date().toISOString() });
          return;
        }
        intent = guarded.intent;
      }

      // -----------------------------------------------------------------------
      // Phase 18.3A — A SPOKEN TURN NEVER CONFIRMS (VOICE_APPROVAL_POLICY).
      //
      // The turn's mode was set above by the server — the client's word, or
      // the server's own memory of transcribing this text — and a spoken
      // "yes", "haan" or "go ahead" is answered here: the pending action is
      // not confirmed, its approval does not move, and nothing is executed or
      // sent. It keeps waiting for the on-screen Confirm. Rejecting and
      // changing stay open to voice: neither runs anything.
      // -----------------------------------------------------------------------
      if (intent.type === "CONFIRM" && pendingAction) {
        const spoken = voiceConfirmationRefusal(sessionContext.inputMode);
        if (spoken) {
          await saveUserMessage();
          await container.auditLogger
            ?.log({
              userId: authContext.userId,
              action: "chat.voice_confirmation_refused",
              result: "rejected",
              traceId,
              ...(req.ip ? { ipAddress: req.ip } : {}),
              metadata: { pendingActionId: pendingAction.id, toolId: pendingAction.toolId, inputMode: "voice" },
            })
            .catch(() => undefined);
          await container.conversationRepo.addMessage({ conversationId, role: "assistant", content: spoken, metadata: { traceId, pendingActionId: pendingAction.id } });
          res.status(200).json({
            success: true,
            data: { message: spoken, conversationId, metadata: { traceId, pendingActionId: pendingAction.id, confirmation: "refused_voice" } },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
      }

      // A3 — "yes", "ok", "done" or "confirm" never runs a workflow, and while
      // one waits they answer nothing else either. The run is shown, with its
      // card.
      if (intent.type === "CONFIRM" && pendingAction && container.pendingActionService) {
        let run: PendingAction | null = null;
        let known = true;
        try {
          run = await container.pendingActionService.getWaitingWorkflowRun(conversationId, authContext.userId);
        } catch {
          known = false;
        }
        if (known && !run && pendingAction.toolId === N8N_TRIGGER_TOOL_ID) run = pendingAction;
        if (run || !known) {
          await saveUserMessage();
          const record = run ? container.pendingActionService.buildPendingActionMessage(run) : null;
          const reply = record
            ? `Nothing was run. A workflow run is confirmed only with the Confirm button on its card.\n\n${record}`
            : UNKNOWN_WAITING;
          const view = run && record ? cardFor(run, record) : undefined;
          await container.conversationRepo.addMessage({
            conversationId,
            role: "assistant",
            content: reply,
            metadata: { traceId, ...(view ? { pendingAction: view } : {}) },
          });
          res.status(200).json({ success: true, data: { message: reply, conversationId, ...(view ? { pendingAction: view } : {}) }, traceId, timestamp: new Date().toISOString() });
          return;
        }
      }

      // Handle CONFIRM intent
      if (intent.type === "CONFIRM" && pendingAction && container.pendingActionService) {
        await saveUserMessage();

        // The action this turn read is the one confirmed — and executed below.
        const confirmResult = await container.pendingActionService.confirmPendingAction(
          conversationId,
          authContext.userId,
          pendingAction.id
        );

        if (confirmResult.success && confirmResult.pendingAction) {
          // TWO EXECUTION PATHS, ONE APPROVAL CONCEPT.
          //
          // A Google write approval stores the ACTION as its tool id
          // ("gmail.createDraft") because that is what makes a consume unable
          // to cross actions. There is no registered tool by that name — the
          // registered tool is the planner, `google.plan.gmail.createDraft`,
          // and execution is a GoogleWriteService call. Sending it to the
          // ToolExecutor produced "Tool not found" immediately after the user
          // approved, which reads as a broken system when nothing was wrong.
          //
          // Both paths enforce approval; they just live in different places.
          const executionResult = isGoogleWriteApprovalAction(pendingAction.action)
            ? await executeApprovedGoogleWrite(container.googleWrites, {
                approvalId: pendingAction.approvalId,
                action: pendingAction.action,
                userId: authContext.userId,
                conversationId,
                traceId,
                // A spoken turn never gets here (refused above); stated
                // anyway, so the service's own refusal holds if it ever did.
                voice: sessionContext.inputMode === "voice",
              })
            : // The executor resolves sanitized names internally.
              await container.executor.execute({
                toolId: pendingAction.toolId,
                params: pendingAction.params,
                userId: authContext.userId,
                role: authContext.role,
                conversationId,
                traceId,
                ipAddress: req.ip,
                approvalId: pendingAction.approvalId,
                ...(sessionContext.inputMode ? { inputMode: sessionContext.inputMode } : {}),
                // Phase 19.7 — a desktop tool waits for the computer's answer.
                ...(isDesktopChatTool(pendingAction.toolId) ? { timeoutMs: DESKTOP_CHAT_EXECUTION_TIMEOUT_MS } : {}),
              });

            // Phase 19.7 — what the computer answered, in its fixed sentence: not
            // "executed successfully" for an action that may not have happened.
            const desktopReport = isDesktopChatTool(pendingAction.toolId)
              ? (executionResult.result?.data as { message?: unknown } | undefined)?.message
              : undefined;

            // UEE-4.2A — what was done is decided from the executor's own result
            // by the one shared helper, never from `result.success` alone: an
            // accepted workflow trigger is `completed` with `success: true` and
            // has completed nothing. The risk is the pending action's, which the
            // server holds; nothing a model wrote is read.
            const reportedTool = {
              id: isGoogleWriteApprovalAction(pendingAction.action) ? pendingAction.action : pendingAction.toolId,
              risk: pendingAction.riskLevel,
            };
            // UEE-4.2B — a workflow trigger is reported from the run JARVIS
            // recorded (scoped to this account), not from the tool's word.
            const workflowRun = await readWorkflowRunConfirmation(executionResult, reportedTool, authContext.userId, container.workflowRuns);
            const approved = reportApprovedExecution(executionResult, reportedTool, workflowRun ? { workflowRun } : {});

            let assistantMessage: string;
            if (typeof desktopReport === "string") {
              // Phase 19.7 — the computer's own fixed sentence stands, as before.
              assistantMessage = desktopReport;
            } else if (approved.message !== null) {
              // Pending, uncertain, failed, refused or not run: a fixed sentence,
              // never the provider's words and never "executed successfully".
              //
              // A FAILED action also says why, in the tool's own words, when those words read as
              // a sentence written for a person (`isSafeToSurface`: no payload, id, URL or
              // credential shape). That restores what the person was told before UEE-4.2A ("That
              // memory changed after you chose it…"); anything unsafe is simply not added. A tool
              // that does not exist says nothing of its internals.
              const reasonSource = executionResult.result?.error ?? executionResult.error;
              const safeReason =
                approved.state === "failed" &&
                approved.outcome?.status === "failed" &&
                approved.outcome.failure.kind !== "tool_not_found" &&
                typeof reasonSource === "string" &&
                isSafeToSurface(reasonSource)
                  ? reasonSource.trim()
                  : null;
              assistantMessage = `${approved.message}${safeReason && !approved.message.includes(safeReason) ? ` ${safeReason}` : ""}\nAction: ${pendingAction.action}.`;
            } else {
              // UEE-4.2A.1 — only the fields a client may read (`message`, `outcome`,
              // `status`, `verified`), never the tool's whole payload.
              const shown = clientExecutionResult(executionResult, pendingAction.toolId).result?.data;
              assistantMessage = `Action executed successfully: ${pendingAction.action}.${shown ? `\nResult: ${JSON.stringify(shown, null, 2)}` : ""}`;
            }

            // The same fields on the stored message and the response: counts and
            // a state, derived here. Never an outcome object (it carries ids).
            const executionMetadata = {
              executionStatus: executionResult.status,
              executionState: approved.state,
              executionVerified: approved.verified,
              executionReport: approved.report,
            };

            await container.conversationRepo.addMessage({
              conversationId,
              role: "assistant",
              content: assistantMessage,
              metadata: {
                traceId,
                pendingActionId: pendingAction.id,
                ...executionMetadata,
              },
            });

            res.status(200).json({
              success: true,
              data: {
                message: assistantMessage,
                conversationId,
                metadata: {
                  traceId,
                  pendingActionId: pendingAction.id,
                  ...executionMetadata,
                },
              },
              traceId,
              timestamp: new Date().toISOString(),
            });
            return;
          }

        // If confirm failed, fall through to normal flow
        const errorMsg = confirmResult.message;
        await container.conversationRepo.addMessage({
          conversationId,
          role: "assistant",
          content: errorMsg,
          metadata: { traceId },
        });

        res.status(200).json({
          success: true,
          data: { message: errorMsg, conversationId },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Handle REJECT intent
      if (intent.type === "REJECT" && pendingAction && container.pendingActionService) {
        await saveUserMessage();

        const rejectResult = await container.pendingActionService.rejectPendingAction(
          conversationId,
          authContext.userId,
          pendingAction.id
        );

        const assistantMessage = rejectResult.message;
        await container.conversationRepo.addMessage({
          conversationId,
          role: "assistant",
          content: assistantMessage,
          metadata: { traceId },
        });

        res.status(200).json({
          success: true,
          data: { message: assistantMessage, conversationId },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Handle MODIFY intent
      if (intent.type === "MODIFY" && pendingAction && container.pendingActionService && intent.extractedParams) {
        await saveUserMessage();

        let modifyResult: Awaited<ReturnType<PendingActionService["modifyPendingAction"]>>;
        try {
          modifyResult = await container.pendingActionService.modifyPendingAction(
            conversationId,
            authContext.userId,
            intent.extractedParams,
            pendingAction.id
          );
        } catch (error) {
          // Another answer resolved it first, or it may not be changed: say
          // so, and change nothing.
          if (!(error instanceof PendingActionConflictError)) throw error;
          await container.conversationRepo.addMessage({ conversationId, role: "assistant", content: error.message, metadata: { traceId } });
          res.status(200).json({ success: true, data: { message: error.message, conversationId }, traceId, timestamp: new Date().toISOString() });
          return;
        }

        const assistantMessage = modifyResult.message;
        // Phase 19.1 (C1) — the changed action as a client may see it: its
        // ids, state and expiry, and the value-free preview, never its raw
        // parameters. The pending-action row keeps those for execution.
        const modified = modifyResult.pendingAction;
        const modifiedView = clientPendingActionRecord({
          id: modified.id,
          toolId: modified.toolId,
          action: modified.action,
          params: modified.params,
          riskLevel: modified.riskLevel,
          state: modified.state,
          approvalId: modified.approvalId,
          expiresAt: modified.expiresAt,
          ...(modified.n8nRun ? { n8nRun: modified.n8nRun } : {}),
        })!;
        await container.conversationRepo.addMessage({
          conversationId,
          role: "assistant",
          content: assistantMessage,
          metadata: {
            traceId,
            pendingAction: modifiedView,
          },
        });

        res.status(200).json({
          success: true,
          data: {
            message: assistantMessage,
            conversationId,
            pendingAction: { ...modifiedView, summary: modifyResult.message },
          },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // -----------------------------------------------------------------------
      // S7.2 L5 — MEMORY COMMANDS: "show my memories", "forget 2", "forget
      // that", "that's wrong", "forget everything…", pause and resume.
      //
      // After the pending-action branches, so "forget it" still cancels an
      // action and a memory confirmation is an ordinary CONFIRM/REJECT. Before
      // the work and orchestrator paths, so a memory command never reaches the
      // model and is never itself learned. The handler returns null — having
      // changed nothing — for any turn that is not a memory command it can act
      // on. It cannot delete: a deletion is a pending action the user confirms,
      // run by ToolExecutor.
      // -----------------------------------------------------------------------
      if (container.memoryManagement) {
        const memoryTurn = await handleMemoryCommand({
          command: detectMemoryCommand(jarvisRequest.message),
          userId: authContext.userId,
          conversationId,
          history: existingMessages,
          pendingActionActive: pendingAction !== null,
          memories: container.memoryManagement,
          ...(container.pendingActionService ? { pendingActions: container.pendingActionService } : {}),
          saveUserMessage,
          // Phase 14 — the conversation's scope, this turn's own words, and
          // the writer's answer to "may this replace a memory?".
          projectId,
          message: jarvisRequest.message,
          ...(container.memoryCorrections ? { corrections: container.memoryCorrections } : {}),
        });

        if (memoryTurn) {
          await container.conversationRepo.addMessage({
            conversationId,
            role: "assistant",
            content: memoryTurn.reply,
            metadata: {
              traceId,
              ...memoryTurn.metadata,
              ...(memoryTurn.pendingAction ? { pendingAction: memoryTurn.pendingAction } : {}),
            },
          });
          res.status(200).json({
            success: true,
            data: {
              message: memoryTurn.reply,
              conversationId,
              ...(memoryTurn.pendingAction ? { pendingAction: memoryTurn.pendingAction } : {}),
            },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // TASK PLANNER V1.1 — a turn that asks JARVIS to DO something.
      //
      // Sits here, beside the pending-action branches above, for the same
      // reason they do: it is a narrow special case decided BEFORE the general
      // path, and the general path below is untouched by it.
      //
      // `detectWorkRequest` is a pure heuristic whose default is NONE, so an
      // ordinary question — "what is blockchain?", "website ka response?" —
      // never reaches this branch and behaves exactly as it did before. Only
      // an unambiguous imperative gets here, and only one without an explicit
      // "don't execute" actually runs anything.
      //
      // P0 — AND ONLY WORK STAYS HERE. A turn about the conversation itself is
      // NONE to the detector, and a turn the planner can do nothing with comes
      // back as null. Both go on to the assistant below, with the full history:
      // the planner is given one sentence, so it cannot answer either.
      // -----------------------------------------------------------------------
      // Phase 19.7 — "run calculator" is a word the detector acts on, and desktop
      // tools are not task tools: a person must be present, so it stays in chat.
      const detectedWork = looksLikeDesktopRequest(jarvisRequest.message) ? ({ type: "NONE" } as const) : detectWorkRequest(jarvisRequest.message);
      // Phase 19 — opening or reading a page NOW is the Browser Agent's, so it
      // stays in chat. The work path plans ONE tool from one sentence and
      // reports only that the tool ran. "Check https://… and summarize the
      // page" came back as "Done — I ran browser.extract", with nothing the page
      // said. With browsing off, it ran whatever the planner picked instead.
      // Only EXECUTE moves: a named time stays a scheduled task, never "open
      // it now", and a plan-only request still runs nothing.
      const workRequest =
        detectedWork.type === "EXECUTE" && looksLikeBrowsingRequest(jarvisRequest.message)
          ? ({ type: "NONE" } as const)
          : detectedWork;
      // Saved by whichever branch reaches it first, and never twice.
      let savedUserMessage: Awaited<ReturnType<typeof saveUserMessage>> | undefined;

      if (workRequest.type !== "NONE" && container.taskConversation) {
        savedUserMessage = await saveUserMessage();

        // NEEDS_TIME never reaches the work path: a vague time is answered
        // with a question, not a guess, and nothing is created or run.
        if (workRequest.type === "NEEDS_TIME") {
          const ask =
            "I can do that, but I need a specific time — for example \"tomorrow at 10 am\" or \"in 30 minutes\".";
          await container.conversationRepo.addMessage({
            conversationId,
            role: "assistant",
            content: ask,
            metadata: { traceId },
          });
          res.status(200).json({
            success: true,
            data: { message: ask, conversationId },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        const result = await container.taskConversation.handle({
          userId: authContext.userId,
          // The AUTHENTICATED role, never anything from the body: the work
          // runs with exactly the permissions this caller already has.
          role: authContext.role as Role,
          goal: workRequest.goal,
          planOnly: workRequest.type === "PLAN_ONLY",
          ...(workRequest.type === "SCHEDULE" ? { scheduledAt: workRequest.at } : {}),
          traceId,
          conversationId,
          ...(req.ip ? { ipAddress: req.ip } : {}),
          // Phase 18.3A — the work runs under the turn's mode too: a spoken
          // request never spends an approval or starts what speech may not.
          ...(sessionContext.inputMode ? { inputMode: sessionContext.inputMode } : {}),
        });

        if (result) {
          const waits = await sayWhatWaits();
          const taskMessage = waits && !waits.unknown ? `${result.message}\n\n${waits.message}` : result.message;
          await container.conversationRepo.addMessage({
            conversationId,
            role: "assistant",
            content: taskMessage,
            metadata: { traceId, taskId: result.taskId, ...(waits?.card ? { pendingAction: waits.card } : {}) },
          });

          res.status(200).json({
            success: true,
            data: {
              message: taskMessage,
              ...(waits?.card ? { pendingAction: waits.card } : {}),
              conversationId,
              taskId: result.taskId,
              ...(result.plan ? { plan: result.plan } : {}),
              ...(result.execution ? { execution: result.execution } : {}),
              // A confirmed read-only result, already sanitized by the service.
              ...(result.result ? { result: result.result } : {}),
              ...(result.scheduledAt ? { scheduledAt: result.scheduledAt } : {}),
            },
            traceId,
            timestamp: new Date().toISOString(),
          });
          return;
        }
        // Not work after all — nothing ran and nothing was recorded. The
        // assistant answers it.
      }

      // -----------------------------------------------------------------------
      // NORMAL FLOW — route to orchestrator
      // -----------------------------------------------------------------------
      savedUserMessage ??= await saveUserMessage();
      // S7.2 L2 — memory provenance: a memory learned from this turn points at
      // this saved message. Server-set, like the traceId; never from the body.
      sessionContext.userMessageId = savedUserMessage.id;

      // -----------------------------------------------------------------------
      // P0 — THE BOUNDED TURN.
      //
      // Three things now end a chat turn that used to run until an answer
      // appeared: the browser leaving, the route's deadline, and the
      // orchestrator's own. The route's is the hard one — it is the only bound
      // that a dependency which never settles cannot evade — and it is
      // enforced by racing the turn, not by waiting for it to notice.
      //
      // The controller is what makes the bound END the work rather than stop
      // waiting for it: the orchestrator checks the signal between phases.
      // Work already inside a provider call when it fires finishes and is
      // discarded (a provider promise cannot be cancelled from outside).
      // -----------------------------------------------------------------------
      const turnController = new AbortController();
      const onClientGone = () => {
        // A close after the response was written is normal completion, not a
        // person leaving.
        if (res.writableEnded) return;
        turnController.abort();
      };
      res.once?.("close", onClientGone);

      let outcome: DeadlineOutcome<JarvisResponse>;
      try {
        outcome = await raceWithDeadline(
          container.orchestrator.process(
            { ...jarvisRequest, conversationId, conversationHistory },
            sessionContext,
            { signal: turnController.signal }
          ),
          { timeoutMs: turnTimeoutMs, signal: turnController.signal }
        );
      } finally {
        res.off?.("close", onClientGone);
      }

      if (outcome.kind === "aborted") {
        // Nobody is listening. The turn was told to stop; no response, no
        // persistence, no failure audit — this is not a fault.
        if (chatLog) {
          writeChatDiagnostic(chatLog, {
            event: "chat_turn_cancelled",
            level: "debug",
            traceId,
            conversationId,
          });
        }
        return;
      }

      if (outcome.kind === "timeout") {
        turnController.abort();
        if (chatLog) {
          writeChatDiagnostic(chatLog, {
            event: "chat_turn_timed_out",
            level: "warn",
            traceId,
            conversationId,
            timeoutMs: turnTimeoutMs,
            status: 504,
            classification: { errorClass: "CHAT_TIMEOUT" },
          });
        }
        res.status(504).json({
          success: false,
          error: { code: "CHAT_TIMEOUT", message: CHAT_TIMEOUT_MESSAGE },
          traceId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      let response = outcome.value;

      // Check if the response contains a pending action (from orchestrator)
      //
      // Phase 19.1 (C1, the chat path) — the orchestrator's copy carries the
      // action's raw parameters, which for a browser action are the typed
      // text and submitted values. It is display-only (a confirmation runs the
      // pending-action row), so it is projected HERE, before it is stored in
      // the message or sent: the stored `model` metadata and the response then
      // hold the same value-free preview the pending-action routes return.
      let pendingActionData: Record<string, unknown> | undefined;
      if (response.data?.metadata) {
        response.data.metadata = clientMessageMetadata(response.data.metadata);
        const meta = response.data.metadata as Record<string, unknown>;
        if (response.success && meta.pendingAction) {
          pendingActionData = meta.pendingAction as Record<string, unknown>;
        }
      }

      // A3 — before masking and persistence, so both hold what was shown.
      const waits = await sayWhatWaits();
      if (waits && (response.success || waits.fresh)) {
        const metadata = response.data?.metadata as
          | { executionReport?: { message?: unknown }; toolExecution?: { executions?: Array<{ toolId: string; status: string }> } }
          | undefined;
        // What other tools did is the server's to say: its report, or their
        // names and states. A model's account of them is not shown.
        const report = metadata?.executionReport?.message;
        const others = (metadata?.toolExecution?.executions ?? []).filter((e) => e.toolId !== N8N_TRIGGER_TOOL_ID);
        const message = [
          // A run left waiting by a turn that then failed must still be seen.
          ...(response.success ? [] : ["Something went wrong after this was prepared. It is still waiting for your answer."]),
          ...(typeof report === "string" && report === response.data?.message ? [report] : []),
          waits.message,
          ...(others.length > 0 ? [`Other tools in this turn: ${others.map((e) => `${e.toolId} (${e.status})`).join(", ")}.`] : []),
        ].join("\n\n");
        response = response.success
          ? { ...response, data: { ...response.data!, message } }
          : ({ success: true, data: { message, conversationId }, traceId: response.traceId, timestamp: response.timestamp } as typeof response);
        // The one card beside this reply is the run's, or none.
        pendingActionData = waits.card;
        if (response.data && !waits.card) delete (response.data as Record<string, unknown>).pendingAction;
      }

      // -----------------------------------------------------------------
      // Outbound identifier masking.
      //
      // The model is instructed never to print an account id, and the Meta id
      // reaches it only as a tool PARAMETER. But a model that has a value in
      // context will sometimes echo it, and the cost of that leaking into a
      // screenshot or a screen share is real, so the value is scrubbed on the
      // way out as well as withheld on the way in.
      //
      // Applied BEFORE persistence, so the stored transcript never holds a full
      // identifier either — a chat history is long-lived and widely read, and
      // masking only the live response would leave the durable copy exposed.
      // -----------------------------------------------------------------
      if (response.data?.message) {
        response.data.message = maskIdentifiersInText(response.data.message);
      }

      // An incomplete turn is a FAILURE, but it is also the only answer the
      // person gets. Keep that one message so the transcript says why nothing
      // was verified; an ordinary failure still writes nothing.
      const incompleteTurn =
        response.data?.metadata !== undefined &&
        (response.data.metadata as Record<string, unknown>).incompleteTurn === true;
      if (response.data?.message && (response.success || incompleteTurn)) {
        await container.conversationRepo.addMessage({
          conversationId,
          role: "assistant",
          content: response.data.message,
          metadata: {
            model: response.data.metadata,
            traceId,
            ...(pendingActionData && { pendingAction: pendingActionData }),
          },
        });
      }

      // The first line is only a stand-in. Once there is an answer, the title
      // is rewritten from what the chat is about. Not awaited: the reply must
      // not wait on a naming call, and a failure leaves the stand-in in place.
      if (provisionalTitle && container.titleProvider && response.data?.message && response.success) {
        const named = { id: conversationId, userId: authContext.userId, from: provisionalTitle };
        void generateConversationTitle(container.titleProvider, {
          user: jarvisRequest.message,
          assistant: response.data.message,
        })
          .then((title) =>
            title && title !== named.from
              ? container.conversationRepo.replaceTitleIf?.(named.id, named.userId, named.from, title)
              : undefined
          )
          .catch(() => undefined);
      }

      if (response.data) {
        response.data.conversationId = conversationId;
        if (pendingActionData) {
          (response.data as Record<string, unknown>).pendingAction = pendingActionData;
        }
      }

      res.status(response.success ? 200 : mapErrorCode(response.error?.code)).json(response);
    } catch (error) {
      // P0 — one line, correlated by the trace id the response carries. The
      // classification is an allowlist of names and codes; the message, the
      // body and anything the error was constructed with never reach it.
      const classification = classifyChatError(error);

      if (classification.errorClass === "ABORTED") {
        // The caller's own decision arriving as an exception. Nothing to say.
        if (chatLog) {
          writeChatDiagnostic(chatLog, {
            event: "chat_turn_cancelled",
            level: "debug",
            traceId,
          });
        }
        return;
      }

      if (chatLog) {
        writeChatDiagnostic(chatLog, {
          event: "chat_turn_failed",
          level: "error",
          traceId,
          status: 500,
          classification,
        });
      }

      if (res.headersSent) return;

      const message =
        error instanceof Error && !(error instanceof JarvisError)
          ? "Internal server error"
          : (error as JarvisError).message ?? "Internal server error";

      res.status(500).json({
        success: false,
        error: {
          code: "INTERNAL_ERROR",
          message,
        },
        traceId,
        timestamp: new Date().toISOString(),
      });
    }
  });

  return router;
}

function mapErrorCode(code?: string): number {
  switch (code) {
    case "AUTHENTICATION_REQUIRED": return 401;
    case "AUTHORIZATION_FAILED": return 403;
    case "INVALID_REQUEST": return 400;
    case "AGENT_NOT_FOUND": return 404;
    case "CONVERSATION_NOT_FOUND": return 404;
    case "RATE_LIMITED": return 429;
    case "AGENT_ERROR": return 500;
    // R-21 — no OpenAI key on this server: unavailable, not broken.
    case "AI_PROVIDER_NOT_CONFIGURED": return 503;
    // R-29 — the provider rejected the SERVER's key. Never 401: the browser
    // would take it for an expired session, refresh and resend the message.
    case "AI_PROVIDER_AUTH_FAILED": return 503;
    // R-27 — the provider circuit is open.
    case "AI_PROVIDER_UNAVAILABLE": return 503;
    // R-25 — this conversation no longer fits the model's context window.
    case "CONTEXT_LENGTH_EXCEEDED": return 413;
    // P0 — the turn passed its deadline and was stopped.
    case "CHAT_TIMEOUT": return 504;
    default: return 500;
  }
}
