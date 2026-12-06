import type { SegmentationUseCaseDeps } from '@/modules/segmentation';
import {
  createSegmentationUseCases,
  type RegionRepository,
  type Segmenter,
} from '@/modules/segmentation';
import {
  createManualMaskReservations,
  createManualRegionWriter,
  createRegionRepository,
} from '@/modules/segmentation/backend';

import { createAccountingScope } from './accounting-delivery';
import { getKernel, type Kernel } from './kernel';
import { createImageAccess, createSegmenter } from './segmentation-pipeline';
import { createAutoDetectionScheduler } from './segmentation-scheduler';
import { createCachedFactory } from './shared/singleton';

export type SegmentationOverrides = {
  kernel?: Kernel;
  regionRepository?: RegionRepository;
  segmenter?: Segmenter;
};

const build = (overrides?: SegmentationOverrides) => {
  const kernel = overrides?.kernel ?? getKernel();
  const regionRepository =
    overrides?.regionRepository ?? createRegionRepository({ db: kernel.db });
  const deps: SegmentationUseCaseDeps = {
    regionRepository,
    detectionRetry: createAutoDetectionScheduler(kernel, regionRepository),
    imageAccess: createImageAccess(kernel),
    segmenter: overrides?.segmenter ?? createSegmenter(),
    objectStorage: kernel.objectStorage,
    providerAccounting: kernel.providerAccounting,
    uploadIntentStore: kernel.uploadIntentStore,
    manualMasks: createManualMaskReservations(
      kernel.db,
      kernel.transactionRunner
    ),
    writeManualRegion: createManualRegionWriter(kernel.transactionRunner),
    permissionChecker: kernel.permissionChecker,
    idGenerator: kernel.idGenerator,
    clock: kernel.clock,
    logger: kernel.logger,
  };
  return createSegmentationUseCases(
    deps,
    createAccountingScope({ logger: kernel.logger, owner: 'http' })
  );
};

const factory = createCachedFactory(build);

export const getSegmentationUseCases = (overrides?: SegmentationOverrides) =>
  factory.get(overrides);

/** Test-only. */
export const __resetSegmentationComposition = () => factory.reset();
