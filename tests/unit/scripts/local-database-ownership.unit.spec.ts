import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

import {
  claimLocalDatabase,
  LEASE_CLOSED,
  leaseLocalDatabase,
} from '../../../scripts/lib/local-database-ownership.mjs';
import { prepareLocalDatabaseSeed } from '../../../scripts/lib/local-database-seed.mjs';
import {
  claimE2EStorage,
  configureE2EStorage,
  removeStoppedE2EStores,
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

it('marks an owner that closes before greeting with a stable error code', async () => {
  const listener = createServer((socket) => socket.end());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const address = listener.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing fixture port');
    await expect(
      leaseLocalDatabase('owner', address.port)
    ).rejects.toMatchObject({ code: LEASE_CLOSED });
  } finally {
    await new Promise<void>((done) => listener.close(() => done()));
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

it('recovers only stopped, managed E2E stores', async () => {
  const first = configureE2EStorage({});
  const other = configureE2EStorage({});
  expect(first).not.toBe(other);
  const parent = mkdtempSync(
    resolve(tmpdir(), 'selective-designer-e2e-store-')
  );
  const root = resolve(parent, '.local-storage', 'e2e', 'managed-v2');
  const owned = await claimE2EStorage(first, root);
  try {
    const staleGuard = await claimLocalDatabase('stale store', 0);
    if (!staleGuard) throw new Error('Could not reserve a port');
    const stale = resolve(root, `${other}-${staleGuard.port}`);
    mkdirSync(stale);
    await staleGuard.close();
    const object = resolve(owned.directory, 'uploaded-mask.png');
    writeFileSync(object, 'first run');
    await removeStoppedE2EStores(undefined, root);
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(object, 'utf8')).toBe('first run');
  } finally {
    await owned.release();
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
