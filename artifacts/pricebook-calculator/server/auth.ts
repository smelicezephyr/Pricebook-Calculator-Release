import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import { storage } from "./storage";
import type { User, Workspace } from "@shared/schema";

declare global {
  namespace Express {
    interface User {
      id: number;
      clerkUserId?: string | null;
      platformRole: "none" | "super_admin";
      isPlatformOwner?: boolean;
      platformAdminConfigured?: boolean;
      appStatus: "active" | "suspended";
      googleId: string | null;
      email: string;
      name: string;
      avatarUrl: string | null;
      role: "everyone" | "user" | "manager" | "admin";
      pushPermission: "both" | "reprice_only" | "add_new_only" | "none";
      emailNotifications: boolean;
      createdAt: Date | null;
    }
    interface Request {
      workspace?: Workspace;
    }
  }
}

export function configurePassport() {
  passport.serializeUser((user: Express.User, done) => {
    done(null, user.id);
  });

  passport.deserializeUser(async (id: number, done) => {
    try {
      const user = await storage.getUserById(id);
      done(null, user ?? false);
    } catch (err) {
      done(err);
    }
  });

  const clientID = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientID || !clientSecret) {
    console.info("[Auth] Legacy Google OAuth is not configured; Clerk sign-in handles new sessions.");
    return;
  }

  // Use the preview domain in development and the published domain in production.
  const domain = process.env.NODE_ENV === "production"
    ? process.env.REPLIT_DOMAINS?.split(",")[0]
    : process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DOMAINS?.split(",")[0];
  const callbackURL = domain
    ? `https://${domain}/auth/google/callback`
    : `http://localhost:${process.env.PORT || 5000}/auth/google/callback`;

  console.log(`[Auth] Google OAuth callback URL: ${callbackURL}`);

  passport.use(
    new GoogleStrategy(
      {
        clientID,
        clientSecret,
        callbackURL,
        proxy: true,
        state: true,
      },
      async (_accessToken, _refreshToken, profile, done) => {
        try {
          const email = profile.emails?.[0]?.value ?? "";
          if (!profile.id || !email) {
            console.warn("[Auth] Google profile did not include a stable ID and email");
            return done(null, false);
          }
          const avatarUrl = profile.photos?.[0]?.value ?? undefined;
          const user = await storage.upsertUser({
            // Google profile.id is the stable OpenID Connect subject (sub).
            googleId: profile.id,
            email,
            name: profile.displayName || email,
            avatarUrl,
          });
          // Fire-and-forget login event — never block auth on this
          storage.logLoginEvent(user.id, user.email, user.name).catch(err =>
            console.error("[Auth] Failed to log login event:", err)
          );
          done(null, user);
        } catch (err) {
          console.error("[Auth] Google sign-in failed:", err);
          done(null, false);
        }
      }
    )
  );
}
