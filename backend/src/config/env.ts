import "dotenv/config";

import { z } from "zod";

export const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  DATABASE_URL: z
    .string()
    .url()
    .refine(
      (value) => value.startsWith("postgresql://") || value.startsWith("postgres://"),
      "DATABASE_URL must be a PostgreSQL connection URL",
    ),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(5_000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  JWT_ACCESS_SECRET: z.string().min(64, "JWT_ACCESS_SECRET must contain at least 64 characters"),
  JWT_ACCESS_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  REFRESH_COOKIE_NAME: z.string().min(1).default("gnat_refresh_token"),
  MEMBER_REFRESH_COOKIE_NAME: z.string().min(1).default("gnat_member_refresh_token"),
  MEMBER_ACCESS_TTL_MINUTES: z.coerce.number().int().min(1).max(30).default(10),
  MEMBER_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  MEMBER_PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  STAFF_PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  SMS_PROVIDER: z.enum(["CONSOLE"]).default("CONSOLE"),
  EMAIL_PROVIDER: z.enum(["DEV", "SMTP"]).default("DEV"),
  SMTP_HOST: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  SMTP_USER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  SMTP_PASS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  EMAIL_FROM_NAME: z.string().trim().min(1).default("GNAT Supreme"),
  EMAIL_FROM_ADDRESS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().email().optional(),
  ),
  API_DOCS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).optional(),
  LOG_FILE: z.string().trim().min(1).default("logs/app.log"),
  FRONTEND_ORIGIN: z.string().url(),
  // Extra hostnames allowed to make credentialed API requests alongside FRONTEND_ORIGIN -- e.g. a
  // second domain that serves the exact same frontend build. Comma-separated exact origins
  // (scheme + host[:port], no path). FRONTEND_ORIGIN itself stays the single source of truth for
  // building absolute links (password reset emails, etc.), so this never replaces it.
  FRONTEND_ORIGIN_ALIASES: z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z
      .string()
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .refine(
        (origins) => origins.every((origin) => z.string().url().safeParse(origin).success),
        "FRONTEND_ORIGIN_ALIASES must be a comma-separated list of valid origin URLs",
      )
      .optional(),
  ),
  UPLOAD_DIR: z.string().trim().min(1).default("uploads"),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().int().min(1).max(51).default(10),
  // Optional outside production: with it unset, the app runs background jobs (member/Report 20
  // imports) inline in the API process instead of via BullMQ+Redis+a separate worker process —
  // see queues/import.queue.ts. Caching (lib/cache.ts) already degrades to a PostgreSQL fallback
  // without Redis, so this is the only thing that actually needs it locally.
  REDIS_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .url()
      .refine(
        (value) => value.startsWith("redis://") || value.startsWith("rediss://"),
        "REDIS_URL must be a redis:// or rediss:// connection URL",
      )
      .optional(),
  ),
  AUTH_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(300).default(30),
  READ_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
  SLOW_REQUEST_THRESHOLD_MS: z.coerce.number().int().min(100).max(60_000).default(750),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
  MANKRADO_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  MANKRADO_MODE: z.enum(["HOSTED_FORM", "API"]).default("API"),
  MANKRADO_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().default("https://mankradotest.milifeghana.com/gnatsupreme/"),
  ),
  MANKRADO_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  // Gates the external, API-key-authenticated member-lookup endpoint (modules/external) --
  // dark (unmounted) by default so this cross-boundary, lower-trust surface only exists once a
  // real partner key has been issued.
  EXTERNAL_API_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  EXTERNAL_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(32).optional(),
  ),
});

const result = environmentSchema.safeParse(process.env);

if (!result.success) {
  const problems = result.error.issues.map((issue) => ({
    variable: issue.path.join("."),
    message: issue.message,
  }));

  console.error("Invalid environment configuration:", problems);
  throw new Error("Application environment validation failed");
}

if (result.success && result.data.MANKRADO_ENABLED && !result.data.MANKRADO_BASE_URL) {
  throw new Error("MANKRADO_BASE_URL is required when the Mankrado integration is enabled");
}

if (result.success && result.data.NODE_ENV === "production" && !result.data.REDIS_URL) {
  throw new Error("REDIS_URL is required in production");
}

if (result.success && result.data.EXTERNAL_API_ENABLED && !result.data.EXTERNAL_API_KEY) {
  throw new Error("EXTERNAL_API_KEY is required when the external member API is enabled");
}

if (
  result.success &&
  result.data.EMAIL_PROVIDER === "SMTP" &&
  (!result.data.SMTP_HOST ||
    !result.data.SMTP_USER ||
    !result.data.SMTP_PASS ||
    !result.data.EMAIL_FROM_ADDRESS)
) {
  throw new Error(
    "SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_FROM_ADDRESS are required when EMAIL_PROVIDER=SMTP",
  );
}

if (
  result.success &&
  result.data.EMAIL_PROVIDER === "SMTP" &&
  (!result.data.SMTP_HOST ||
    !result.data.SMTP_USER ||
    !result.data.SMTP_PASS ||
    !result.data.EMAIL_FROM_ADDRESS)
) {
  throw new Error(
    "SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_FROM_ADDRESS are required when EMAIL_PROVIDER=SMTP",
  );
}

export const env = result.data;
