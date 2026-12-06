import type { ObjectStoragePort } from '@/modules/kernel/application/ports/object-storage';
import { getStorageMode } from '@/modules/kernel/infrastructure/config/storage';

import { BetterUploadObjectStorage, getS3BucketOrigin } from './better-upload';
import { FilesystemObjectStorage } from './filesystem-object-storage';

export const getBrowserObjectStorageOrigin = () =>
  getStorageMode() === 's3' ? getS3BucketOrigin() : undefined;

/** Name of the store behind the port, for telemetry attributes. */
export const getObjectStorageProvider = () =>
  getStorageMode() === 'filesystem' ? 'filesystem' : 'better-upload';

/**
 * The object store selected by `STORAGE_MODE`. Both adapters keep no state in
 * memory, so separate instances in the web server, workflow steps and scripts
 * always agree.
 */
export const createObjectStorage = (): ObjectStoragePort =>
  getStorageMode() === 'filesystem'
    ? new FilesystemObjectStorage()
    : new BetterUploadObjectStorage();

/**
 * Serves the filesystem store's signed URLs. With S3 storage the bucket
 * serves its own URLs, so this path does not exist.
 */
export const handleLocalStorageRequest = (request: Request) =>
  getStorageMode() === 'filesystem'
    ? new FilesystemObjectStorage().handleRequest(request)
    : Promise.resolve(new Response('Not Found', { status: 404 }));
