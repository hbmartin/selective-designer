import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

import { requireUnusedDatabasePort } from '../../../scripts/lib/local-database-ownership.mjs';

async function reservePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing fixture port');
  return { listener, port: address.port };
}

it('keeps the database through a temporary command and shuts down on final release', async () => {
  const fixture = await mkdtemp(
    path.join(tmpdir(), 'selective-designer-db-lifecycle-')
  );
  const [database, ownership] = await Promise.all([
    reservePort(),
    reservePort(),
  ]);
  const children: ChildProcess[] = [];
  const exits: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>[] = [];
  const url = `postgres://local@127.0.0.1:${database.port}/postgres`;
  const script = path.join(fixture, 'scripts', 'local-database.mjs');
  const spawnCli = (
    args: string[],
    databaseUrl = url,
    env: NodeJS.ProcessEnv = {}
  ) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: fixture,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DATABASE_MIGRATION_URL: '',
        ...env,
      },
    });
    children.push(child);
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += String(chunk);
    });
    const finished = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    exits.push(finished);
    return { child, output: () => output, finished };
  };
  const hold = [
    '--',
    process.execPath,
    '-e',
    "console.log('lease child ready'); process.stdin.resume();",
  ];
  const databaseDirectory = path.join(fixture, '.local-database');
  const ownerLog = path.join(databaseDirectory, 'owner.log');
  const failedStartLog = path.join(databaseDirectory, 'failed-start.log');
  const ownerPid = path.join(fixture, 'owner-pid');
  let stuckPid: number | undefined;
  const ownerAlive = () => {
    if (stuckPid === undefined) return false;
    try {
      process.kill(stuckPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const migrationRelease = path.join(fixture, 'continue-migration');
  const ownerOutput = path.join(fixture, 'write-owner-output');
  const ownerPreload = path.join(fixture, 'owner-output.cjs');
  try {
    const lib = path.join(fixture, 'scripts', 'lib');
    await mkdir(lib, { recursive: true });
    await Promise.all([
      symlink(
        path.resolve('node_modules'),
        path.join(fixture, 'node_modules'),
        'junction'
      ),
      cp('scripts/local-database.mjs', script),
      cp(
        'scripts/lib/local-database-seed.mjs',
        path.join(lib, 'local-database-seed.mjs')
      ),
      cp(
        'scripts/lib/pglite-one-connection-at-a-time.mjs',
        path.join(lib, 'pglite-one-connection-at-a-time.mjs')
      ),
      writeFile(
        ownerPreload,
        `if (process.argv[2] === 'own') {
          const { existsSync, writeFileSync } = require('node:fs');
          const shutdown = process.env.FIXTURE_SHUTDOWN;
          if (shutdown) {
            import('@electric-sql/pglite').then(({ PGlite }) => {
              const close = PGlite.prototype.close;
              PGlite.prototype.close = async function () {
                await close.call(this);
                // The data is safe on disk, but the shutdown never finishes.
                if (shutdown === 'hang') return new Promise(() => {});
                throw new Error('fixture shutdown failure');
              };
              writeFileSync('owner-pid', String(process.pid));
            });
          }
          const poll = setInterval(() => {
            if (!existsSync('write-owner-output')) return;
            clearInterval(poll);
            process.stdout.write('owner stdout after launcher exit\\n');
            process.stderr.write('owner stderr after launcher exit\\n');
          }, 20);
          poll.unref();
        }`
      ),
      writeFile(
        path.join(fixture, 'run-jiti.js'),
        `if (process.argv[2].endsWith('migrate-cli.ts')) {
          console.error('fixture migration started');
          if (process.env.FIXTURE_MIGRATION_FAIL === '1') {
            const detail = '\\nfixture SQL error\\n';
            const ownerMessage = '[local-database] ' + process.argv[2].slice(process.cwd().length + 1) + ' failed (exit 7)\\n';
            // Cut the 4 KiB startup excerpt inside the first character.
            process.stderr.write('🙂' + 'x'.repeat(4095 - Buffer.byteLength(detail + ownerMessage)) + detail);
            process.exit(7);
          }
          if (process.env.FIXTURE_HOLD_MIGRATION === '1') {
            const { existsSync } = require('node:fs');
            const poll = setInterval(() => {
              if (existsSync('continue-migration')) clearInterval(poll);
            }, 20);
          }
        }`
      ),
    ]);
    const [target, owner] = await Promise.all([
      readFile('scripts/lib/local-database-target.mjs', 'utf8'),
      readFile('scripts/lib/local-database-ownership.mjs', 'utf8'),
    ]);
    await Promise.all([
      writeFile(
        path.join(lib, 'local-database-target.mjs'),
        target.replace('54330', String(database.port))
      ),
      writeFile(
        path.join(lib, 'local-database-ownership.mjs'),
        owner.replace('54331', String(ownership.port))
      ),
      ...[database.listener, ownership.listener].map(
        (listener) =>
          new Promise<void>((resolve) => listener.close(() => resolve()))
      ),
    ]);

    const interrupted = spawnCli(['run', ...hold], url, {
      FIXTURE_HOLD_MIGRATION: '1',
      NODE_OPTIONS: `--require ${JSON.stringify(ownerPreload)}`,
    });
    await expect
      .poll(() => readFile(ownerLog, 'utf8').catch(() => ''), {
        timeout: 10_000,
      })
      .toContain('fixture migration started');
    interrupted.child.kill('SIGTERM');
    expect(await interrupted.finished).toMatchObject({ signal: 'SIGTERM' });

    const temporary = spawnCli(['run', ...hold]);
    const dev = spawnCli(['serve']);
    await writeFile(migrationRelease, '');
    await expect
      .poll(temporary.output, { timeout: 10_000 })
      .toContain('lease child ready');
    const app = spawnCli(['run-ready', ...hold]);
    await expect.poll(dev.output).toContain('Ready on');
    await expect.poll(app.output).toContain('lease child ready');
    await writeFile(ownerOutput, '');
    await expect
      .poll(() => readFile(ownerLog, 'utf8'))
      .toContain('owner stdout after launcher exit');
    await expect
      .poll(() => readFile(ownerLog, 'utf8'))
      .toContain('owner stderr after launcher exit');
    expect(
      (await readFile(ownerLog, 'utf8')).match(/fixture migration started/gu)
    ).toHaveLength(1);

    temporary.child.kill('SIGTERM');
    expect(await temporary.finished).toMatchObject({ code: 143 });
    expect(app.child.exitCode).toBeNull();
    await expect(requireUnusedDatabasePort(database.port)).rejects.toThrow(
      'unmarked listener'
    );
    expect(await spawnCli(['reset']).finished).toMatchObject({ code: 1 });

    dev.child.kill('SIGTERM');
    expect(await dev.finished).toMatchObject({ code: 0 });
    await expect(requireUnusedDatabasePort(database.port)).rejects.toThrow(
      'unmarked listener'
    );
    app.child.kill('SIGTERM');
    expect(await app.finished).toMatchObject({ code: 143 });
    const broken = spawnCli(['serve'], url, { FIXTURE_MIGRATION_FAIL: '1' });
    expect(await broken.finished).toMatchObject({ code: 1 });
    expect(broken.output()).toContain(ownerLog);
    expect(broken.output()).toContain('migrate-cli.ts failed (exit 7)');
    expect(broken.output()).not.toContain('�');
    expect(await readFile(ownerLog, 'utf8')).toContain('fixture SQL error');
    expect(await readFile(ownerLog + '.1', 'utf8')).toContain('Ready.');
    expect(await readFile(ownerLog + '.1', 'utf8')).toContain(
      'owner stderr after launcher exit'
    );
    await expect(
      requireUnusedDatabasePort(ownership.port)
    ).resolves.toBeUndefined();

    const stopping = spawnCli(['serve'], url, {
      FIXTURE_SHUTDOWN: 'fail',
      NODE_OPTIONS: `--require ${JSON.stringify(ownerPreload)}`,
    });
    await expect
      .poll(stopping.output, { timeout: 10_000 })
      .toContain('Ready on');
    const pid = Number(await readFile(ownerPid, 'utf8'));
    process.kill(pid, 'SIGTERM');
    expect(await stopping.finished).toMatchObject({ code: 1 });
    const successor = spawnCli(['run', '--', process.execPath, '-e', '']);
    expect(await successor.finished).toMatchObject({ code: 0 });
    expect(await readFile(ownerLog + '.1', 'utf8')).toContain(
      'fixture shutdown failure'
    );
    expect(await readFile(ownerLog, 'utf8')).not.toContain(
      'fixture shutdown failure'
    );

    // A second signal stops an owner whose shutdown never finishes.
    await rm(ownerPid);
    const stuck = spawnCli(['serve'], url, {
      FIXTURE_SHUTDOWN: 'hang',
      NODE_OPTIONS: `--require ${JSON.stringify(ownerPreload)}`,
    });
    await expect.poll(stuck.output, { timeout: 10_000 }).toContain('Ready on');
    stuckPid = Number(await readFile(ownerPid, 'utf8'));
    process.kill(stuckPid, 'SIGTERM');
    expect(await stuck.finished).toMatchObject({ code: 1 });
    expect(ownerAlive()).toBe(true);
    process.kill(stuckPid, 'SIGTERM');
    await expect.poll(ownerAlive, { timeout: 10_000 }).toBe(false);
    expect(await readFile(ownerLog, 'utf8')).toContain(
      'SIGTERM again during shutdown'
    );

    // The next owner removes startup logs that no launcher still waits on.
    const staleStartupLog = path.join(
      databaseDirectory,
      'owner-start-0123abcd.log'
    );
    const recentStartupLog = path.join(
      databaseDirectory,
      'owner-start-4567cdef.log'
    );
    await Promise.all([
      writeFile(staleStartupLog, ''),
      writeFile(recentStartupLog, ''),
    ]);
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(staleStartupLog, hourAgo, hourAgo);
    const afterStuck = spawnCli(['run', '--', process.execPath, '-e', '']);
    expect(await afterStuck.finished).toMatchObject({ code: 0 });
    await expect(readFile(staleStartupLog)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(recentStartupLog);

    // A start that fails before it owns owner.log keeps its own log.
    await rm(ownerLog);
    await mkdir(ownerLog);
    const unpromoted = spawnCli(['serve']);
    expect(await unpromoted.finished).toMatchObject({ code: 1 });
    expect(unpromoted.output()).toContain(failedStartLog);
    expect(unpromoted.output()).toContain('Expected a file');
    expect(await readFile(failedStartLog, 'utf8')).toContain('Expected a file');
    expect(
      (await readdir(databaseDirectory)).filter((name) =>
        name.startsWith('owner-start-')
      )
    ).toEqual([]);
    await rm(ownerLog, { recursive: true });

    expect(await spawnCli(['reset']).finished).toMatchObject({ code: 0 });
    await expect(
      requireUnusedDatabasePort(database.port)
    ).resolves.toBeUndefined();

    await writeFile(path.dirname(ownerLog), 'Block creation of the directory');
    const unavailableLog = spawnCli(['serve']);
    expect(await unavailableLog.finished).toMatchObject({ code: 1 });
    expect(unavailableLog.output()).toContain(ownerLog);
    expect(unavailableLog.output()).toContain('Could not write owner log');
    expect(unavailableLog.output()).toMatch(/EEXIST.*mkdir/u);

    const external = 'postgres://dummy@remote.invalid/app';
    const passThrough = spawnCli(
      [
        'run',
        '--',
        process.execPath,
        '-e',
        'console.log(process.env.DATABASE_URL)',
      ],
      external
    );
    expect(await passThrough.finished).toMatchObject({ code: 0 });
    expect(passThrough.output()).toContain(external);
    await expect(
      requireUnusedDatabasePort(ownership.port)
    ).resolves.toBeUndefined();
  } finally {
    await writeFile(migrationRelease, '');
    for (const child of children) child.kill('SIGTERM');
    // The owner is detached: stop it here if the test failed while it hung.
    if (stuckPid !== undefined && ownerAlive())
      process.kill(stuckPid, 'SIGKILL');
    await Promise.allSettled(exits);
    await rm(fixture, { recursive: true, force: true });
    database.listener.close();
    ownership.listener.close();
  }
}, 60_000);
