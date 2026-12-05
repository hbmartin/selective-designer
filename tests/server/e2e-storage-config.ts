import { rmSync } from 'node:fs';
import path from 'node:path';

/**
 * E2E runs keep their objects in their own folder, so a run never reads or
 * leaves files in the folder local development uses. The web server and the
 * Playwright process (fixtures) must agree on it, so both call this.
 */
export function configureE2EStorage(env: NodeJS.ProcessEnv = process.env) {
  const directory = path.resolve('.local-storage', 'e2e');
  const environment = {
    STORAGE_MODE: 'filesystem',
    LOCAL_STORAGE_DIR: directory,
  };
  Object.assign(env, environment);
  return { directory, environment };
}

/**
 * Start a run from an empty store. Only the web server, which owns it, calls
 * this. It is synchronous so it adds no step to the server's timed startup.
 */
export function resetE2EStorage(directory: string) {
  if (path.basename(directory) !== 'e2e') {
    throw new Error('E2E storage must use its own disposable folder');
  }
  rmSync(directory, { recursive: true, force: true });
}
