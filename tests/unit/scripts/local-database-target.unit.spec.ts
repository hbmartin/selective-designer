import { resolveNativeTestDatabaseUrl } from '@tests/server/native-test-database';
import { describe, expect, it } from 'vitest';

import {
  isLocalDatabaseUrl,
  LOCAL_DATABASE_URL,
  usesLocalDatabase,
} from '../../../scripts/lib/local-database-target.mjs';

describe('local database target', () => {
  it.each([
    LOCAL_DATABASE_URL,
    'postgresql://anyone@localhost:54330/postgres',
    'postgres://127.0.0.1:54330/other',
  ])('recognises %s as the local PGlite server', (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(true);
  });

  it.each([
    undefined,
    '',
    'not a url',
    'postgres://startui:startui@localhost:5432/startui',
    'postgres://user@db.example.com:54330/postgres',
    'http://127.0.0.1:54330/postgres',
    // The disposable E2E database has its own port.
    'postgres://e2e@127.0.0.1:54329/postgres',
  ])('leaves %s alone', (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(false);
  });

  it('requires a separate migration connection to be local too', () => {
    expect(usesLocalDatabase({ DATABASE_URL: LOCAL_DATABASE_URL })).toBe(true);
    expect(
      usesLocalDatabase({
        DATABASE_URL: LOCAL_DATABASE_URL,
        DATABASE_MIGRATION_URL: '',
      })
    ).toBe(true);
    expect(
      usesLocalDatabase({
        DATABASE_URL: LOCAL_DATABASE_URL,
        DATABASE_MIGRATION_URL: 'postgres://user@db.example.com/app',
      })
    ).toBe(false);
    expect(
      usesLocalDatabase({ DATABASE_URL: 'postgres://user@db.example.com/app' })
    ).toBe(false);
  });
});

describe('native test database guard', () => {
  const resolve = (url: string | undefined) =>
    resolveNativeTestDatabaseUrl({ RECOVERY_TEST_DATABASE_URL: url });

  it('is unset by default, so tests fall back to PGlite', () => {
    expect(resolve(undefined)).toBeUndefined();
    expect(resolve('  ')).toBeUndefined();
  });

  it.each([
    'postgres://postgres@127.0.0.1:5432/selective_designer_recovery_test_local',
    'postgresql://user:secret@ep-quiet-1.eu-west-2.aws.neon.tech/selective_designer_recovery_test_ci?sslmode=require&channel_binding=require',
  ])('accepts the disposable database %s', (url) => {
    expect(resolve(url)).toBe(url);
  });

  it.each([
    ['another database name', 'postgres://u@127.0.0.1/selective_designer'],
    [
      'the bare prefix',
      'postgres://u@127.0.0.1/selective_designer_recovery_test_',
    ],
    [
      'a pooled connection',
      'postgres://u@ep-quiet-1-pooler.neon.tech/selective_designer_recovery_test_ci',
    ],
    [
      'unexpected options',
      'postgres://u@127.0.0.1/selective_designer_recovery_test_a?options=-c%20x',
    ],
    [
      'another protocol',
      'mysql://u@127.0.0.1/selective_designer_recovery_test_a',
    ],
    ['a malformed URL', 'selective_designer_recovery_test_a'],
  ])('refuses %s', (_label, url) => {
    expect(() => resolve(url)).toThrow(/disposable Postgres database/u);
  });
});
