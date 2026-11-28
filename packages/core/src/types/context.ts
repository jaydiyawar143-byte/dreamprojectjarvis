import { z } from "zod";
import { RoleZodSchema } from "./common.js";
import { InputModeSchema } from "./voice.js";
import type { PendingAction } from "./common.js";

export const AuthContextSchema = z.object({
  userId: z.string(),
  role: RoleZodSchema,
  email: z.string().email(),
});

export type AuthContext = z.infer<typeof AuthContextSchema>;

export const TraceContextSchema = z.object({
  traceId: z.string().uuid(),
  spanId: z.string().uuid().optional(),
  parentSpanId: z.string().uuid().optional(),
});

export type TraceContext = z.infer<typeof TraceContextSchema>;

export const SessionContextSchema = z.object({
  auth: AuthContextSchema,
  conversationId: z.string().optional(),
  agentId: z.string().optional(),
  traceId: z.string().uuid(),
  ipAddress: z.string().optional(),
  /**
   * S7.2 L2 — the id of the user message the chat route saved for this turn.
   * Set by the server only, never from a request body; memory provenance.
   */
  userMessageId: z.string().optional(),
  /**
   * Phase 14 — the project of this turn's conversation. Set by the server
   * only, from the conversation row; never from a request body. Absent: a
   * personal conversation, in which no project memory is used or learned.
   */
  projectId: z.string().optional(),
  /**
   * Phase 18.2 — "voice" when this turn was spoken. Set by the chat route
   * only; carried to the tool execution request so the execution layer can
   * refuse what speech may not start. Absent: typed.
   */
  inputMode: InputModeSchema.optional(),
  /**
   * A3 — set by the orchestrator during the turn, read by the chat route after
   * it, even when the turn failed: the n8n run this turn left waiting, and
   * whether another was refused beside one. Never from a request.
   */
  n8nPendingAction: z.custom<PendingAction>().optional(),
  n8nSecondRunRefused: z.boolean().optional(),
});

export type SessionContext = z.infer<typeof SessionContextSchema>;
