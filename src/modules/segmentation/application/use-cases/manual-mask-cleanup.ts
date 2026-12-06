import { Result } from '@bloodyowl/boxed';

import { runWorkerPage } from '@/platform/lib/async/worker-page';

import type {
  AppError,
  ApplicationResult,
  Clock,
  Logger,
  ObjectStoragePort,
} from '@/modules/kernel';
import { REGION_MASK_STAGING_PREFIX } from '@/modules/kernel/domain/upload-policy';

import type { ManualMaskReservations } from '../ports/manual-mask-reservations';
import {
  MANUAL_MASK_PREFIX,
  manualMaskKeyId,
} from '../../domain/manual-mask-keys';

export type ManualMaskCleanupPageInput = {
  kind: 'staged' | 'final';
  cutoff: number;
  after?: string;
  dryRun: boolean;
};

export type ManualMaskCleanupPage = {
  nextCursor?: string;
  scanned: number;
  completed: number;
  failed: number;
  unknown: number;
  protected: number;
  malformed: number;
};

export function createManualMaskCleanup(deps: {
  reservations: ManualMaskReservations;
  objectStorage: ObjectStoragePort;
  clock: Clock;
  logger: Logger;
}) {
  return {
    cutoff: () => deps.clock.now().getTime(),
    compactExpired: (input: { before: number; dryRun: boolean }) =>
      deps.reservations.compactExpired(input),
    async page(
      input: ManualMaskCleanupPageInput
    ): Promise<ApplicationResult<ManualMaskCleanupPage>> {
      const prefix =
        input.kind === 'staged'
          ? REGION_MASK_STAGING_PREFIX
          : MANUAL_MASK_PREFIX;
      const listed = await deps.objectStorage.listObjectKeys({
        prefix,
        cursor: input.after,
        limit: 100,
      });
      if (listed.isError()) return Result.Error(listed.getError());
      const { keys, nextCursor, malformed = 0 } = listed.get();
      if (malformed)
        deps.logger.warn({
          event: 'segmentation.mask.cleanup_malformed_objects',
          details: { malformed },
        });
      const before = input.cutoff;
      let unknown = 0;
      let protectedCount = 0;
      let reportedFailures = 0;
      const failed = (error: AppError) => {
        reportedFailures += 1;
        deps.logger.warn({
          event: 'segmentation.mask.cleanup_failed',
          details: { code: error.code },
        });
        return false;
      };
      const eligible = await runWorkerPage(
        keys,
        async (key) => {
          if (!manualMaskKeyId(prefix, key)) {
            unknown += 1;
            return false;
          }
          const checked =
            input.kind === 'staged'
              ? await deps.reservations.expiredStage({ key, before })
              : await deps.reservations.retire({
                  key,
                  before,
                  dryRun: input.dryRun,
                });
          if (checked.isError()) return failed(checked.getError());
          const outcome = checked.get();
          if (outcome.type === 'mask_unknown') unknown += 1;
          if (outcome.type === 'mask_protected') protectedCount += 1;
          if (outcome.type !== 'mask_eligible') return false;
          if (!input.dryRun) {
            const deleted = await deps.objectStorage.deleteObject(key);
            if (deleted.isError()) return failed(deleted.getError());
          }
          return true;
        },
        5
      );
      return Result.Ok({
        nextCursor,
        scanned: keys.length,
        completed: eligible.completed,
        failed: eligible.failed + reportedFailures,
        unknown,
        protected: protectedCount,
        malformed,
      });
    },
  };
}
