import { createTransactionRunner } from '@/modules/kernel/backend';
import {
  createManualMaskCleanup,
  createManualMaskReservations,
} from '@/modules/segmentation/backend';

import { getPipelineKernel } from './pipeline-kernel';
import { createCachedFactory } from './shared/singleton';

const cleanup = createCachedFactory(() => {
  const kernel = getPipelineKernel();
  return createManualMaskCleanup({
    reservations: createManualMaskReservations(
      kernel.db,
      createTransactionRunner(kernel.db)
    ),
    objectStorage: kernel.objectStorage,
    clock: kernel.clock,
    logger: kernel.logger,
  });
});

export const getManualMaskCleanup = () => cleanup.get();
