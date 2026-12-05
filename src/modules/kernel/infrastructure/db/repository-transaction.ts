import { createTransactionRunner } from './client';
import {
  type Database,
  type DbLike,
  type DbTransaction,
  isRootDatabase,
} from './types';
import type { ApplicationResult } from '../../application/result';

/**
 * Run `work` in a transaction, whichever handle a repository holds.
 *
 * A root client must go through its transaction runner: the Neon HTTP driver
 * cannot hold a transaction open and throws from `db.transaction`, and the
 * runner switches to a connection that can. A handle that is already a
 * transaction nests with a savepoint. Repositories must use this, never
 * `db.transaction` directly (Semgrep enforces it).
 */
export const runDbTransaction = <T>(
  db: DbLike,
  work: (tx: DbTransaction) => Promise<T>
): Promise<T> =>
  isRootDatabase(db)
    ? createTransactionRunner(db).run(work)
    : // nosemgrep: no-direct-drizzle-transaction -- the one sanctioned call.
      db.transaction(work);

/** Repository callbacks must reject the transaction when returning a boxed failure. */
export const runRepositoryTransaction = <T>(
  db: Database,
  operation: (tx: DbTransaction) => Promise<ApplicationResult<T>>
) =>
  createTransactionRunner(db).run(async (tx) => {
    const result = await operation(tx);
    if (result.isError()) throw result.getError();
    return result;
  });
