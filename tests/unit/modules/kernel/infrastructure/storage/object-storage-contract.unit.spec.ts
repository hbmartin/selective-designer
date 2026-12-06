import { createFakeObjectStorage } from '@tests/support/fake-kernel-ports';
import { describeObjectStorageContract } from '@tests/support/object-storage-contract';
import { makeTestSecret } from '@tests/support/test-secrets';
import { okValue } from '@tests/support/result';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  BetterUploadObjectStorage,
  FilesystemObjectStorage,
} from '@/modules/kernel/backend';

describeObjectStorageContract('filesystem adapter', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'object-storage-'));
  const storage = new FilesystemObjectStorage({
    directory,
    baseUrl: 'http://localhost:3000',
    signingSecret: makeTestSecret('storage-contract'),
  });
  return {
    storage,
    fetchSigned: (url) => storage.handleRequest(new Request(url)),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
});

describeObjectStorageContract('in-memory fake', async () => ({
  storage: createFakeObjectStorage().storage,
}));

/**
 * Opt-in live check against a real bucket (`pnpm test:storage:s3`). It reads
 * the `S3_*` settings and writes under `contract-tests/`, deleting what it
 * wrote.
 */
// oxlint-disable-next-line no-process-env -- opt-in switch for a live check.
describe.runIf(process.env.STORAGE_CONTRACT_S3 === 'true')('live', () => {
  it.each(['region-masks/staged-v2/', 'region-masks/manual-v2/'])(
    'can list cleanup prefix %s on the designated bucket',
    async (prefix) => {
      const storage = new BetterUploadObjectStorage();
      const page = okValue(await storage.listObjectKeys({ prefix, limit: 1 }));
      expect(page.keys.every((key) => key.startsWith(prefix))).toBe(true);
    }
  );
  describeObjectStorageContract('S3 adapter', async () => ({
    storage: new BetterUploadObjectStorage(),
    fetchSigned: (url) => fetch(url),
  }));
});
