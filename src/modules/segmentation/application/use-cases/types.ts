import type {
  ApplicationResult,
  Clock,
  IdGenerator,
  Logger,
  ObjectStoragePort,
  PermissionChecker,
  ProviderAccounting,
  UploadIntentStore,
} from '@/modules/kernel';

import type { ManualMaskReservations } from '../ports/manual-mask-reservations';
import type {
  ConceptSource,
  DetectionRetry,
  ImageAccess,
  ManualRegionWriter,
  RegionRepository,
  Segmenter,
} from '../ports/ports';

export type SegmentationPipelineDeps = {
  regionRepository: RegionRepository;
  imageAccess: ImageAccess;
  conceptSource: ConceptSource;
  segmenter: Segmenter;
  objectStorage: ObjectStoragePort;
  providerAccounting: ProviderAccounting;
  idGenerator: IdGenerator;
  clock: Clock;
  logger: Logger;
};

export type SegmentationUseCaseDeps = Omit<
  SegmentationPipelineDeps,
  'conceptSource'
> & {
  detectionRetry: DetectionRetry;
  uploadIntentStore: UploadIntentStore;
  writeManualRegion: ManualRegionWriter;
  manualMasks: ManualMaskReservations;
  permissionChecker: PermissionChecker;
};

export type SegmentationResultOf<T> = ApplicationResult<T>;
export const SIGNED_MASK_URL_SECONDS = 60 * 60;

export const DETECTION_LEASE_MS = 30 * 60 * 1000;
export const DETECTION_START_WINDOW_MS = 2 * 60 * 1000;
