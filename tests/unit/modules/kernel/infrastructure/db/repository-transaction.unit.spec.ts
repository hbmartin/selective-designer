import { describe, expect, it, vi } from 'vitest';

import { ConfigurationError } from '@/modules/kernel';
import { runDbTransaction } from '@/modules/kernel/infrastructure/db/repository-transaction';
import type {
  Database,
  DbTransaction,
} from '@/modules/kernel/infrastructure/db/types';

// The unit setup replaces the client with a stub that skips the runner.
vi.unmock('@/modules/kernel/infrastructure/db/client');

const tx = { marker: 'tx' } as unknown as DbTransaction;

describe('runDbTransaction', () => {
  it('uses the root client’s transaction runner, never db.transaction', async () => {
    const transaction = vi.fn(() => {
      throw new Error('No transactions support in neon-http driver');
    });
    const runInTransaction = vi.fn(
      async (work: (transaction: DbTransaction) => Promise<unknown>) => work(tx)
    );
    const db = {
      $driver: 'neon-http',
      $transactionCapable: false,
      $runInTransaction: runInTransaction,
      transaction,
    } as unknown as Database;

    await expect(
      runDbTransaction(db, async (handle) => [handle, 'done'] as const)
    ).resolves.toEqual([tx, 'done']);
    expect(runInTransaction).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('nests inside a transaction it was handed', async () => {
    const nested = { marker: 'savepoint' } as unknown as DbTransaction;
    const outer = {
      transaction: vi.fn(
        async (work: (transaction: DbTransaction) => Promise<unknown>) =>
          work(nested)
      ),
    } as unknown as DbTransaction;

    await expect(
      runDbTransaction(outer, async (handle) => handle)
    ).resolves.toBe(nested);
  });

  it('passes a failure in the work through', async () => {
    const db = {
      $driver: 'node-pg',
      $transactionCapable: true,
      $runInTransaction: async (
        work: (transaction: DbTransaction) => Promise<unknown>
      ) => work(tx),
    } as unknown as Database;

    await expect(
      runDbTransaction(db, async () => {
        throw new Error('insert failed');
      })
    ).rejects.toThrow('insert failed');
  });

  it('reports a root client that has no way to run a transaction', async () => {
    const db = {
      $driver: 'neon-http',
      $transactionCapable: false,
    } as unknown as Database;

    await expect(runDbTransaction(db, async () => 'never')).rejects.toThrow(
      ConfigurationError
    );
  });
});
