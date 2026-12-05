import {
  createMigrationDbClient,
  migrateDatabase,
} from '@/modules/kernel/infrastructure/db/migrate';

import { resolveNativeTestDatabaseUrl } from './native-test-database';
import { createPgliteTestDatabase } from './pglite';

/** Only explicitly named disposable databases may be truncated. */
export async function createRecoveryTestDatabase() {
  const databaseUrl = resolveNativeTestDatabaseUrl();
  if (!databaseUrl) return createPgliteTestDatabase();
  const migration = await createMigrationDbClient({
    databaseUrl,
    driver: 'node-pg',
  });
  try {
    await migrateDatabase(migration);
  } finally {
    await migration.$close();
  }
  return createPgliteTestDatabase({ databaseUrl });
}
