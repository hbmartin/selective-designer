import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const runIdPattern = new RegExp(`^${uuid}$`, 'u');
const storePattern = new RegExp(`^(${uuid})-([1-9][0-9]{0,4})$`, 'u');
const parent = () => path.resolve('.local-storage', 'e2e', 'managed-v2');

export function configureE2EStorage(env: NodeJS.ProcessEnv = process.env) {
  const runId = env.E2E_STORAGE_RUN_ID ?? randomUUID();
  if (!runIdPattern.test(runId)) throw new Error('Invalid E2E storage run ID');
  Object.assign(env, {
    E2E_STORAGE_RUN_ID: runId,
    STORAGE_MODE: 'filesystem',
    VITE_OTEL_BROWSER_ENABLED: 'false',
  });
  return runId;
}

export function resolveE2ERunnerPort(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.E2E_RUNNER_PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

const isMissing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function directoryExists(directory: string) {
  try {
    return (await lstat(directory)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function managedRoot(root: string, create: boolean) {
  // Inspect each storage component so cleanup cannot traverse a symlink.
  for (const directory of [
    path.dirname(path.dirname(root)),
    path.dirname(root),
    root,
  ]) {
    if (create)
      await mkdir(directory).catch((error: unknown) => {
        if (
          !(
            error instanceof Error &&
            'code' in error &&
            error.code === 'EEXIST'
          )
        )
          throw error;
      });
    if (!(await directoryExists(directory))) return false;
  }
  return true;
}

async function bindGuard(port: number) {
  const guard = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    guard.once('error', reject);
    guard.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  return guard;
}

const closeGuard = (guard: Server) =>
  new Promise<void>((resolve, reject) =>
    guard.close((error) => (error ? reject(error) : resolve()))
  );

export async function removeStoppedE2EStores(runId?: string, root = parent()) {
  if (!(await managedRoot(root, false))) return 0;
  const entries = await readdir(root, { withFileTypes: true });
  let active = 0;
  for (const entry of entries) {
    const match = storePattern.exec(entry.name);
    if (!entry.isDirectory() || !match || (runId && runId !== match[1]))
      continue;
    const port = Number(match[2]);
    if (port > 65535) continue;
    // An occupied or otherwise untestable port gives no proof of shutdown.
    const guard = await bindGuard(port).catch(() => undefined);
    if (!guard) {
      active += 1;
      continue;
    }
    try {
      const directory = path.join(root, entry.name);
      if (
        (await managedRoot(root, false)) &&
        (await directoryExists(directory))
      ) {
        await rm(directory, { recursive: true, force: true });
      }
    } finally {
      await closeGuard(guard);
    }
  }
  return active;
}

export async function claimE2EStorage(runId: string, root = parent()) {
  if (!runIdPattern.test(runId)) throw new Error('Invalid E2E storage run ID');
  if (!(await managedRoot(root, true)))
    throw new Error('Invalid E2E storage root');
  await removeStoppedE2EStores(undefined, root);
  const guard = await bindGuard(0);
  guard.unref();
  const address = guard.address();
  if (!address || typeof address === 'string') {
    await closeGuard(guard);
    throw new Error('Could not reserve the E2E storage guard');
  }
  const directory = path.join(root, `${runId}-${address.port}`);
  try {
    await mkdir(directory);
  } catch (error) {
    await closeGuard(guard);
    throw error;
  }
  return {
    directory,
    async release() {
      try {
        await rm(directory, { recursive: true, force: true });
      } finally {
        await closeGuard(guard);
      }
    },
  };
}

/** Playwright workers inherit the run ID and find the directory held by the webserver. */
export async function resolveE2EStorageDirectory(
  runId = process.env.E2E_STORAGE_RUN_ID
) {
  const root = parent();
  if (runId && runIdPattern.test(runId) && (await managedRoot(root, false))) {
    const entries = await readdir(root, { withFileTypes: true });
    const candidates = entries.filter(
      (entry) =>
        entry.isDirectory() && storePattern.exec(entry.name)?.[1] === runId
    );
    if (candidates.length === 1) return path.join(root, candidates[0]!.name);
  }
  throw new Error(
    'Expected one filesystem store for the active Playwright run'
  );
}
