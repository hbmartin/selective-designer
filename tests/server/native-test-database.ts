const DATABASE_NAME_PREFIX = '/selective_designer_recovery_test_';
/** Connection options a managed Postgres (for example a Neon branch) needs. */
const ALLOWED_OPTIONS = new Set(['sslmode', 'channel_binding']);

export const NATIVE_TEST_DATABASE_ENV = 'RECOVERY_TEST_DATABASE_URL';

export const NATIVE_TEST_DATABASE_HELP = `Set ${NATIVE_TEST_DATABASE_ENV} to a direct (not pooled) connection to a disposable Postgres database whose name starts with selective_designer_recovery_test_. Its tables are truncated.`;

/**
 * The real Postgres that the live locking and recovery checks run against, or
 * `undefined` when none is configured. These tests truncate every table, so
 * only a database explicitly named as disposable is accepted. The host may be
 * remote: there is no local Postgres to rely on.
 */
export function resolveNativeTestDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const databaseUrl = env[NATIVE_TEST_DATABASE_ENV]?.trim();
  if (!databaseUrl) return undefined;
  let target: URL;
  try {
    target = new URL(databaseUrl);
  } catch {
    throw new Error(NATIVE_TEST_DATABASE_HELP);
  }
  if (
    !['postgres:', 'postgresql:'].includes(target.protocol) ||
    !target.pathname.startsWith(DATABASE_NAME_PREFIX) ||
    target.pathname.length === DATABASE_NAME_PREFIX.length ||
    target.hostname.includes('pooler') ||
    [...target.searchParams.keys()].some((key) => !ALLOWED_OPTIONS.has(key))
  ) {
    throw new Error(NATIVE_TEST_DATABASE_HELP);
  }
  return databaseUrl;
}
