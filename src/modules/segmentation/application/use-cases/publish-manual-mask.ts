import { Result } from '@bloodyowl/boxed';

import { AppError } from '@/modules/kernel';
import { safeErrorDiagnostics } from '@/modules/kernel/domain/errors/safe-error-diagnostics';
import { IMMUTABLE_OBJECT_CACHE_CONTROL } from '@/modules/kernel/domain/upload-policy';

import type { SegmentationResultOf, SegmentationUseCaseDeps } from './types';
import type {
  ManualMaskReservation,
  ManualMaskSelection,
} from '../ports/manual-mask-reservations';
import type { NewRegion } from '../ports/ports';

const sha256 = async (bytes: Uint8Array) => {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
};

const sameSelection = (
  stored: ManualMaskReservation,
  input: ManualMaskSelection
) =>
  stored.userId === input.userId &&
  stored.imageId === input.imageId &&
  stored.source === input.source &&
  stored.label === input.label &&
  stored.box.x === input.box.x &&
  stored.box.y === input.box.y &&
  stored.box.width === input.box.width &&
  stored.box.height === input.box.height;

const published = () => Result.Ok({ type: 'mask_published' as const });
const unowned = () => Result.Ok({ type: 'region_upload_unowned' as const });
const invalid = () => Result.Ok({ type: 'region_invalid' as const });

type Preparation = SegmentationResultOf<
  { type: 'mask_rejected' } | { type: 'mask_accepted'; bytes: Uint8Array }
>;

type PublicationConfirmation = SegmentationResultOf<{
  type: 'publication_confirmed' | 'publication_unconfirmed';
}>;

const confirmation = (confirmed: boolean): PublicationConfirmation =>
  Result.Ok({
    type: confirmed ? 'publication_confirmed' : 'publication_unconfirmed',
  });

export async function publishManualMask(
  deps: SegmentationUseCaseDeps,
  selection: ManualMaskSelection,
  region: NewRegion,
  inspect: () => Promise<Preparation>
): Promise<
  SegmentationResultOf<{
    type: 'mask_published' | 'region_upload_unowned' | 'region_invalid';
  }>
> {
  const store = deps.manualMasks;
  const canReplay = (reservation: ManualMaskReservation) =>
    reservation.state === 'published' &&
    reservation.finalKey === region.maskKey &&
    (reservation.expiresAt <= deps.clock.now() ||
      sameSelection(reservation, selection));
  const publicationConfirmed = async (): Promise<PublicationConfirmation> => {
    const latest = await store.find(selection.uploadKey);
    if (latest.isError()) return Result.Error(latest.getError());
    const outcome = latest.get();
    if (outcome.type === 'reservation_found')
      return confirmation(canReplay(outcome.reservation));
    const retained = await store.findRetainedPublication(selection.uploadKey);
    if (retained.isError()) return Result.Error(retained.getError());
    const publication = retained.get();
    return confirmation(
      publication.type === 'publication_retained' &&
        publication.finalKey === region.maskKey
    );
  };
  const reconcile = async (
    trigger: 'staged_read' | 'staged_rejected' | 'publish',
    fallback: SegmentationResultOf<{ type: 'region_invalid' }>
  ) => {
    const confirmed = await publicationConfirmed();
    if (confirmed.isError()) {
      const error = confirmed.getError();
      deps.logger.warn({
        event: 'segmentation.mask.publication_confirmation_failed',
        details: {
          imageId: selection.imageId,
          source: selection.source,
          uploadKey: selection.uploadKey,
          trigger,
          confirmation: safeErrorDiagnostics(error),
          ...(fallback.isError() && {
            original: safeErrorDiagnostics(fallback.getError()),
          }),
        },
      });
      return Result.Error(error);
    }
    return confirmed.get().type === 'publication_confirmed'
      ? published()
      : fallback;
  };
  const current = await store.find(selection.uploadKey);
  if (current.isError()) return Result.Error(current.getError());
  const initial = current.get();
  if (initial.type === 'reservation_found') {
    if (canReplay(initial.reservation)) return published();
    if (!sameSelection(initial.reservation, selection)) return invalid();
    if (initial.reservation.state === 'retired') return unowned();
  }

  const staged = await inspect();
  if (staged.isError())
    return reconcile('staged_read', Result.Error(staged.getError()));
  const mask = staged.get();
  if (mask.type === 'mask_rejected')
    return reconcile('staged_rejected', invalid());
  const digest = await sha256(mask.bytes);
  const reserved =
    initial.type === 'reservation_found'
      ? current
      : await store.reserve(
          {
            ...selection,
            finalKey: region.maskKey,
            sha256: digest,
            byteLength: mask.bytes.byteLength,
          },
          deps.clock.now()
        );
  if (reserved.isError()) return Result.Error(reserved.getError());
  const outcome = reserved.get();
  if (outcome.type === 'reservation_missing') return unowned();
  const reservation = outcome.reservation;
  if (canReplay(reservation)) return published();
  if (!sameSelection(reservation, selection)) return invalid();
  if (reservation.state === 'retired') return unowned();
  if (
    reservation.sha256 !== digest ||
    reservation.byteLength !== mask.bytes.byteLength
  )
    return invalid();

  const stored = await deps.objectStorage.createObject({
    objectKey: reservation.finalKey,
    body: mask.bytes,
    contentType: 'image/png',
    cacheControl: IMMUTABLE_OBJECT_CACHE_CONTROL,
  });
  if (stored.isError() || stored.get().type === 'object_already_exists') {
    const read = await deps.objectStorage.getObjectBytes(
      reservation.finalKey,
      reservation.byteLength
    );
    if (read.isError() || read.get().type !== 'object_found') {
      return Result.Error(
        stored.isError()
          ? stored.getError()
          : new AppError({
              code: 'MANUAL_MASK_UNCONFIRMED',
              category: 'system',
              status: 502,
              message: 'Could not verify the stored region mask',
            })
      );
    }
    const object = read.get();
    if (
      object.type !== 'object_found' ||
      object.bytes.byteLength !== reservation.byteLength ||
      (await sha256(object.bytes)) !== reservation.sha256
    )
      return invalid();
  }

  const saved = await store.publish(
    reservation,
    { ...region, maskKey: reservation.finalKey },
    deps.clock.now()
  );
  if (saved.isError())
    return reconcile('publish', Result.Error(saved.getError()));
  return saved.get().type === 'mask_published' ? published() : unowned();
}
