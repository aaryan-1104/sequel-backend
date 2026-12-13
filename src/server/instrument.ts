import "dotenv/config";
import * as Sentry from "@sentry/node";

const dsn = process.env.SENTRY_DSN?.trim();
const environment =
  process.env.SENTRY_ENVIRONMENT?.trim() ||
  process.env.VERCEL_ENV?.trim() ||
  process.env.NODE_ENV ||
  "development";
const release =
  process.env.SENTRY_RELEASE?.trim() ||
  (process.env.VERCEL_GIT_COMMIT_SHA
    ? `chronicle-backend@${process.env.VERCEL_GIT_COMMIT_SHA}`
    : undefined);

/**
 * Initialize Sentry error tracking and performance tracing once before
 * Express and database modules are evaluated (skipping isolated test runs).
 */
if (dsn && process.env.NODE_ENV !== "test" && !Sentry.isInitialized()) {
  Sentry.init({
    dsn,
    environment,
    ...(release ? { release } : {}),
    // Sample 100% locally / on preview for verification; 20% in production
    tracesSampleRate: environment === "production" ? 0.2 : 1.0,
  });
}

export { Sentry };
