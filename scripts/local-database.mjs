#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Local development database.
 *
 *   serve          Run the PGlite server until stopped (`pnpm dev` does this).
 *   run-ready -- <cmd>  Wait for this checkout's server and run a command.
 *   run -- <cmd>   Run a command with the database available: use the running
 *                  server, or start one for the length of the command.
 *   reset          Delete the local database so the next start recreates it.
 *
 * Every command does nothing special when `DATABASE_URL` names another
 * database: `serve` returns at once and `run` just runs the command.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  checkoutIdentity,
  claimLocalDatabase,
  LEASE_CLOSED,
  leaseLocalDatabase,
  requireUnusedDatabasePort,
} from './lib/local-database-ownership.mjs';
import { prepareLocalDatabaseSeed } from './lib/local-database-seed.mjs';
import {
  LOCAL_DATABASE_DIRECTORY,
  LOCAL_DATABASE_HOST,
  LOCAL_DATABASE_PORT,
  usesLocalDatabase,
} from './lib/local-database-target.mjs';
import { oneConnectionAtATime } from './lib/pglite-one-connection-at-a-time.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, LOCAL_DATABASE_DIRECTORY);
const dataDirectory = path.join(directory, 'data');
const ownerLog = path.join(directory, 'owner.log');
// A start that fails before taking ownership keeps its output here.
const failedStartLog = path.join(directory, 'failed-start.log');
const STARTUP_LOG = /^owner-start-[a-f0-9-]+\.log$/u;
const checkout = checkoutIdentity(root);
const WAIT_TIMEOUT_MS = 120_000;
const STARTUP_STDERR_LIMIT = 4 * 1024;

const log = (message) => console.log(`[local-database] ${message}`);
const withLog = (message, file) => `${message} See ${file}.`;
const withOwnerLog = (message) => withLog(message, ownerLog);
const reportOwner = (message) => console.error(`[local-database] ${message}`);

const runChild = (command, args, env, { lease, stdio = 'inherit' } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio, env });
    let killTimer;
    let lostOwnership = false;
    const stopChild = (signal = 'SIGTERM') => {
      if (killTimer) return;
      child.kill(signal);
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      killTimer.unref();
    };
    const lostLease = () => {
      lostOwnership = true;
      stopChild();
    };
    const interrupt = () => stopChild('SIGINT');
    const terminate = () => stopChild('SIGTERM');
    lease?.once('close', lostLease);
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    if (lease?.destroyed) lostLease();
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (killTimer) clearTimeout(killTimer);
      lease?.off('close', lostLease);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (lostOwnership)
        reject(
          new Error(
            withOwnerLog(
              'The local database owner exited while the command was running.'
            )
          )
        );
      else resolve({ code, signal });
    });
  });

const runSetupScript = async (script, env) => {
  const { code, signal } = await runChild(
    process.execPath,
    [path.join(root, 'run-jiti.js'), path.join(root, script)],
    env,
    { stdio: ['ignore', 1, 2] }
  );
  if (code !== 0) {
    throw new Error(
      `${script} failed (${signal ? `signal ${signal}` : `exit ${code}`})`
    );
  }
};

/**
 * Open the database, bring its schema up to date, and only then listen on the
 * public port, so an open port always means a ready database. Setup runs
 * against a private port first.
 */
const startServer = async () => {
  await requireUnusedDatabasePort();
  const [{ PGlite }, { PGLiteSocketServer }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite-socket'),
  ]);
  const seed = prepareLocalDatabaseSeed(directory);
  const database = new PGlite(dataDirectory);

  const listen = async (port) => {
    const server = new PGLiteSocketServer({
      // Every connection shares the one session: keep each query whole.
      db: oneConnectionAtATime(database),
      host: LOCAL_DATABASE_HOST,
      port,
      // The app, the workflow runtime and each CLI script keep their own
      // pool; a connection over the limit is refused, not queued.
      maxConnections: 64,
    });
    await server.start();
    return server;
  };

  let server;
  try {
    await database.waitReady;
    const setup = await listen(0);
    try {
      const setupUrl = `postgres://local@${setup.getServerConn()}/postgres`;
      const env = {
        ...process.env,
        DATABASE_URL: setupUrl,
        DATABASE_DRIVER: 'node-pg',
        DATABASE_MIGRATION_URL: setupUrl,
        DATABASE_MIGRATION_DRIVER: 'node-pg',
      };
      await runSetupScript(
        'src/modules/kernel/infrastructure/db/migrate-cli.ts',
        env
      );
      if (seed.pending) {
        reportOwner('New database: adding the local sign-in accounts.');
        await runSetupScript('drizzle/seed/index.ts', env);
        seed.complete();
      }
    } finally {
      await setup.stop();
    }
    server = await listen(LOCAL_DATABASE_PORT);
  } catch (error) {
    await database.close().catch(() => {});
    throw error;
  }

  let stopping;
  return () => {
    stopping ??= (async () => {
      try {
        await server.stop();
      } finally {
        await database.close();
      }
    })();
    return stopping;
  };
};

/** Remove startup logs left by owners whose launchers stopped waiting. */
const removeStaleStartupLogs = (current) => {
  const cutoff = Date.now() - WAIT_TIMEOUT_MS;
  for (const name of readdirSync(directory)) {
    if (name === current || !STARTUP_LOG.test(name)) continue;
    const file = path.join(directory, name);
    const stats = lstatSync(file, { throwIfNoEntry: false });
    if (stats?.isFile() && stats.mtimeMs < cutoff)
      rmSync(file, { force: true });
  }
};

/**
 * The owner moves its startup log to owner.log once it owns the database. If
 * it fails before then, the log stays for the launcher to keep.
 */
const own = async () => {
  const [candidate] = command;
  if (!STARTUP_LOG.test(candidate ?? ''))
    throw new Error('Missing local database startup log.');
  const startupLog = path.join(directory, candidate);
  const owner = await claimLocalDatabase(checkout, undefined, reportOwner);
  if (!owner) {
    // Another owner is running: this start has nothing to report.
    rmSync(startupLog, { force: true });
    return 0;
  }
  try {
    // Reset can remove the candidate before it acquires ownership.
    if (!lstatSync(startupLog, { throwIfNoEntry: false })) {
      await owner.close();
      return 0;
    }
    removeStaleStartupLogs(candidate);
    const previous = lstatSync(ownerLog, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile())
        throw new Error(`Expected a file at ${ownerLog}.`);
      renameSync(ownerLog, `${ownerLog}.1`);
    }
    // The owner and setup children keep writing to the same file descriptor.
    renameSync(startupLog, ownerLog);
    reportOwner('Starting.');
    const stop = await startServer();
    const shutdownFailed = (error) => {
      reportOwner(error.message);
      process.exitCode = 1;
    };
    let terminating = false;
    const terminate = (signal) => {
      if (terminating) {
        // A repeated signal means the graceful shutdown is stuck.
        reportOwner(
          `${signal} again during shutdown: exiting without finishing it.`
        );
        process.exit(1);
      }
      terminating = true;
      owner.stopLeases();
      void stop()
        .catch(shutdownFailed)
        .finally(() => owner.close())
        .catch(shutdownFailed);
    };
    process.on('SIGINT', terminate);
    process.on('SIGTERM', terminate);
    reportOwner('Ready.');
    owner.ready(stop);
  } catch (error) {
    reportOwner(error.message);
    await owner.close();
    return 1;
  }
};

const startupExcerpt = (fd) => {
  try {
    const { size } = fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, STARTUP_STDERR_LIMIT));
    const length = readSync(fd, tail, 0, tail.length, size - tail.length);
    let start = 0;
    while (start < length && (tail[start] & 0xc0) === 0x80) start += 1;
    return tail.toString('utf8', start, length).trim();
  } catch {
    return '';
  }
};

/**
 * Name the log that holds a failed owner's output. An owner that got as far
 * as owning the database moved its startup log to owner.log. Otherwise the
 * startup log becomes the one failed-start log, replacing an older one.
 */
const keepFailedStartLog = (startupLog) => {
  if (!lstatSync(startupLog, { throwIfNoEntry: false })) return ownerLog;
  try {
    renameSync(startupLog, failedStartLog);
    return failedStartLog;
  } catch {
    return startupLog;
  }
};

function launchOwner() {
  const candidate = `owner-start-${randomUUID()}.log`;
  const startupLog = path.join(directory, candidate);
  let fd;
  try {
    mkdirSync(directory, { recursive: true });
    fd = openSync(startupLog, 'ax+', 0o600);
  } catch (error) {
    throw new Error(
      withOwnerLog(`Could not write owner log: ${error.message}`),
      { cause: error }
    );
  }
  const dispose = () => {
    if (fd === undefined) return;
    closeSync(fd);
    fd = undefined;
  };
  let child;
  try {
    child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), 'own', candidate],
      {
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      }
    );
  } catch (error) {
    dispose();
    rmSync(startupLog, { force: true });
    throw error;
  }
  let failure;
  let exited = false;
  child.once('close', (code, signal) => {
    exited = true;
    if (code === 0 || failure || fd === undefined) return;
    const message = withLog(
      `The local database owner exited during startup (${signal ?? code}).`,
      keepFailedStartLog(startupLog)
    );
    failure = new Error(
      [message, startupExcerpt(fd)].filter(Boolean).join('\n')
    );
  });
  child.once('error', (error) => {
    // The owner never ran, so it wrote no log.
    failure = new Error(error.message, { cause: error });
    dispose();
    rmSync(startupLog, { force: true });
  });
  child.unref();
  return {
    hasExited: () => {
      if (failure) throw failure;
      return exited;
    },
    dispose,
  };
}

const openLocalDatabase = async (mayStart) => {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let launch;
  try {
    while (Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- serial ownership handshake.
      const existing = await leaseLocalDatabase(checkout).catch((error) => {
        // A failed owner can close the socket before sending its greeting.
        if (
          launch &&
          (error.code === 'ECONNRESET' || error.code === LEASE_CLOSED)
        )
          return { state: 'stopping' };
        throw error;
      });
      if (existing.state === 'ready') return existing;
      if (launch?.hasExited()) {
        launch.dispose();
        launch = undefined;
      }
      if (existing.state === 'absent' && !mayStart) {
        // oxlint-disable-next-line no-await-in-loop -- fail clearly on a foreign listener.
        await requireUnusedDatabasePort();
      }
      if (existing.state === 'absent' && mayStart) launch ??= launchOwner();
      // oxlint-disable-next-line no-await-in-loop -- wait for the owner to publish readiness.
      await delay(250);
    }
    throw new Error(withOwnerLog('The local database did not start in time.'));
  } finally {
    launch?.dispose();
  }
};

const serve = async () => {
  if (!usesLocalDatabase(process.env)) return 0;
  const lease = await openLocalDatabase(true);
  log(
    `Ready on ${LOCAL_DATABASE_HOST}:${LOCAL_DATABASE_PORT} (data in ${LOCAL_DATABASE_DIRECTORY}/).`
  );
  let stop;
  let lost;
  try {
    await new Promise((resolve, reject) => {
      stop = resolve;
      lost = () =>
        reject(new Error(withOwnerLog('The local database owner exited.')));
      lease.socket.once('close', lost);
      if (lease.socket.destroyed) lost();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  } finally {
    lease.socket.off('close', lost);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await lease.release();
  }
  return 0;
};

const run = async (command, mayStart) => {
  const [executable, ...args] = command;
  if (!executable) {
    console.error('Expected a command after --.');
    return 2;
  }
  const lease = usesLocalDatabase(process.env)
    ? await openLocalDatabase(mayStart)
    : undefined;
  let status = 1;
  let releaseFailure;
  try {
    const { code, signal } = await runChild(executable, args, process.env, {
      lease: lease?.socket,
    });
    status = signal
      ? 128 + (signal === 'SIGINT' ? 2 : signal === 'SIGKILL' ? 9 : 15)
      : (code ?? 1);
  } finally {
    try {
      await lease?.release();
    } catch (error) {
      releaseFailure = error;
      if (status !== 0) log(error.message);
    }
  }
  if (status === 0 && releaseFailure) throw releaseFailure;
  return status;
};

const reset = async () => {
  const owner = await claimLocalDatabase(checkout);
  if (!owner)
    throw new Error(
      'The local database is in use. Stop its owner before resetting.'
    );
  try {
    await requireUnusedDatabasePort();
    rmSync(directory, { recursive: true, force: true });
    log('Deleted. The next start creates a fresh database.');
    return 0;
  } finally {
    await owner.close();
  }
};

const [subcommand, ...rest] = process.argv.slice(2);
const command = rest[0] === '--' ? rest.slice(1) : rest;
const commands = {
  serve,
  own,
  run: () => run(command, true),
  'run-ready': () => run(command, false),
  reset,
};

if (!Object.hasOwn(commands, subcommand ?? '')) {
  console.error('Usage: local-database.mjs <serve|run|run-ready|reset>');
  process.exit(2);
}

try {
  const status = await commands[subcommand]();
  if (status !== undefined) process.exitCode = status;
} catch (error) {
  console.error(
    `[local-database] ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
