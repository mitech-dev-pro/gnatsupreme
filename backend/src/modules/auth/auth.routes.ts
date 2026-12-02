import argon2 from "argon2";
import { Router, type Request, type Response } from "express";

import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import { z } from "zod";

import { invalidateStaffAuth } from "../../lib/auth-cache.js";
import { authenticate, type AuthenticatedUser } from "../../middleware/authenticate.js";
import { staffPasswordSchema } from "../users/user.schemas.js";
import { loginRateLimiter, refreshRateLimiter } from "../../middleware/rate-limit.js";
import { loginSchema } from "./auth.schemas.js";
import { recordAudit } from "../audit/audit.service.js";
import {
  createAccessToken,
  createRefreshToken,
  hashRefreshToken,
  refreshTokenExpiresAt,
} from "./auth.tokens.js";

export const authRouter = Router();

const publicUserSelect = {
  id: true,
  fullName: true,
  email: true,
  role: true,
  regionId: true,
  districtId: true,
} as const;

const refreshCookieOptions = {
  httpOnly: true,
  // SameSite=None requires Secure regardless of environment -- always true, since a cookie
  // that needs cross-site delivery only makes sense over HTTPS anyway (Chrome exempts
  // http://localhost from the Secure requirement, so local dev is unaffected).
  secure: true,
  // "None", not "Lax" -- the frontend and API are commonly deployed on different registrable
  // domains, and Chrome blocks a Lax Set-Cookie outright when the response is cross-site and
  // isn't a top-level navigation, so Lax silently dropped this cookie in that topology.
  sameSite: "none" as const,
  // Not scoped to "/api/auth" -- that couples the cookie to wherever a given deployment's
  // reverse proxy happens to mount the API, which broke refresh entirely on a deployment whose
  // proxy used a different prefix even though every other (Bearer-token) request worked fine.
  path: "/",
};

function setRefreshCookie(response: Response, token: string) {
  response.cookie(env.REFRESH_COOKIE_NAME, token, {
    ...refreshCookieOptions,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1_000,
  });
}

function clientMetadata(request: Request) {
  return {
    userAgent: request.get("user-agent")?.slice(0, 500),
    ipAddress: request.ip?.slice(0, 64),
  };
}

authRouter.post("/login", loginRateLimiter, async (request, response) => {
  const parsed = loginSchema.safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: "Invalid request",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: parsed.data.email },
      omit: { passwordHash: false },
    });
    const passwordMatches = user
      ? await argon2.verify(user.passwordHash, parsed.data.password)
      : false;

    if (!user || !user.isActive || !passwordMatches) {
      await recordAudit({
        request,
        actorEmail: parsed.data.email,
        action: "LOGIN_FAILED",
        entityType: "AUTH",
        description: `Failed login attempt for ${parsed.data.email}`,
      });
      response.status(401).json({ success: false, message: "Invalid email or password" });
      return;
    }

    const refreshToken = createRefreshToken();
    await prisma.refreshToken.create({
      data: {
        tokenHash: hashRefreshToken(refreshToken),
        userId: user.id,
        expiresAt: refreshTokenExpiresAt(),
        ...clientMetadata(request),
      },
    });

    setRefreshCookie(response, refreshToken);
    await recordAudit({
      request,
      actor: user,
      action: "LOGIN_SUCCEEDED",
      entityType: "USER",
      entityId: user.id,
      description: `${user.fullName} signed in`,
    });
    response.status(200).json({
      success: true,
      accessToken: await createAccessToken(user.id),
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        regionId: user.regionId,
        districtId: user.districtId,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Staff login failed");
    response.status(500).json({ success: false, message: "Unable to sign in" });
  }
});

authRouter.post("/refresh", refreshRateLimiter, async (request, response) => {
  const currentToken = request.cookies[env.REFRESH_COOKIE_NAME] as string | undefined;

  if (!currentToken) {
    response.status(401).json({ success: false, message: "Refresh session required" });
    return;
  }

  const currentTokenHash = hashRefreshToken(currentToken);

  try {
    const session = await prisma.refreshToken.findUnique({
      where: { tokenHash: currentTokenHash },
      include: { user: { select: { ...publicUserSelect, isActive: true } } },
    });

    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      !session.user.isActive
    ) {
      response.clearCookie(env.REFRESH_COOKIE_NAME, refreshCookieOptions);
      response.status(401).json({ success: false, message: "Refresh session is invalid" });
      return;
    }

    const nextToken = createRefreshToken();
    const rotated = await prisma.$transaction(async (transaction) => {
      const revoked = await transaction.refreshToken.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      if (revoked.count !== 1) return false;

      await transaction.refreshToken.create({
        data: {
          tokenHash: hashRefreshToken(nextToken),
          userId: session.userId,
          expiresAt: refreshTokenExpiresAt(),
          ...clientMetadata(request),
        },
      });
      return true;
    });

    if (!rotated) {
      response.clearCookie(env.REFRESH_COOKIE_NAME, refreshCookieOptions);
      response.status(401).json({ success: false, message: "Refresh session is invalid" });
      return;
    }

    setRefreshCookie(response, nextToken);
    await recordAudit({
      request,
      actor: session.user,
      action: "SESSION_REFRESHED",
      entityType: "USER",
      entityId: session.user.id,
      description: `${session.user.fullName} refreshed a session`,
    });
    response.status(200).json({
      success: true,
      accessToken: await createAccessToken(session.user.id),
      user: {
        id: session.user.id,
        fullName: session.user.fullName,
        email: session.user.email,
        role: session.user.role,
        regionId: session.user.regionId,
        districtId: session.user.districtId,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Staff token refresh failed");
    response.status(500).json({ success: false, message: "Unable to refresh session" });
  }
});

authRouter.post("/logout", async (request, response) => {
  const token = request.cookies[env.REFRESH_COOKIE_NAME] as string | undefined;

  try {
    if (token) {
      await prisma.refreshToken.updateMany({
        where: { tokenHash: hashRefreshToken(token), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    response.clearCookie(env.REFRESH_COOKIE_NAME, refreshCookieOptions);
    await recordAudit({
      request,
      action: "LOGOUT",
      entityType: "AUTH",
      description: "A refresh session was signed out",
    });
    response.status(200).json({ success: true, message: "Signed out successfully" });
  } catch (error) {
    logger.error({ err: error }, "Staff logout failed");
    response.status(500).json({ success: false, message: "Unable to sign out" });
  }
});

authRouter.get("/me", authenticate, (_request, response) => {
  response.status(200).json({ success: true, user: response.locals.user });
});

// The signed-in staff member's own account, for the Profile page. Any role may read its own
// record; managing other accounts stays behind /api/users.
authRouter.get("/profile", authenticate, async (_request, response) => {
  const current = response.locals.user as AuthenticatedUser;
  const profile = await prisma.user.findUnique({
    where: { id: current.id },
    select: {
      ...publicUserSelect,
      createdAt: true,
      region: { select: { id: true, name: true } },
      district: { select: { id: true, name: true } },
    },
  });
  if (!profile) {
    response.status(404).json({ success: false, message: "Account not found" });
    return;
  }
  response.json({ success: true, data: profile });
});

const changeOwnPasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  newPassword: staffPasswordSchema,
});

authRouter.patch("/password", authenticate, async (request, response) => {
  const parsed = changeOwnPasswordSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Invalid request",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const current = response.locals.user as AuthenticatedUser;
  const user = await prisma.user.findUnique({
    where: { id: current.id },
    omit: { passwordHash: false },
  });
  if (!user || !(await argon2.verify(user.passwordHash, parsed.data.currentPassword))) {
    response.status(400).json({
      success: false,
      message: "Your current password is incorrect",
      errors: [{ field: "currentPassword", message: "Your current password is incorrect" }],
    });
    return;
  }
  if (await argon2.verify(user.passwordHash, parsed.data.newPassword)) {
    response.status(400).json({
      success: false,
      message: "Choose a password different from your current one",
      errors: [
        { field: "newPassword", message: "Choose a password different from your current one" },
      ],
    });
    return;
  }

  // Sign out every other session but keep this browser signed in.
  const currentToken = request.cookies[env.REFRESH_COOKIE_NAME] as string | undefined;
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await argon2.hash(parsed.data.newPassword, {
          type: argon2.argon2id,
          memoryCost: 19_456,
          timeCost: 2,
          parallelism: 1,
        }),
      },
    }),
    prisma.refreshToken.updateMany({
      where: {
        userId: user.id,
        revokedAt: null,
        ...(currentToken ? { tokenHash: { not: hashRefreshToken(currentToken) } } : {}),
      },
      data: { revokedAt: new Date() },
    }),
  ]);
  await invalidateStaffAuth(user.id);
  await recordAudit({
    request,
    actor: current,
    action: "USER_PASSWORD_CHANGED",
    entityType: "USER",
    entityId: user.id,
    description: `${user.fullName} changed their own password`,
    regionId: user.regionId,
    districtId: user.districtId,
  });
  response.json({
    success: true,
    message: "Password updated; your other sessions were signed out",
  });
});
