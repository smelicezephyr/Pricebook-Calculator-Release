import { clerkClient, getAuth } from "@clerk/express";
import type { RequestHandler } from "express";
import { AccountLinkRequiredError, storage } from "./storage";
import type { User } from "@shared/schema";
import { pool } from "./db";

function toRequestUser(user: User): Express.User {
  return {
    id: user.id,
    clerkUserId: user.clerkUserId,
    platformRole: user.platformRole,
    appStatus: user.appStatus,
    googleId: user.googleId,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    role: user.role,
    pushPermission: user.pushPermission,
    emailNotifications: user.emailNotifications,
    createdAt: user.createdAt,
  };
}

export const bridgeClerkUser: RequestHandler = async (req, res, next) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return next();

  try {
    const existing = await storage.getUserByClerkId(clerkUserId);
    if (existing) {
      req.user = toRequestUser(existing);
      return next();
    }

    const clerkUser = await clerkClient.users.getUser(clerkUserId);
    const primaryEmail = clerkUser.primaryEmailAddress;
    if (!primaryEmail || primaryEmail.verification?.status !== "verified") {
      return res.status(403).json({
        code: "verified_email_required",
        message: "Verify your email with your sign-in provider before continuing.",
      });
    }

    const googleAccount = clerkUser.externalAccounts.find(
      (account) => account.provider === "google",
    );
    const {rows:[launch]}=await pool.query("SELECT public_registration_open FROM billing_launch_state WHERE id=1");
    if(!launch?.public_registration_open){
      const {rows:[legacy]}=await pool.query("SELECT id FROM users WHERE lower(email)=lower($1)",[primaryEmail.emailAddress]);
      if(!legacy)return res.status(403).json({code:"registration_closed",message:"Pricebook Calc is preparing for launch. New workspace registration is not open yet. Existing accounts can still sign in."});
    }
    const localUser = await storage.upsertClerkUser({
      clerkUserId,
      googleId: googleAccount?.providerUserId ?? null,
      email: primaryEmail.emailAddress,
      name: clerkUser.fullName || primaryEmail.emailAddress,
      avatarUrl: clerkUser.imageUrl || undefined,
    });

    req.user = toRequestUser(localUser);
    return next();
  } catch (error) {
    if (error instanceof AccountLinkRequiredError) {
      return res.status(409).json({
        code: "account_link_required",
        message: error.message,
      });
    }
    return next(error);
  }
};
