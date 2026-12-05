/**
 * The local development database is PGlite: Postgres running inside a Node
 * process, kept in a folder and served on a loopback port. `DATABASE_URL`
 * selects it by pointing at that port; any other URL is a real database that
 * these helpers leave alone.
 */
export const LOCAL_DATABASE_HOST = '127.0.0.1';
export const LOCAL_DATABASE_PORT = 54330;
export const LOCAL_DATABASE_DIRECTORY = '.local-database';
// PGlite accepts any user and needs no password.
export const LOCAL_DATABASE_URL = `postgres://local@${LOCAL_DATABASE_HOST}:${LOCAL_DATABASE_PORT}/postgres`;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/** True only for a URL that addresses the local PGlite server. */
export function isLocalDatabaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.port === String(LOCAL_DATABASE_PORT)
  );
}

/**
 * Whether commands in this environment use the local PGlite server. Migrations
 * may name their own connection, so both URLs must address it.
 */
export function usesLocalDatabase(env) {
  return (
    isLocalDatabaseUrl(env.DATABASE_URL) &&
    (!env.DATABASE_MIGRATION_URL ||
      isLocalDatabaseUrl(env.DATABASE_MIGRATION_URL))
  );
}
