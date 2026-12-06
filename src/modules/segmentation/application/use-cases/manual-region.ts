import { Result } from '@bloodyowl/boxed';

import {
  AppError,
  type ImageId,
  type ObjectKey,
  type RegionId,
  toObjectKey,
  toRegionId,
  type UserId,
} from '@/modules/kernel';
import { readPngHeader } from '@/modules/kernel/domain/png-header';
import {
  IMMUTABLE_OBJECT_CACHE_CONTROL,
  REGION_MASK_STAGING_PREFIX,
  uploadPurposePolicies,
} from '@/modules/kernel/domain/upload-policy';

import { publishManualMask } from './publish-manual-mask';
import { loadOwnedImage, type RegionView, toRegionView } from './regions';
import type { SegmentationResultOf, SegmentationUseCaseDeps } from './types';
import type { RegionRepository, SegmentableImage } from '../ports/ports';
import {
  MANUAL_MASK_PREFIX,
  manualMaskKeyId,
} from '../../domain/manual-mask-keys';
import {
  type FractionalBox,
  isValidFractionalBox,
  REGION_LABEL_MAX_LENGTH,
} from '../../domain/region';
import { RegionWriteError } from '../../domain/region-write-error';

type ManualRegionOutcome =
  | { type: 'regions_created'; regions: RegionView[] }
  | { type: 'region_invalid' }
  | { type: 'region_upload_unowned' }
  | { type: 'segmentation_forbidden' }
  | { type: 'image_not_found' };

const inspectMask = async (
  deps: SegmentationUseCaseDeps,
  key: ObjectKey,
  image: SegmentableImage
): Promise<
  SegmentationResultOf<
    { type: 'mask_rejected' } | { type: 'mask_accepted'; bytes: Uint8Array }
  >
> => {
  const maxBytes = uploadPurposePolicies.region_mask.maxFileSizeBytes;
  const metadata = await deps.objectStorage.getObjectMetadata(key);
  if (metadata.isError()) return Result.Error(metadata.getError());
  const stored = metadata.get();
  if (
    stored.type !== 'object_found' ||
    stored.byteLength === undefined ||
    stored.byteLength > maxBytes
  ) {
    return Result.Ok({ type: 'mask_rejected' });
  }

  const object = await deps.objectStorage.getObjectBytes(key, maxBytes);
  if (object.isError()) return Result.Error(object.getError());
  const found = object.get();
  if (found.type !== 'object_found' || found.bytes.byteLength > maxBytes) {
    return Result.Ok({ type: 'mask_rejected' });
  }
  const header = readPngHeader(found.bytes);
  if (
    header.type === 'not_png' ||
    header.width !== image.width ||
    header.height !== image.height
  ) {
    return Result.Ok({ type: 'mask_rejected' });
  }
  return Result.Ok({ type: 'mask_accepted', bytes: found.bytes });
};

const removeMask = async (deps: SegmentationUseCaseDeps, key: ObjectKey) => {
  const deleted = await deps.objectStorage.deleteObject(key);
  if (deleted.isError()) {
    deps.logger.warn({
      event: 'segmentation.mask.cleanup_failed',
      details: { code: deleted.getError().code },
    });
  }
};

const findPublishedRegion = async (
  deps: SegmentationUseCaseDeps,
  id: RegionId,
  imageId: ImageId
): ReturnType<RegionRepository['findById']> => {
  const found = await deps.regionRepository.findById(id);
  if (found.isError()) return Result.Error(found.getError());
  const outcome = found.get();
  if (outcome.type === 'region_found' && outcome.region.imageId !== imageId) {
    return Result.Ok({ type: 'region_not_found' as const });
  }
  return found;
};

export async function createManualRegion(
  deps: SegmentationUseCaseDeps,
  input: {
    currentUserId: UserId;
    imageId: ImageId;
    source: 'brush' | 'lasso';
    label: string;
    maskKey: ObjectKey;
    box: FractionalBox;
  }
): Promise<SegmentationResultOf<ManualRegionOutcome>> {
  const owned = await loadOwnedImage(deps, { ...input, action: 'update' });
  if (owned.isError()) return Result.Error(owned.getError());
  const access = owned.get();
  if (access.type !== 'ok') return Result.Ok(access);

  const managedUploadId = manualMaskKeyId(
    REGION_MASK_STAGING_PREFIX,
    input.maskKey
  );
  const uploadId =
    managedUploadId ?? manualMaskKeyId('region-masks/', input.maskKey);
  if (!uploadId || !isValidFractionalBox(input.box)) {
    return Result.Ok({ type: 'region_invalid' });
  }
  const id = toRegionId(`manual-${uploadId}`);
  if (id.isError()) return Result.Error(id.getError());
  const regionId = id.get();
  const upload = () => ({
    objectKey: input.maskKey,
    userId: input.currentUserId,
    purpose: 'region_mask' as const,
    now: deps.clock.now(),
  });

  const replay = async (
    expectedMaskKey?: string
  ): Promise<SegmentationResultOf<ManualRegionOutcome>> => {
    const found = await findPublishedRegion(deps, regionId, input.imageId);
    if (found.isError()) return Result.Error(found.getError());
    const outcome = found.get();
    if (
      outcome.type === 'region_not_found' ||
      (expectedMaskKey !== undefined &&
        outcome.region.maskKey !== expectedMaskKey)
    ) {
      return Result.Ok({ type: 'region_upload_unowned' });
    }
    return (await toRegionView(deps, outcome.region)).map((view) => ({
      type: 'regions_created',
      regions: [view],
    }));
  };

  const intent = await deps.uploadIntentStore.inspect(upload());
  if (intent.isError()) return Result.Error(intent.getError());
  if (managedUploadId) {
    const key = toObjectKey(`${MANUAL_MASK_PREFIX}${managedUploadId}.png`);
    if (key.isError()) return Result.Error(key.getError());
    const finalKey = key.get();
    const replayRetained = async (): Promise<
      SegmentationResultOf<ManualRegionOutcome>
    > => {
      const retained = await deps.manualMasks.findRetainedPublication(
        input.maskKey
      );
      if (retained.isError()) return Result.Error(retained.getError());
      const publication = retained.get();
      return publication.type === 'publication_retained' &&
        publication.finalKey === finalKey
        ? replay(finalKey)
        : Result.Ok({ type: 'region_upload_unowned' });
    };
    if (intent.get().type === 'upload_intent_unowned') return replayRetained();
    const label =
      input.label.trim().slice(0, REGION_LABEL_MAX_LENGTH) || input.source;
    const outcome = await publishManualMask(
      deps,
      {
        uploadKey: input.maskKey,
        userId: input.currentUserId,
        imageId: input.imageId,
        source: input.source,
        label,
        box: input.box,
      },
      {
        id: regionId,
        designId: access.image.designId,
        imageId: access.image.imageId,
        source: input.source,
        label,
        maskKey: finalKey,
        box: input.box,
        score: null,
        isSuggestion: false,
        carriedFromRegionId: null,
      },
      () => inspectMask(deps, input.maskKey, access.image)
    );
    if (outcome.isError()) return Result.Error(outcome.getError());
    const { type } = outcome.get();
    if (type === 'region_upload_unowned') return replayRetained();
    if (type !== 'mask_published') return Result.Ok({ type });
    await removeMask(deps, input.maskKey);
    return replay(finalKey);
  }
  if (intent.get().type === 'upload_intent_unowned') {
    return Result.Ok({ type: 'region_upload_unowned' });
  }
  if (intent.get().type === 'upload_intent_spent') return replay();

  const mask = await inspectMask(deps, input.maskKey, access.image);
  if (mask.isError()) return Result.Error(mask.getError());
  const inspected = mask.get();
  if (inspected.type === 'mask_rejected') {
    const spent = await deps.uploadIntentStore.consume(upload());
    if (spent.isError()) return Result.Error(spent.getError());
    if (spent.get().type === 'upload_intent_unowned') return replay();
    await removeMask(deps, input.maskKey);
    return Result.Ok({ type: 'region_invalid' });
  }

  // The browser's upload grant addresses only the staged object.
  const key = deps.idGenerator
    .createId()
    .flatMap((attemptId) =>
      toObjectKey(`region-masks/manual/${regionId}/${attemptId}.png`)
    );
  if (key.isError()) return Result.Error(key.getError());
  const maskKey = key.get();
  const copied = await deps.objectStorage.createObject({
    objectKey: maskKey,
    body: inspected.bytes,
    contentType: 'image/png',
    cacheControl: IMMUTABLE_OBJECT_CACHE_CONTROL,
  });
  if (copied.isError()) return Result.Error(copied.getError());
  if (copied.get().type !== 'object_created') {
    return Result.Error(
      new AppError({
        code: 'MANUAL_REGION_MASK_EXISTS',
        category: 'system',
        status: 500,
        message: 'Could not allocate a new region mask',
      })
    );
  }
  const region = {
    id: regionId,
    designId: access.image.designId,
    imageId: access.image.imageId,
    source: input.source,
    label: input.label.trim().slice(0, REGION_LABEL_MAX_LENGTH) || input.source,
    maskKey,
    box: input.box,
    score: null,
    isSuggestion: false,
    carriedFromRegionId: null,
  };
  const saved = await deps.writeManualRegion(upload(), region);
  if (saved.isError()) {
    const error = saved.getError();
    if (error instanceof RegionWriteError && error.publication === 'rejected') {
      await removeMask(deps, maskKey);
      return Result.Error(error);
    }
    const found = await findPublishedRegion(deps, regionId, input.imageId);
    if (found.isError()) return Result.Error(error);
    const outcome = found.get();
    if (outcome.type === 'region_not_found') return Result.Error(error);
    if (outcome.region.maskKey !== maskKey) await removeMask(deps, maskKey);
    await removeMask(deps, input.maskKey);
    return (await toRegionView(deps, outcome.region)).map((view) => ({
      type: 'regions_created',
      regions: [view],
    }));
  }
  if (saved.get().type === 'upload_intent_unowned') {
    await removeMask(deps, maskKey);
    return replay();
  }
  await removeMask(deps, input.maskKey);
  return replay();
}
