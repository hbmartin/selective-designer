import { Result } from '@bloodyowl/boxed';

import type { TransactionRunner } from '@/modules/kernel';
import { createUploadIntentStore } from '@/modules/kernel/backend';
import { classifyDatabaseFailure } from '@/modules/kernel/infrastructure/db/db-error-details';
import type { DbTransaction } from '@/modules/kernel/infrastructure/db/types';

import { createRegionRepository } from './region-repository-drizzle';
import type { ManualRegionWriter } from '../../application/ports/ports';
import { RegionWriteError } from '../../domain/region-write-error';

export const createManualRegionWriter =
  (transactions: TransactionRunner<DbTransaction>): ManualRegionWriter =>
  async (upload, region) => {
    try {
      return await transactions.run(async (db) => {
        const consumed = await createUploadIntentStore({ db }).consume(upload);
        if (consumed.isError()) throw consumed.getError();
        if (consumed.get().type === 'upload_intent_unowned') {
          return Result.Ok({ type: 'upload_intent_unowned' as const });
        }
        const saved = await createRegionRepository({ db }).insertMany([region]);
        if (saved.isError()) throw saved.getError();
        return Result.Ok({ type: 'regions_saved' as const });
      });
    } catch (error) {
      return Result.Error(
        new RegionWriteError(classifyDatabaseFailure(error).publication, error)
      );
    }
  };
