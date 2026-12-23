// The dashboard's setup screen: a user's own AI key. A key goes in and never
// comes back. Not part of the chat tools on purpose: a secret must not be typed
// into a conversation.
import { Router } from "express";
import type { Response } from "express";
import { z } from "zod";
import { JarvisError, type ITokenService } from "@jarvis/core";
import { createAuthMiddleware, type AuthenticatedRequest } from "../middleware/auth.js";
import type { AIKeyService, AIKeyStatus } from "../services/ai-keys/ai-key-service.js";
import { AI_KEY_PROVIDERS } from "../services/ai-keys/ai-key-service.js";

const SaveSchema = z
  .object({
    provider: z.enum(["nvidia", "openai"]),
    apiKey: z.string().trim().min(10).max(500).regex(/^[\x21-\x7e]+$/),
    model: z.string().trim().max(120).regex(/^[A-Za-z0-9._:/-]*$/).optional(),
  })
  .strict();

export function createAiKeyRouter(deps: { tokenService: ITokenService; aiKeys: AIKeyService | null }): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(deps.tokenService);

  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ success: false, error: { code, message }, timestamp: new Date().toISOString() });

  const answer = async (res: Response, work: (keys: AIKeyService) => Promise<AIKeyStatus>) => {
    if (!deps.aiKeys) {
      fail(res, 503, "NOT_AVAILABLE", "This server cannot store keys yet: JARVIS_ENCRYPTION_KEY is not set.");
      return;
    }
    try {
      res.json({ success: true, data: await work(deps.aiKeys), timestamp: new Date().toISOString() });
    } catch (error) {
      if (error instanceof JarvisError && (error.code === "INVALID_REQUEST" || error.code === "RATE_LIMITED")) {
        fail(res, error.code === "RATE_LIMITED" ? 429 : 400, error.code, error.message);
        return;
      }
      fail(res, 500, "INTERNAL_ERROR", "The key could not be read or saved.");
    }
  };

  router.get("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    await answer(res, (keys) => keys.status(req.auth!.userId));
  });

  router.put("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const parsed = SaveSchema.safeParse(req.body);
    if (!parsed.success) {
      fail(res, 400, "INVALID_REQUEST", "Choose a provider and paste a valid API key.");
      return;
    }
    const { provider, apiKey, model } = parsed.data;
    await answer(res, (keys) =>
      keys.save(req.auth!.userId, { provider, apiKey, model: model || AI_KEY_PROVIDERS[provider].defaultModel })
    );
  });

  router.delete("/", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    await answer(res, (keys) => keys.remove(req.auth!.userId));
  });

  return router;
}
