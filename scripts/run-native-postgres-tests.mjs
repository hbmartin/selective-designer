#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Live check against a real Postgres. Local development and CI use PGlite,
 * which runs every connection in one session, so nothing there proves row
 * locks, advisory locks or recovery under contention. Run this against a
 * disposable Postgres (for example a Neon branch) before deploying a change
 * to locking, transactions, migrations or recovery.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ENV_NAME = 'RECOVERY_TEST_DATABASE_URL';
const integrationRoot = 'tests/integration';

if (!process.env[ENV_NAME]?.trim()) {
  console.error(
    `${ENV_NAME} is not set.\n\nPoint it at a direct (not pooled) connection to a disposable Postgres database whose name starts with selective_designer_recovery_test_. Every table in it is truncated.\n\n  ${ENV_NAME}=postgres://user:password@host/selective_designer_recovery_test_1 pnpm test:integration:postgres`
  );
  process.exit(2);
}

const listFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filePath = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(filePath) : [filePath];
  });

/** Ordinary integration files with cases that only run on a real Postgres. */
const gatedFiles = listFiles(integrationRoot)
  .filter(
    (file) =>
      /\.integration\.test\.[cm]?[jt]sx?$/u.test(file) &&
      !/\.postgres\.integration\.test\./u.test(file) &&
      /RECOVERY_TEST_DATABASE_URL|createRecoveryTestDatabase/u.test(
        readFileSync(file, 'utf8')
      )
  )
  .sort();

const extraArgs = process.argv.slice(2);
const runs = [
  ['run', '--config', 'vitest.postgres.config.ts', ...extraArgs],
  ['run', '--project=integration', ...gatedFiles, ...extraArgs],
];

for (const args of runs) {
  const result = spawnSync('vitest', args, {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
