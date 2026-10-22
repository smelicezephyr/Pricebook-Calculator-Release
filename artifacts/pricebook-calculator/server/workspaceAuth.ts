import type { NextFunction, Request, RequestHandler, Response } from "express";
import { storage } from "./storage";

export const attachWorkspace: RequestHandler = async (req, _res, next) => {
  if (!req.isAuthenticated() || !req.user) return next();

  try {
    req.workspace = await storage.ensureWorkspaceForUser(req.user.id, req.user.name);
    next();
  } catch (error) {
    next(error);
  }
};

export function requireWorkspaceOwner(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated() || !req.user) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  if (!req.workspace) {
    return res.status(403).json({ message: "Workspace access is unavailable." });
  }
  if (req.workspace.ownerUserId !== req.user.id) {
    return res.status(403).json({ message: "Workspace owner access required." });
  }
  next();
}
