import { Router } from "express";
import type { Response } from "express";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/error-handler.js";
import type { Container } from "../services/container.js";
import { clientMessageMetadata } from "../services/client-views.js";

// ---------------------------------------------------------------------------
// Sprint 9.2 — both handlers are wrapped in `asyncHandler`.
//
// They had no try/catch and Express 4 does not catch a rejected promise from an
// async handler, so a database blip here became an unhandled rejection and, in
// Node 20, process death. Wrapping routes the rejection into the terminal error
// handler instead, which answers in the standard envelope and logs the stack
// without returning it.
// ---------------------------------------------------------------------------

export function createConversationsRouter(container: Container): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(container.tokenService);

  router.get(
    "/",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      if (!req.auth) {
        res.status(401).json({
          success: false,
          error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const conversations = await container.conversationRepo.listByUserId(req.auth.userId, {
        archived: req.query.archived === "true",
      });
      res.status(200).json({
        success: true,
        data: conversations,
        timestamp: new Date().toISOString(),
      });
    })
  );

  router.get(
    "/:id",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      if (!req.auth) {
        res.status(401).json({
          success: false,
          error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const conversation = await container.conversationRepo.findByIdAndUserId(
        req.params.id,
        req.auth.userId,
      );

      if (!conversation) {
        res.status(404).json({
          success: false,
          error: { code: "CONVERSATION_NOT_FOUND", message: "Conversation not found" },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Phase 19.1 (C1) — a stored message's pending action is projected on
      // the way out, so a row written before the chat route projected it (or
      // by any other path) never returns raw action parameters.
      const messages = (await container.conversationRepo.getMessages(conversation.id)).map((message) =>
        message.metadata === undefined ? message : { ...message, metadata: clientMessageMetadata(message.metadata) }
      );
      res.status(200).json({
        success: true,
        data: { ...conversation, messages },
        timestamp: new Date().toISOString(),
      });
    })
  );

  /** Rename and archive/unarchive. Both optional; at least one is required. */
  router.patch(
    "/:id",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      if (!req.auth) {
        res.status(401).json({
          success: false,
          error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
          timestamp: new Date().toISOString(),
        });
        return;
      }
      const body = (req.body ?? {}) as { title?: unknown; archived?: unknown };
      const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : undefined;
      const archived = typeof body.archived === "boolean" ? body.archived : undefined;
      if ((title === undefined && archived === undefined) || (title !== undefined && (title.length < 1 || title.length > 120))) {
        res.status(400).json({
          success: false,
          error: { code: "VALIDATION_ERROR", message: "Send a title of 1 to 120 characters, or archived true/false." },
          timestamp: new Date().toISOString(),
        });
        return;
      }
      let updated = null;
      if (title !== undefined) updated = await container.conversationRepo.rename(req.params.id, req.auth.userId, title);
      if (archived !== undefined) updated = await container.conversationRepo.setArchived(req.params.id, req.auth.userId, archived);
      if (!updated) {
        res.status(404).json({
          success: false,
          error: { code: "CONVERSATION_NOT_FOUND", message: "Conversation not found" },
          timestamp: new Date().toISOString(),
        });
        return;
      }
      res.status(200).json({ success: true, data: updated, timestamp: new Date().toISOString() });
    })
  );

  router.delete(
    "/:id",
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      if (!req.auth) {
        res.status(401).json({
          success: false,
          error: { code: "AUTHENTICATION_REQUIRED", message: "Authentication required" },
          timestamp: new Date().toISOString(),
        });
        return;
      }
      const removed = await container.conversationRepo.delete(req.params.id, req.auth.userId);
      if (!removed) {
        res.status(404).json({
          success: false,
          error: { code: "CONVERSATION_NOT_FOUND", message: "Conversation not found" },
          timestamp: new Date().toISOString(),
        });
        return;
      }
      res.status(200).json({ success: true, data: { id: req.params.id }, timestamp: new Date().toISOString() });
    })
  );

  return router;
}
