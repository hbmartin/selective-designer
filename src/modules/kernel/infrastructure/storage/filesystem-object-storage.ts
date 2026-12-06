import { Result } from '@bloodyowl/boxed';
import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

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
import { getFilesystemStorageConfig } from '@/modules/kernel/infrastructure/config/storage';

import { readCopySource } from './copy-source';
import { readLimitedBody } from './limited-response-body';
import {
  LOCAL_STORAGE_PATHNAME,
  signLocalStorageGrant,
  verifyLocalStorageGrant,
} from './local-storage-url';

const MAX_SIGNED_URL_SECONDS = 7 * 24 * 60 * 60;
const UPLOAD_URL_SECONDS = 120;
const MAX_OBJECT_KEY_LENGTH = 1024;
/** The header is the key, a content type and a cache policy; this bounds it. */
const MAX_HEADER_BYTES = 8 * 1024;
const NEWLINE = 0x0a;

/**
 * Types the app may show inline from its own origin. Anything else is sent as
 * a download, so stored bytes can never run as a page of this app.
 */
const INLINE_CONTENT_TYPES = new Set([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const storageError = (code: string, message: string, cause?: unknown) =>
  new AppError({ code, category: 'system', status: 502, message, cause });

const malformedObject = (cause?: unknown) =>
  storageError(
    'OBJECT_STORAGE_MALFORMED',
    'Stored object has an invalid header',
    cause
  );

const hasErrorCode = (error: unknown, code: string) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === code;

const isValidObjectKey = (objectKey: string) =>
  objectKey.length > 0 &&
  objectKey.length <= MAX_OBJECT_KEY_LENGTH &&
  // oxlint-disable-next-line no-control-regex -- control characters are what this rejects.
  !/[\u0000-\u001f\u007f]/u.test(objectKey);

const objectHeaderSchema = z.object({
  key: z.string(),
  contentType: z.string(),
  cacheControl: z.string().optional(),
});
type ObjectHeader = z.infer<typeof objectHeaderSchema>;

const parseObjectHeader = (buffer: Buffer) => {
  const end = buffer.subarray(0, MAX_HEADER_BYTES).indexOf(NEWLINE);
  if (end === -1) throw malformedObject();
  try {
    return {
      header: objectHeaderSchema.parse(
        JSON.parse(buffer.subarray(0, end).toString('utf8'))
      ),
      headerBytes: end + 1,
    };
  } catch (error) {
    throw malformedObject(error);
  }
};

const uploadRequestSchema = z.object({
  route: z.string().min(1),
  files: z
    .array(
      z.object({
        name: z.string().min(1),
        size: z.number().int().nonnegative(),
        type: z.string(),
      })
    )
    .min(1),
  metadata: z.unknown().optional(),
});

const isFileTypeAllowed = (fileType: string, allowed: readonly string[]) =>
  allowed.some((type) =>
    type.endsWith('/*')
      ? fileType.startsWith(type.slice(0, -1))
      : type === fileType
  );

const uploadError = (status: number, type: string, message: string) =>
  Response.json({ error: { type, message } }, { status });

const mediaType = (value: string | null) =>
  (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

export type FilesystemObjectStorageOptions = {
  /** Folder holding the objects. Defaults to `LOCAL_STORAGE_DIR`. */
  directory?: string;
  /** App origin for signed read URLs. Defaults to `VITE_BASE_URL`. */
  baseUrl?: string;
  /** Secret the URL-signing key is derived from. Defaults to `AUTH_SECRET`. */
  signingSecret?: string;
  /** Milliseconds since the epoch; signed URLs expire against this. */
  now?: () => number;
};

/**
 * Local-folder implementation of {@link ObjectStoragePort} for development and
 * tests. Objects are shared through the filesystem, so the web server, workflow
 * steps, CLI scripts and test fixtures all see the same store without a
 * storage server. Signed URLs point back at this app (`handleRequest`).
 *
 * Each object is one file named by the hash of its key: a one-line JSON header
 * followed by the bytes. One file per object keeps create-only writes atomic,
 * and hashed names mean a key can never address a path outside the folder.
 */
export class FilesystemObjectStorage implements ObjectStoragePort {
  private readonly options: FilesystemObjectStorageOptions;

  constructor(options: FilesystemObjectStorageOptions = {}) {
    this.options = options;
  }

  private root() {
    return path.resolve(
      this.options.directory ?? getFilesystemStorageConfig().directory
    );
  }

  private signingSecret() {
    return (
      this.options.signingSecret ?? getFilesystemStorageConfig().signingSecret
    );
  }

  private nowSeconds() {
    return Math.floor((this.options.now ?? Date.now)() / 1000);
  }

  private objectPath(objectKey: string) {
    const name = createHash('sha256').update(objectKey).digest('hex');
    return path.join(this.root(), 'objects', name.slice(0, 2), name);
  }

  /** Write the whole object to a private temporary file; the caller publishes it. */
  private async writeTemporary(input: ObjectWriteInput) {
    const header: ObjectHeader = {
      key: input.objectKey,
      contentType: input.contentType,
      ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
    };
    const headerBytes = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8');
    if (headerBytes.byteLength > MAX_HEADER_BYTES) {
      throw storageError(
        'OBJECT_STORAGE_HEADER_TOO_LARGE',
        'Stored object header exceeds the byte limit'
      );
    }
    const temporaryDirectory = path.join(this.root(), 'tmp');
    await Promise.all([
      mkdir(temporaryDirectory, { recursive: true }),
      mkdir(path.dirname(this.objectPath(input.objectKey)), {
        recursive: true,
      }),
    ]);
    const temporaryPath = path.join(temporaryDirectory, randomUUID());
    await writeFile(temporaryPath, Buffer.concat([headerBytes, input.body]));
    return temporaryPath;
  }

  private readHeader(objectKey: string) {
    return this.readHeaderFile(this.objectPath(objectKey));
  }

  private async readHeaderFile(filename: string): Promise<
    | {
        header: ObjectHeader;
        headerBytes: number;
        totalBytes: number;
      }
    | undefined
  > {
    let handle;
    try {
      handle = await open(filename, 'r');
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return undefined;
      throw error;
    }
    try {
      const buffer = Buffer.alloc(MAX_HEADER_BYTES);
      const [{ bytesRead }, { size }] = await Promise.all([
        handle.read(buffer, 0, MAX_HEADER_BYTES, 0),
        handle.stat(),
      ]);
      return {
        ...parseObjectHeader(buffer.subarray(0, bytesRead)),
        totalBytes: size,
      };
    } finally {
      await handle.close();
    }
  }

  async listObjectKeys(
    input: Parameters<ObjectStoragePort['listObjectKeys']>[0]
  ): Promise<ApplicationResult<ObjectKeyPage>> {
    const entries = async (directory: string) =>
      readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT')) return [];
        throw error;
      });
    try {
      const root = path.join(this.root(), 'objects');
      const shards = (await entries(root))
        .filter(
          (entry) => entry.isDirectory() && /^[a-f0-9]{2}$/u.test(entry.name)
        )
        .map((entry) => entry.name)
        .sort();
      const keys: string[] = [];
      let visited = 0;
      let malformed = 0;
      const page = (nextCursor?: string) =>
        Result.Ok({
          keys,
          ...(malformed ? { malformed } : {}),
          ...(nextCursor ? { nextCursor } : {}),
        });
      for (const shard of shards) {
        if (input.cursor && shard < input.cursor.slice(0, 2)) continue;
        const directory = path.join(root, shard);
        // oxlint-disable-next-line no-await-in-loop -- only open one shard per traversal step.
        const files = (await entries(directory))
          .filter(
            (entry) => entry.isFile() && /^[a-f0-9]{64}$/u.test(entry.name)
          )
          .map((entry) => entry.name)
          .sort();
        for (const file of files) {
          const cursor = `${shard}/${file}`;
          if (input.cursor && cursor <= input.cursor) continue;
          const filename = path.join(directory, file);
          // oxlint-disable-next-line no-await-in-loop -- keep the bounded header scan sequential.
          const stored = await this.readHeaderFile(filename).catch(
            (error: unknown) => {
              if (!hasErrorCode(error, 'OBJECT_STORAGE_MALFORMED')) throw error;
              malformed += 1;
              return undefined;
            }
          );
          const key = stored?.header.key;
          if (
            key?.startsWith(input.prefix) &&
            this.objectPath(key) === filename
          )
            keys.push(key);
          visited += 1;
          if (visited >= input.limit) return page(cursor);
        }
      }
      return page();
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
    if (!isValidObjectKey(objectKey)) {
      return Result.Ok({ type: 'object_not_found' });
    }
    try {
      const found = await this.readHeader(objectKey);
      if (!found) return Result.Ok({ type: 'object_not_found' });
      return Result.Ok({
        type: 'object_found',
        contentType: found.header.contentType,
        byteLength: found.totalBytes - found.headerBytes,
      });
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_HEAD_FAILED',
          'Object metadata read failed',
          cause
        )
      );
    }
  }

  /** The whole object, or `undefined` when the key is not stored. */
  private async readObject(
    objectKey: string,
    maxBytes?: number
  ): Promise<{ header: ObjectHeader; bytes: Uint8Array } | undefined> {
    let file: Buffer;
    try {
      const filename = this.objectPath(objectKey);
      if (maxBytes === undefined) {
        file = await readFile(filename);
      } else {
        const handle = await open(filename, 'r');
        try {
          // The file handle pins the current immutable version through replacement.
          if ((await handle.stat()).size > maxBytes + MAX_HEADER_BYTES) {
            throw storageError(
              'OBJECT_STORAGE_READ_LIMIT',
              'Stored object exceeds read limit'
            );
          }
          file = await handle.readFile();
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return undefined;
      throw error;
    }
    const { header, headerBytes } = parseObjectHeader(file);
    if (maxBytes !== undefined && file.byteLength - headerBytes > maxBytes)
      throw storageError(
        'OBJECT_STORAGE_READ_LIMIT',
        'Stored object exceeds read limit'
      );
    return {
      header,
      // Copy so callers never hold a view into the whole file buffer.
      bytes: new Uint8Array(file.subarray(headerBytes)),
    };
  }

  async getObjectBytes(
    objectKey: string,
    maxBytes?: number
  ): Promise<ApplicationResult<ObjectBytesOutcome>> {
    if (!isValidObjectKey(objectKey)) {
      return Result.Ok({ type: 'object_not_found' });
    }
    try {
      const object = await this.readObject(objectKey, maxBytes);
      if (!object) return Result.Ok({ type: 'object_not_found' });
      return Result.Ok({
        type: 'object_found',
        bytes: object.bytes,
        contentType: object.header.contentType,
      });
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_GET_FAILED',
          'Object storage get failed',
          cause
        )
      );
    }
  }

  async deleteObject(
    objectKey: string
  ): Promise<ApplicationResult<ObjectDeleteOutcome>> {
    if (!isValidObjectKey(objectKey)) {
      return Result.Ok({ type: 'object_deleted' });
    }
    try {
      await unlink(this.objectPath(objectKey));
      return Result.Ok({ type: 'object_deleted' });
    } catch (cause) {
      if (hasErrorCode(cause, 'ENOENT')) {
        return Result.Ok({ type: 'object_deleted' });
      }
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_DELETE_FAILED',
          'Object storage delete failed',
          cause
        )
      );
    }
  }

  async putObject(
    input: ObjectWriteInput
  ): Promise<ApplicationResult<ObjectStoredOutcome>> {
    if (!isValidObjectKey(input.objectKey)) {
      return Result.Error(
        storageError('OBJECT_STORAGE_PUT_FAILED', 'Object key is not valid')
      );
    }
    let temporaryPath: string | undefined;
    try {
      temporaryPath = await this.writeTemporary(input);
      // A rename replaces any earlier object in one step.
      await rename(temporaryPath, this.objectPath(input.objectKey));
      temporaryPath = undefined;
      return Result.Ok({ type: 'object_stored', objectKey: input.objectKey });
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_PUT_FAILED',
          'Object storage put failed',
          cause
        )
      );
    } finally {
      if (temporaryPath) await unlink(temporaryPath).catch(() => {});
    }
  }

  async createObject(
    input: ObjectWriteInput
  ): Promise<ApplicationResult<ObjectCreateOutcome>> {
    if (!isValidObjectKey(input.objectKey)) {
      return Result.Error(
        storageError('OBJECT_STORAGE_CREATE_FAILED', 'Object key is not valid')
      );
    }
    let temporaryPath: string | undefined;
    try {
      temporaryPath = await this.writeTemporary(input);
      // A hard link fails when the name exists, so exactly one writer wins and
      // the loser never changes the stored object.
      await link(temporaryPath, this.objectPath(input.objectKey));
      return Result.Ok({ type: 'object_created', objectKey: input.objectKey });
    } catch (cause) {
      if (hasErrorCode(cause, 'EEXIST')) {
        return Result.Ok({ type: 'object_already_exists' });
      }
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_CREATE_FAILED',
          'Object storage create failed',
          cause
        )
      );
    } finally {
      if (temporaryPath) await unlink(temporaryPath).catch(() => {});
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

  /**
   * The URL is absolute because fake model providers fetch it from the server,
   * and it is authorised by its signature alone: no cookie is involved.
   */
  async createSignedReadUrl(input: {
    objectKey: string;
    expiresInSeconds: number;
    attachmentFileName?: string;
  }): Promise<ApplicationResult<SignedReadUrlOutcome>> {
    const secret = this.signingSecret();
    const baseUrl =
      this.options.baseUrl ?? getFilesystemStorageConfig().baseUrl;
    if (!secret || !baseUrl) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_SIGN_FAILED',
          'Signed URLs need VITE_BASE_URL and AUTH_SECRET'
        )
      );
    }
    try {
      const query = signLocalStorageGrant({
        secret,
        grant: {
          method: 'GET',
          objectKey: input.objectKey,
          ...(input.attachmentFileName
            ? {
                attachmentFileName: safeAttachmentFileName(
                  input.attachmentFileName
                ),
              }
            : {}),
        },
        expiresAtSeconds:
          this.nowSeconds() +
          Math.min(Math.max(1, input.expiresInSeconds), MAX_SIGNED_URL_SECONDS),
      });
      return Result.Ok({
        type: 'signed_read_url',
        url: new URL(`${LOCAL_STORAGE_PATHNAME}?${query}`, baseUrl).toString(),
      });
    } catch (cause) {
      return Result.Error(
        storageError(
          'OBJECT_STORAGE_SIGN_FAILED',
          'Object storage URL signing failed',
          cause
        )
      );
    }
  }

  /**
   * Answers the upload client's first request the way the S3 adapter does,
   * but grants an upload to this app instead of to a bucket. The grant pins
   * the key, type and exact length the server agreed to.
   */
  createUploadRequestHandler(
    routes: Record<string, ObjectUploadRouteDefinition>
  ): ObjectUploadRequestHandler {
    return async (request) => {
      if (request.method !== 'POST') {
        return uploadError(405, 'invalid_request', 'Method not allowed.');
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return uploadError(400, 'invalid_request', 'Invalid JSON body.');
      }
      const parsed = uploadRequestSchema.safeParse(body);
      if (!parsed.success) {
        return uploadError(
          400,
          'invalid_request',
          'Invalid file upload schema.'
        );
      }
      const definition = Object.hasOwn(routes, parsed.data.route)
        ? routes[parsed.data.route]
        : undefined;
      if (!definition) {
        return uploadError(404, 'invalid_request', 'Upload route not found.');
      }
      const [file, ...others] = parsed.data.files;
      if (!file || others.length > 0) {
        return uploadError(
          400,
          'too_many_files',
          'Multiple files are not allowed.'
        );
      }
      if (file.size > definition.maxFileSize) {
        return uploadError(
          400,
          'file_too_large',
          'One or more files are too large.'
        );
      }
      if (
        definition.fileTypes.length > 0 &&
        !isFileTypeAllowed(file.type, definition.fileTypes)
      ) {
        return uploadError(
          400,
          'invalid_file_type',
          'One or more files have an invalid file type.'
        );
      }
      const prepared = await definition.prepare({
        headers: request.headers,
        fileType: file.type,
      });
      if (prepared.isError()) {
        return uploadError(400, 'rejected', prepared.getError().messageKey);
      }
      const secret = this.signingSecret();
      if (!secret) {
        throw storageError(
          'OBJECT_STORAGE_SIGN_FAILED',
          'Upload URLs need AUTH_SECRET'
        );
      }
      const { objectKey, cacheControl } = prepared.get();
      const query = signLocalStorageGrant({
        secret,
        grant: {
          method: 'PUT',
          objectKey,
          contentType: file.type,
          byteLength: file.size,
          ...(cacheControl ? { cacheControl } : {}),
        },
        expiresAtSeconds: this.nowSeconds() + UPLOAD_URL_SECONDS,
      });
      return Response.json({
        files: [
          {
            // Relative, so the upload always goes to the origin the page is on.
            signedUrl: `${LOCAL_STORAGE_PATHNAME}?${query}`,
            file: {
              ...file,
              objectInfo: { key: objectKey, metadata: {}, cacheControl },
            },
            headers: {},
          },
        ],
        metadata: {},
      });
    };
  }

  /** Serve a signed read or accept a signed upload. */
  async handleRequest(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'PUT') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET, PUT' },
      });
    }
    const secret = this.signingSecret();
    if (!secret) return new Response('Forbidden', { status: 403 });
    const verified = verifyLocalStorageGrant({
      secret,
      method,
      params: new URL(request.url).searchParams,
      nowSeconds: this.nowSeconds(),
    });
    if (verified.type !== 'grant_valid') {
      return new Response('Forbidden', { status: 403 });
    }
    const { grant } = verified;
    return grant.method === 'GET'
      ? this.serveObject(grant)
      : this.acceptUpload(request, grant);
  }

  private async serveObject(grant: {
    objectKey: string;
    attachmentFileName?: string;
  }): Promise<Response> {
    if (!isValidObjectKey(grant.objectKey)) {
      return new Response('Not Found', { status: 404 });
    }
    let object;
    try {
      object = await this.readObject(grant.objectKey);
    } catch {
      return new Response('Storage Unavailable', { status: 502 });
    }
    if (!object) return new Response('Not Found', { status: 404 });
    const contentType = mediaType(object.header.contentType);
    const inline = INLINE_CONTENT_TYPES.has(contentType);
    const headers = new Headers({
      'Content-Type': inline ? contentType : 'application/octet-stream',
      'Content-Length': String(object.bytes.byteLength),
      'Cache-Control': object.header.cacheControl ?? 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (grant.attachmentFileName || !inline) {
      headers.set(
        'Content-Disposition',
        `attachment; filename="${safeAttachmentFileName(grant.attachmentFileName ?? 'download')}"`
      );
    }
    return new Response(new Uint8Array(object.bytes), { headers });
  }

  private async acceptUpload(
    request: Request,
    grant: {
      objectKey: string;
      contentType: string;
      byteLength: number;
      cacheControl?: string;
    }
  ): Promise<Response> {
    if (
      mediaType(request.headers.get('content-type')) !==
      mediaType(grant.contentType)
    ) {
      return new Response('Content type does not match the upload grant', {
        status: 400,
      });
    }
    const declared = request.headers.get('content-length');
    if (declared !== null && Number(declared) !== grant.byteLength) {
      return new Response('Length does not match the upload grant', {
        status: 400,
      });
    }
    const body = await readLimitedBody(request, grant.byteLength);
    if (!body || body.byteLength !== grant.byteLength) {
      return new Response('Length does not match the upload grant', {
        status: 400,
      });
    }
    const stored = await this.putObject({
      objectKey: grant.objectKey,
      body,
      contentType: grant.contentType,
      ...(grant.cacheControl ? { cacheControl: grant.cacheControl } : {}),
    });
    if (stored.isError()) {
      return new Response('Storage Unavailable', { status: 502 });
    }
    return new Response(null, { status: 200 });
  }
}
