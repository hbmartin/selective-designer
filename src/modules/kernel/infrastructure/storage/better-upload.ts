import {
  handleRequest,
  RejectUpload,
  route,
  type Router,
} from '@better-upload/server';
import { custom } from '@better-upload/server/clients';
import {
  getObjectBlob,
  listObjectsV2,
  putObject,
} from '@better-upload/server/helpers';
import { Result } from '@bloodyowl/boxed';
import { mapValues } from 'remeda';

import type {
  ObjectBytesOutcome,
  ObjectCopyInput,
  ObjectCopyNewOutcome,
  ObjectCopyOutcome,
  ObjectCreateOutcome,
  ObjectDeleteOutcome,
  ObjectKeyPage,
  ObjectMetadataOutcome,
  ObjectStoragePort,
  ObjectStoredOutcome,
  ObjectUploadRequestHandler,
  ObjectUploadRouteDefinition,
  ObjectWriteInput,
  SignedReadUrlOutcome,
} from '@/modules/kernel/application/ports/object-storage';
import type { ApplicationResult } from '@/modules/kernel/application/result';
import { safeAttachmentFileName } from '@/modules/kernel/domain/attachment-file-name';
import { AppError } from '@/modules/kernel/domain/errors/app-error';
import { ConfigurationError } from '@/modules/kernel/domain/errors/configuration-error';
import { getS3StorageConfig } from '@/modules/kernel/infrastructure/config/storage';

import { OBJECT_COPY_TIMEOUT_MS, readCopySource } from './copy-source';
import {
  discardResponseBody,
  hasOversizedResponseBody,
  readLimitedBody,
} from './limited-response-body';

const OBJECT_DELETE_TIMEOUT_MS = 5_000;
const OBJECT_METADATA_TIMEOUT_MS = 5_000;
const MAX_SIGNED_URL_SECONDS = 7 * 24 * 60 * 60;

const storageError = (code: string, message: string, cause?: unknown) =>
  new AppError({ code, category: 'system', status: 502, message, cause });

const isNotFoundError = (error: unknown) =>
  error instanceof Error && /\b404\b|NoSuchKey|not found/iu.test(error.message);

const createUploadClient = () => {
  const config = getS3StorageConfig();
  return custom({
    host: config.host,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    secure: config.secure,
  });
};

/** Browser CSP must allow the same endpoint used by both kinds of presign. */
export const getS3BucketOrigin = () => {
  try {
    const bucketUrl = new URL(
      createUploadClient().buildBucketUrl(getS3StorageConfig().bucketName)
    );
    if (
      (bucketUrl.protocol === 'https:' || bucketUrl.protocol === 'http:') &&
      !bucketUrl.username &&
      !bucketUrl.password
    )
      return bucketUrl.origin;
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
  }
  throw new ConfigurationError(
    'Invalid S3 bucket URL. Check S3_HOST and S3_BUCKET_NAME.'
  );
};

const toBetterUploadRoute = (definition: ObjectUploadRouteDefinition) =>
  route({
    fileTypes: definition.fileTypes,
    maxFileSize: definition.maxFileSize,
    onBeforeUpload: async ({ req, file }) => {
      const prepared = await definition.prepare({
        headers: req.headers,
        fileType: file.type,
      });
      // Map the provider-neutral rejection to better-upload's mechanism. This
      // adapter is the single seam that speaks the SDK's exception dialect;
      // genuine system failures reject the promise above and propagate.
      if (prepared.isError()) {
        throw new RejectUpload(prepared.getError().messageKey);
      }
      const objectInfo = prepared.get();
      return {
        objectInfo: {
          key: objectInfo.objectKey,
          ...(objectInfo.cacheControl
            ? { cacheControl: objectInfo.cacheControl }
            : {}),
        },
      };
    },
  });

/**
 * better-upload (+ S3-compatible) implementation of {@link ObjectStoragePort}.
 * This adapter is the ONLY place allowed to import `@better-upload/server`.
 */
export class BetterUploadObjectStorage implements ObjectStoragePort {
  async listObjectKeys(
    input: Parameters<ObjectStoragePort['listObjectKeys']>[0]
  ): Promise<ApplicationResult<ObjectKeyPage>> {
    try {
      const client = createUploadClient();
      const fetch = client.s3.fetch.bind(client.s3);
      const signal = AbortSignal.timeout(OBJECT_METADATA_TIMEOUT_MS);
      client.s3.fetch = (request, init) => fetch(request, { ...init, signal });
      const response = await listObjectsV2(client, {
        bucket: getS3StorageConfig().bucketName,
        prefix: input.prefix,
        continuationToken: input.cursor,
        maxKeys: input.limit,
      });
      const nextCursor = response.nextContinuationToken;
      if (
        (String(response.isTruncated) === 'true' && !nextCursor) ||
        (nextCursor && nextCursor === input.cursor)
      )
        return Result.Error(
          storageError(
            'OBJECT_STORAGE_LIST_FAILED',
            'The provider did not advance the listing cursor'
          )
        );
      return Result.Ok({
        keys: response.contents.map((object) => object.key),
        nextCursor,
      });
    } catch (error) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_LIST_FAILED',
          'Object storage listing failed',
          error
        )
      );
    }
  }

  async getObjectMetadata(
    objectKey: string
  ): Promise<ApplicationResult<ObjectMetadataOutcome>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      OBJECT_METADATA_TIMEOUT_MS
    );
    try {
      const config = getS3StorageConfig();
      const client = createUploadClient();
      const response = await client.s3.fetch(
        `${client.buildBucketUrl(config.bucketName)}/${objectKey}`,
        {
          method: 'HEAD',
          signal: controller.signal,
        }
      );
      await discardResponseBody(response);
      if (response.status === 404)
        return Result.Ok({ type: 'object_not_found' });
      if (!response.ok)
        return Result.Error(
          storageError(
            'OBJECT_STORAGE_HEAD_FAILED',
            `Object metadata failed with status ${response.status}`
          )
        );
      const length = response.headers.get('content-length');
      return Result.Ok({
        type: 'object_found',
        contentType: response.headers.get('content-type') ?? undefined,
        byteLength:
          length !== null &&
          Number.isSafeInteger(Number(length)) &&
          Number(length) >= 0
            ? Number(length)
            : undefined,
      });
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_HEAD_FAILED',
          'Object metadata read failed',
          cause
        )
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }
  createUploadRequestHandler(
    routes: Record<string, ObjectUploadRouteDefinition>
  ): ObjectUploadRequestHandler {
    const router = {
      client: createUploadClient(),
      bucketName: getS3StorageConfig().bucketName,
      routes: mapValues(routes, toBetterUploadRoute),
    } satisfies Router;
    return (request) => handleRequest(request, router);
  }

  /**
   * Delete an object via a SigV4-signed `DELETE` issued through the same
   * configured S3 client used for presigning (`client.s3` is an aws4fetch
   * `AwsClient`), so no extra SDK/dependency is needed. S3 returns 204 for a
   * successful delete and 204/404 when the object is already gone — both are
   * treated as success (idempotent).
   */
  async deleteObject(
    objectKey: string
  ): Promise<ApplicationResult<ObjectDeleteOutcome>> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const config = getS3StorageConfig();
      const client = createUploadClient();
      const objectUrl = `${client.buildBucketUrl(config.bucketName)}/${objectKey}`;
      const controller = new AbortController();
      timeoutId = setTimeout(
        () => controller.abort(),
        OBJECT_DELETE_TIMEOUT_MS
      );
      const response = await client.s3.fetch(objectUrl, {
        method: 'DELETE',
        signal: controller.signal,
      });
      await discardResponseBody(response);
      if (response.ok || response.status === 404) {
        return Result.Ok({ type: 'object_deleted' });
      }
      return Result.Error(
        new AppError({
          code: 'OBJECT_STORAGE_DELETE_FAILED',
          category: 'system',
          status: 502,
          message: `Object storage delete failed with status ${response.status}`,
        })
      );
    } catch (error) {
      return Result.Error(
        new AppError({
          code: 'OBJECT_STORAGE_DELETE_FAILED',
          category: 'system',
          status: 502,
          message: 'Object storage delete failed',
          cause: error,
        })
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async putObject(input: {
    objectKey: string;
    body: Uint8Array;
    contentType: string;
    cacheControl?: string;
  }): Promise<ApplicationResult<ObjectStoredOutcome>> {
    try {
      await putObject(createUploadClient(), {
        bucket: getS3StorageConfig().bucketName,
        key: input.objectKey,
        // Copy into a fresh ArrayBuffer-backed view so it satisfies BodyInit.
        body: new Uint8Array(input.body),
        contentType: input.contentType,
        contentLength: input.body.byteLength,
        ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
      });
      return Result.Ok({ type: 'object_stored', objectKey: input.objectKey });
    } catch (error) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_PUT_FAILED',
          'Object storage put failed',
          error
        )
      );
    }
  }

  async getObjectBytes(
    objectKey: string,
    maxBytes?: number
  ): Promise<ApplicationResult<ObjectBytesOutcome>> {
    try {
      if (maxBytes !== undefined) {
        const client = createUploadClient();
        const response = await client.s3.fetch(
          `${client.buildBucketUrl(getS3StorageConfig().bucketName)}/${objectKey}`,
          { signal: AbortSignal.timeout(OBJECT_COPY_TIMEOUT_MS) }
        );
        if (response.status === 404) {
          await discardResponseBody(response);
          return Result.Ok({ type: 'object_not_found' });
        }
        if (!response.ok || hasOversizedResponseBody(response, maxBytes)) {
          await discardResponseBody(response);
          return Result.Error(
            storageError(
              'OBJECT_STORAGE_GET_FAILED',
              'Bounded object read was rejected'
            )
          );
        }
        const bytes = await readLimitedBody(response, maxBytes);
        if (!bytes)
          return Result.Error(
            storageError(
              'OBJECT_STORAGE_READ_LIMIT',
              'Stored object exceeds read limit'
            )
          );
        return Result.Ok({
          type: 'object_found',
          bytes,
          contentType: response.headers.get('content-type') ?? undefined,
        });
      }

      const object = await getObjectBlob(createUploadClient(), {
        bucket: getS3StorageConfig().bucketName,
        key: objectKey,
      });
      return Result.Ok({
        type: 'object_found',
        bytes: new Uint8Array(await object.blob.arrayBuffer()),
        contentType: object.contentType ?? undefined,
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return Result.Ok({ type: 'object_not_found' });
      }
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_GET_FAILED',
          'Object storage get failed',
          error
        )
      );
    }
  }

  /**
   * Presign a `GET` with aws4fetch query signing. better-upload's
   * `presignGetObject` cannot set `response-content-disposition`, so the URL
   * is built here with the same client.
   */
  async createSignedReadUrl(input: {
    objectKey: string;
    expiresInSeconds: number;
    attachmentFileName?: string;
  }): Promise<ApplicationResult<SignedReadUrlOutcome>> {
    try {
      const config = getS3StorageConfig();
      const client = createUploadClient();
      const url = new URL(
        `${client.buildBucketUrl(config.bucketName)}/${input.objectKey}`
      );
      url.searchParams.set(
        'X-Amz-Expires',
        String(
          Math.min(Math.max(1, input.expiresInSeconds), MAX_SIGNED_URL_SECONDS)
        )
      );
      if (input.attachmentFileName) {
        url.searchParams.set(
          'response-content-disposition',
          `attachment; filename="${safeAttachmentFileName(input.attachmentFileName)}"`
        );
      }
      const signed = await client.s3.sign(url.toString(), {
        method: 'GET',
        aws: { signQuery: true, allHeaders: true },
      });
      return Result.Ok({ type: 'signed_read_url', url: signed.url });
    } catch (error) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_SIGN_FAILED',
          'Object storage URL signing failed',
          error
        )
      );
    }
  }

  async createObject(
    input: ObjectWriteInput
  ): Promise<ApplicationResult<ObjectCreateOutcome>> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const config = getS3StorageConfig();
      const client = createUploadClient();
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), OBJECT_COPY_TIMEOUT_MS);
      const response = await client.s3.fetch(
        `${client.buildBucketUrl(config.bucketName)}/${input.objectKey}`,
        {
          method: 'PUT',
          signal: controller.signal,
          headers: {
            'If-None-Match': '*',
            'Content-Type': input.contentType,
            'Content-Length': String(input.body.byteLength),
            ...(input.cacheControl
              ? { 'Cache-Control': input.cacheControl }
              : {}),
          },
          body: new Uint8Array(input.body),
        }
      );
      await discardResponseBody(response);
      if (response.status === 412)
        return Result.Ok({ type: 'object_already_exists' });
      if (response.ok)
        return Result.Ok({
          type: 'object_created',
          objectKey: input.objectKey,
        });
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_CREATE_FAILED',
          `Object storage create failed with status ${response.status}`
        )
      );
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_CREATE_FAILED',
          'Object storage create failed',
          cause
        )
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async copyNewObjectFromUrl(
    input: ObjectCopyInput
  ): Promise<ApplicationResult<ObjectCopyNewOutcome>> {
    const downloaded = await readCopySource(input);
    if (downloaded.isError()) return Result.Error(downloaded.getError());
    const source = downloaded.get();
    if (source.type !== 'copy_source_downloaded') return Result.Ok(source);
    return this.createObject({
      objectKey: input.objectKey,
      body: source.bytes,
      contentType: source.contentType,
      ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
    });
  }

  async copyFromUrl(
    input: ObjectCopyInput
  ): Promise<ApplicationResult<ObjectCopyOutcome>> {
    const downloaded = await readCopySource(input);
    if (downloaded.isError()) return Result.Error(downloaded.getError());
    const source = downloaded.get();
    if (source.type !== 'copy_source_downloaded') return Result.Ok(source);
    const stored = await this.putObject({
      objectKey: input.objectKey,
      body: source.bytes,
      contentType: source.contentType,
      ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
    });
    if (stored.isError()) return Result.Error(stored.getError());
    return Result.Ok({
      type: 'object_copied',
      objectKey: input.objectKey,
      contentType: source.contentType,
      byteLength: source.bytes.byteLength,
    });
  }
}
