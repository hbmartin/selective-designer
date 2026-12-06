import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

import {
  claimLocalDatabase,
  leaseLocalDatabase,
} from '../../../scripts/lib/local-database-ownership.mjs';
import { prepareLocalDatabaseSeed } from '../../../scripts/lib/local-database-seed.mjs';
import {
  claimE2EStorage,
  configureE2EStorage,
} from '../../server/e2e-storage-config';

it('holds ownership during startup and refuses a competing claim', async () => {
  const owner = await claimLocalDatabase('owner', 0);
  if (!owner) throw new Error('Expected the lease');
  try {
    expect(await leaseLocalDatabase('owner', owner.port)).toEqual({
      state: 'starting',
    });
    expect(await claimLocalDatabase('owner', owner.port)).toBeUndefined();
    await expect(leaseLocalDatabase('other', owner.port)).rejects.toThrow(
      'another checkout'
    );
    owner.ready();
    const lease = await leaseLocalDatabase('owner', owner.port);
    if (lease.state !== 'ready') throw new Error('Expected a ready lease');
    const closed = once(lease.socket, 'close');
    owner.stopLeases();
    await closed;
    expect(await claimLocalDatabase('owner', owner.port)).toBeUndefined();
  } finally {
    owner.stopLeases();
    await owner.close();
  }
});

it('releases the local database lease when another process crashes', async () => {
  const helper = pathToFileURL(
    resolve('scripts/lib/local-database-ownership.mjs')
  ).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { claimLocalDatabase } from ${JSON.stringify(helper)}; console.log((await claimLocalDatabase('child', 0)).port);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  try {
    const [chunk] = await once(child.stdout, 'data');
    const port = Number(String(chunk).trim());
    expect(port).toBeGreaterThan(0);
    expect(await claimLocalDatabase('parent', port)).toBeUndefined();
    child.kill('SIGKILL');
    await exited;

    const owner = await claimLocalDatabase('parent', port);
    expect(owner).toBeDefined();
    await owner?.close();
  } finally {
    child.kill();
    await exited;
  }
});

it('never clears another E2E run’s claimed store', () => {
  const first = configureE2EStorage({});
  const other = configureE2EStorage({});
  expect(first.directory).not.toBe(other.directory);
  const parent = mkdtempSync(
    resolve(tmpdir(), 'selective-designer-e2e-store-')
  );
  try {
    const owned = resolve(parent, first.runId);
    const release = claimE2EStorage(owned);
    const object = resolve(owned, 'uploaded-mask.png');
    writeFileSync(object, 'first run');
    expect(() => claimE2EStorage(owned)).toThrow();
    claimE2EStorage(resolve(parent, other.runId))();
    expect(() => claimE2EStorage(owned)).toThrow();
    expect(readFileSync(object, 'utf8')).toBe('first run');
    release();
    claimE2EStorage(owned)();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it('retries incomplete seeding without reseeding an initialized or legacy database', () => {
  const parent = mkdtempSync(
    resolve(tmpdir(), 'selective-designer-local-seed-')
  );
  try {
    const directory = resolve(parent, 'new');
    expect(prepareLocalDatabaseSeed(directory).pending).toBe(true);
    mkdirSync(resolve(directory, 'data'));
    const retry = prepareLocalDatabaseSeed(directory);
    expect(retry.pending).toBe(true);
    retry.complete();
    expect(prepareLocalDatabaseSeed(directory).pending).toBe(false);

    const legacy = resolve(parent, 'legacy');
    mkdirSync(resolve(legacy, 'data'), { recursive: true });
    expect(prepareLocalDatabaseSeed(legacy).pending).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
