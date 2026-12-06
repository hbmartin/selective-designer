import type { ApplicationResult } from '@/modules/kernel';
import type { ImageId, ObjectKey, UserId } from '@/modules/kernel/domain/ids';

import type { NewRegion } from './ports';
import type { FractionalBox } from '../../domain/region';

export type ManualMaskSelection = {
  uploadKey: ObjectKey;
  userId: UserId;
  imageId: ImageId;
  source: 'brush' | 'lasso';
  label: string;
  box: FractionalBox;
};

export type ManualMaskReservation = ManualMaskSelection & {
  finalKey: ObjectKey;
  sha256: string;
  byteLength: number;
  expiresAt: Date;
  state: 'reserved' | 'published' | 'retired';
};

export type ManualMaskLookup =
  | { type: 'reservation_found'; reservation: ManualMaskReservation }
  | { type: 'reservation_missing' };

export type MaskCleanupEligibility = {
  type: 'mask_eligible' | 'mask_protected' | 'mask_unknown';
};

export interface ManualMaskReservations {
  find(uploadKey: ObjectKey): Promise<ApplicationResult<ManualMaskLookup>>;
  reserve(
    input: Omit<ManualMaskReservation, 'state' | 'expiresAt'>,
    now: Date
  ): Promise<ApplicationResult<ManualMaskLookup>>;
  publish(
    reservation: ManualMaskReservation,
    region: NewRegion,
    now: Date
  ): Promise<
    ApplicationResult<{ type: 'mask_published' | 'reservation_missing' }>
  >;
  expiredStage(input: {
    key: string;
    before: number;
  }): Promise<ApplicationResult<MaskCleanupEligibility>>;
  retire(input: {
    key: string;
    before: number;
    dryRun: boolean;
  }): Promise<ApplicationResult<MaskCleanupEligibility>>;
}
