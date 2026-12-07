import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";

import { env } from "./config/env.js";
import { openApiDocument } from "./docs/openapi.js";
import { logger, requestLogger } from "./lib/logger.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { prisma } from "./lib/prisma.js";
import { apiRateLimiter } from "./middleware/rate-limit.js";
import { logSlowRequests } from "./middleware/slow-request.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { districtRouter, regionRouter } from "./modules/geography/geography.routes.js";
import { userRouter } from "./modules/users/user.routes.js";
import { memberRouter } from "./modules/members/member.routes.js";
import { fileRouter, memberFileRouter } from "./modules/files/file.routes.js";
import { auditRouter } from "./modules/audit/audit.routes.js";
import { transferRouter } from "./modules/transfers/transfer.routes.js";
import { claimsRouter } from "./modules/claims/claims.routes.js";
import { importRouter } from "./modules/imports/import.routes.js";
import { memberImportRouter } from "./modules/imports/member-import.routes.js";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes.js";
import { reportRouter } from "./modules/reports/report.routes.js";
import { benefitRouter } from "./modules/benefits/benefit.routes.js";
import { changeRequestRouter, memberWorkflowRouter } from "./modules/workflows/workflow.routes.js";
import { memberAuthRouter } from "./modules/member-auth/member-auth.routes.js";
import { memberPortalRouter } from "./modules/member-portal/member-portal.routes.js";
import { notificationRouter } from "./modules/notifications/notification.routes.js";
import { memberNotificationRouter } from "./modules/notifications/member-notification.routes.js";
import { publicSettingsRouter, settingsRouter } from "./modules/settings/settings.routes.js";
import { externalRouter } from "./modules/external/external.routes.js";

export const app = express();

app.use(requestLogger);
app.use(logSlowRequests);

if (env.API_DOCS_ENABLED) {
  app.get("/api/openapi.json", (_request, response) => response.json(openApiDocument));
  app.use(
    "/api/docs",
    helmet({ contentSecurityPolicy: false }),
    swaggerUi.serve,
    swaggerUi.setup(openApiDocument),
  );
}

if (env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

app.use(helmet());
const allowedOrigins = new Set([env.FRONTEND_ORIGIN, ...(env.FRONTEND_ORIGIN_ALIASES ?? [])]);
app.use(
  cors({
    origin: (origin, callback) => {
      callback(null, !origin || allowedOrigins.has(origin));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Requested-With"],
  }),
);
app.use("/api", apiRateLimiter);
app.use(cookieParser());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.use("/api/auth", authRouter);
app.use("/api/regions", regionRouter);
app.use("/api/districts", districtRouter);
app.use("/api/users", userRouter);
app.use("/api/members", memberRouter);
app.use("/api/members", memberFileRouter);
app.use("/api/files", fileRouter);
app.use("/api/audit-logs", auditRouter);
app.use("/api/transfers", transferRouter);
app.use("/api/claims", claimsRouter);
app.use("/api/imports", memberImportRouter);
app.use("/api/imports", importRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/reports", reportRouter);
app.use("/api/benefits", benefitRouter);
app.use("/api/members", memberWorkflowRouter);
app.use("/api/change-requests", changeRequestRouter);
app.use("/api/member-auth", memberAuthRouter);
app.use("/api/member-portal", memberPortalRouter);
if (env.EXTERNAL_API_ENABLED) {
  app.use("/api/external", externalRouter);
}
app.use("/api/notifications", notificationRouter);
app.use("/api/member-portal", memberNotificationRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/public/settings", publicSettingsRouter);

app.get("/api/health", async (_request, response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;

    response.status(200).json({
      success: true,
      message: "GNAT Supreme Care API is running",
      database: "connected",
    });
  } catch (error) {
    logger.error({ err: error }, "Database health check failed");

    response.status(503).json({
      success: false,
      message: "GNAT Supreme Care API is unavailable",
      database: "disconnected",
    });
  }
});

app.use(notFoundHandler);
app.use(errorHandler);
