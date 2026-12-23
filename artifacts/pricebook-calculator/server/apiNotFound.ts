import type { Express } from "express";

/**
 * Centralized /api 404 catch-all registered after all legitimate API routes and
 * before production static-file (serveStatic) or development Vite (setupVite)
 * SPA fallback middleware.
 */
export function registerApiNotFoundHandler(app: Express) {
  app.use("/api", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json({
      code: "not_found",
      message: "API endpoint not found.",
    });
  });
}
