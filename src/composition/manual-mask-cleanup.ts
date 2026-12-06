import {
  createManualMaskCleanup,
  createManualMaskReservations,
} from '@/modules/segmentation/backend';

import { getKernel } from './kernel';
import { createCachedFactory } from './shared/singleton';

const cleanup = createCachedFactory(() => {
  const kernel = getKernel();
  return createManualMaskCleanup({
    reservations: createManualMaskReservations(
      kernel.db,
      kernel.transactionRunner
    ),
    objectStorage: kernel.objectStorage,
    clock: kernel.clock,
    logger: kernel.logger,
  });
});

export const getManualMaskCleanup = () => cleanup.get();
