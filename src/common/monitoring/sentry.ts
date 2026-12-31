import * as Sentry from '@sentry/node';

/**
 * Error tracking, real-or-mock (the codebase's standard integration pattern):
 * when SENTRY_DSN is set, exceptions are reported to Sentry; otherwise every
 * call here is a safe no-op. Sentry.init MUST run before the app's module graph
 * is imported, so this module is imported at the very top of main.ts / worker.ts
 * (right after dotenv, so the DSN is in process.env).
 */
const dsn = process.env.SENTRY_DSN;

export const sentryEnabled = Boolean(dsn);

const PII_HEADER_DENY = ['forwarded', '-ip', 'remote-', 'via', '-user'];

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? 'development',
    release: process.env.SENTRY_RELEASE,
    // 0 = no performance tracing by default; raise to sample transactions.
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0'),
    // Sentry v11 replaced sendDefaultPii with dataCollection, whose unset default
    // collects MORE than v10 did. Pin the documented v10 baseline
    // (docs.sentry.io …/migration/v10-to-v11, "Keeping the v10 collection defaults").
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: PII_HEADER_DENY },
        response: { deny: PII_HEADER_DENY },
      },
      httpBodies: [],
      urlQueryParams: { deny: PII_HEADER_DENY },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      graphQL: { document: false, variables: false },
    },
    // v11 attaches a synthetic stack to non-Error values; keep the v10 behaviour.
    attachStacktrace: false,
  });
}

/** Report an exception (no-op when Sentry is disabled). */
export function captureException(
  error: unknown,
  context?: Record<string, unknown>,
): void {
  if (!sentryEnabled) return;
  Sentry.captureException(error, context ? { extra: context } : undefined);
}
