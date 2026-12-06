#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Local development database.
 *
 *   serve          Run the PGlite server until stopped (`pnpm dev` does this).
 *   wait           Return once the server accepts connections.
 *   run -- <cmd>   Run a command with the database available: use the running
 *                  server, or start one for the length of the command.
 *   reset          Delete the local database so the next start recreates it.
 *
 * Every command does nothing special when `DATABASE_URL` names another
 * database: `serve` and `wait` return at once and `run` just runs the command.
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const lockFile = path.join(directory, 'server.pid');
const WAIT_TIMEOUT_MS = 120_000;

const log = (message) => console.log(`[local-database] ${message}`);

const isListening = () =>
  new Promise((resolve) => {
    const socket = net.connect(LOCAL_DATABASE_PORT, LOCAL_DATABASE_HOST);
    const finish = (listening) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });

const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const lockOwner = () => {
  try {
    return Number(readFileSync(lockFile, 'utf8'));
  } catch {
    // Released between the failed create and this read.
    return Number.NaN;
  }
};

/** The folder can only be opened by one process; a second would corrupt it. */
const takeLock = () => {
  mkdirSync(directory, { recursive: true });
  // Two tries: the second follows the removal of a lock nobody holds.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // Creating fails when the file exists, so two starters cannot both win.
      writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const owner = lockOwner();
    if (
      Number.isInteger(owner) &&
      owner !== process.pid &&
      isProcessAlive(owner)
    ) {
      throw new Error(
        `The local database is already open in process ${owner}. Wait for it to finish starting, or stop it.`
      );
    }
    rmSync(lockFile, { force: true });
  }
  throw new Error(
    'The local database lock kept reappearing. Another command is starting it; try again.'
  );
};

const releaseLock = () => {
  try {
    if (readFileSync(lockFile, 'utf8') === String(process.pid))
      rmSync(lockFile);
  } catch {
    // Already gone.
  }
};

const runChild = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

const runSetupScript = async (script, env) => {
  const { code, signal } = await runChild(
    process.execPath,
    [path.join(root, 'run-jiti.js'), path.join(root, script)],
    env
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
  takeLock();
  const [{ PGlite }, { PGLiteSocketServer }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite-socket'),
  ]);
  const isNew = !existsSync(dataDirectory);
  const database = new PGlite(dataDirectory);
  await database.waitReady;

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
      if (isNew) {
        log('New database: adding the local sign-in accounts.');
        await runSetupScript('drizzle/seed/index.ts', env);
      }
    } finally {
      await setup.stop();
    }
    server = await listen(LOCAL_DATABASE_PORT);
  } catch (error) {
    await database.close().catch(() => {});
    releaseLock();
    throw error;
  }

  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      await server.stop().catch(() => {});
      await database.close().catch(() => {});
      releaseLock();
    })();
    return stopping;
  };
  return { stop };
};

const serve = async () => {
  if (!usesLocalDatabase(process.env)) {
    log('DATABASE_URL names another database; not starting the local one.');
    return 0;
  }
  if (await isListening()) {
    log('Already running.');
    return 0;
  }
  const server = await startServer();
  log(
    `Ready on ${LOCAL_DATABASE_HOST}:${LOCAL_DATABASE_PORT} (data in ${LOCAL_DATABASE_DIRECTORY}/).`
  );
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.stop();
  return 0;
};

const wait = async () => {
  if (!usesLocalDatabase(process.env)) return 0;
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling.
    if (await isListening()) return 0;
    // oxlint-disable-next-line no-await-in-loop -- polling.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.error('[local-database] The local database did not start in time.');
  return 1;
};

const run = async (command) => {
  const [executable, ...args] = command;
  if (!executable) {
    console.error('Usage: local-database.mjs run -- <command> [args...]');
    return 2;
  }
  const server =
    usesLocalDatabase(process.env) && !(await isListening())
      ? await startServer()
      : undefined;
  try {
    const { code, signal } = await runChild(executable, args, process.env);
    if (signal) {
      await server?.stop();
      process.kill(process.pid, signal);
      return 1;
    }
    return code ?? 1;
  } finally {
    await server?.stop();
  }
};

const reset = async () => {
  if (await isListening()) {
    console.error(
      '[local-database] The local database is running. Stop `pnpm dev` first.'
    );
    return 1;
  }
  rmSync(directory, { recursive: true, force: true });
  log('Deleted. The next start creates a fresh database.');
  return 0;
};

const [subcommand, ...rest] = process.argv.slice(2);
const commands = {
  serve,
  wait,
  run: () => run(rest[0] === '--' ? rest.slice(1) : rest),
  reset,
};

if (!Object.hasOwn(commands, subcommand ?? '')) {
  console.error('Usage: local-database.mjs <serve|wait|run|reset>');
  process.exit(2);
}

try {
  process.exit(await commands[subcommand]());
} catch (error) {
  console.error(
    `[local-database] ${error instanceof Error ? error.message : String(error)}`
  );
  process.exit(1);
}
