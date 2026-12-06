import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

/** The Playwright process supplies the same ID to its workers and server. */
export function configureE2EStorage(env: NodeJS.ProcessEnv = process.env) {
  const runId = env.E2E_STORAGE_RUN_ID ?? randomUUID();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(runId)) {
    throw new Error('Invalid E2E storage run ID');
  }
  const directory = path.resolve('.local-storage', 'e2e', runId);
  const environment = {
    STORAGE_MODE: 'filesystem',
    LOCAL_STORAGE_DIR: directory,
    VITE_OTEL_BROWSER_ENABLED: 'false',
  };
  Object.assign(env, environment);
  return { runId, directory };
}

export function claimE2EStorage(directory: string) {
  mkdirSync(path.dirname(directory), { recursive: true });
  // Only clean up directories this server created.
  mkdirSync(directory);
  return () => rmSync(directory, { recursive: true, force: true });
}
