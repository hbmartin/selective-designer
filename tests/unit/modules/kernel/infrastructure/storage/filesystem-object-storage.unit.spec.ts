import { Result } from '@bloodyowl/boxed';
import { okValue } from '@tests/support/result';
import { makeTestSecret } from '@tests/support/test-secrets';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ObjectUploadRouteDefinition } from '@/modules/kernel';
import { UploadRejectedError } from '@/modules/kernel';
import { FilesystemObjectStorage } from '@/modules/kernel/backend';

const ORIGIN = 'http://localhost:3000';
const SECRET = makeTestSecret('filesystem-storage');

let parent: string;
let directory: string;
let nowMs: number;

const createStorage = (overrides: { signingSecret?: string } = {}) =>
  new FilesystemObjectStorage({
    directory,
    baseUrl: ORIGIN,
    signingSecret: overrides.signingSecret ?? SECRET,
    now: () => nowMs,
  });

const signedReadUrl = async (
  storage: FilesystemObjectStorage,
  objectKey: string,
  expiresInSeconds = 60
) =>
  new URL(
    okValue(await storage.createSignedReadUrl({ objectKey, expiresInSeconds }))
      .url
  );

const routes = (
  overrides: Partial<ObjectUploadRouteDefinition> = {}
): Record<string, ObjectUploadRouteDefinition> => ({
  baseImage: {
    fileTypes: ['image/png', 'image/jpeg'],
    maxFileSize: 16,
    prepare: async () =>
      Result.Ok({
        objectKey: 'uploads/base.png',
        cacheControl: 'private, max-age=60',
      }),
    ...overrides,
  },
});

const negotiate = (
  storage: FilesystemObjectStorage,
  body: unknown,
  definitions = routes()
) =>
  storage.createUploadRequestHandler(definitions)(
    new Request(`${ORIGIN}/api/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

const uploadRequest = (file: { size?: number; type?: string } = {}) => ({
  route: 'baseImage',
  files: [
    { name: 'base.png', size: file.size ?? 4, type: file.type ?? 'image/png' },
  ],
});

beforeEach(async () => {
  parent = await mkdtemp(path.join(tmpdir(), 'filesystem-storage-'));
  directory = path.join(parent, 'store');
  nowMs = Date.parse('2026-12-05T12:00:00Z');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(parent, { recursive: true, force: true });
});

describe('object write header limit', () => {
  const objectKey = 'uploads/base.png';
  const contentType = 'image/png';
  const body = Uint8Array.of(42);
  const cacheControl = 'é'.repeat(100);
  const headerBytes = Buffer.byteLength(
    JSON.stringify({ key: objectKey, contentType, cacheControl }) + '\n'
  );
  const atLimit = {
    objectKey,
    contentType,
    body,
    cacheControl: cacheControl + 'x'.repeat(8192 - headerBytes),
  };
  const oversized = { ...atLimit, cacheControl: atLimit.cacheControl + 'x' };

  it.each(['putObject', 'createObject'] as const)(
    '%s enforces the encoded header limit before writing',
    async (write) => {
      const storage = createStorage();
      const writeHeader = (input: typeof atLimit) =>
        write === 'putObject'
          ? storage.putObject(input).then((result) => result.map(() => null))
          : storage
              .createObject(input)
              .then((result) => result.map(() => null));
      expect((await writeHeader(oversized)).isError()).toBe(true);
      expect(await readdir(parent)).toEqual([]);

      okValue(await writeHeader(atLimit));
      expect(okValue(await storage.getObjectBytes(objectKey, 1))).toEqual({
        type: 'object_found',
        bytes: body,
        contentType,
      });
    }
  );

  it('leaves the previous object readable after rejecting a replacement', async () => {
    const storage = createStorage();
    okValue(await storage.putObject(atLimit));
    expect(
      (
        await storage.putObject({ ...oversized, body: Uint8Array.of(9) })
      ).isError()
    ).toBe(true);
    const response = await storage.handleRequest(
      new Request(await signedReadUrl(storage, objectKey))
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
  });
});

describe('object key listing', () => {
  it.each(['missing newline', 'broken JSON\n', '{}\n'])(
    'advances past an object with a malformed header (%j)',
    async (invalidHeader) => {
      const storage = createStorage();
      const prefix = 'region-masks/staged-v2/';
      const names = ['broken', 'good']
        .map((id) => {
          const key = prefix + id + '.png';
          return { key, hash: createHash('sha256').update(key).digest('hex') };
        })
        .sort((a, b) => a.hash.localeCompare(b.hash));
      const [broken, good] = names;
      if (!broken || !good) throw new Error('Missing fixture key');
      const shard = path.join(directory, 'objects', broken.hash.slice(0, 2));
      await mkdir(shard, { recursive: true });
      await writeFile(path.join(shard, broken.hash), invalidHeader);
      okValue(
        await storage.putObject({
          objectKey: good.key,
          contentType: 'image/png',
          body: Uint8Array.of(1),
        })
      );
      const first = okValue(await storage.listObjectKeys({ prefix, limit: 1 }));
      expect(first).toEqual({
        keys: [],
        malformed: 1,
        nextCursor: `${broken.hash.slice(0, 2)}/${broken.hash}`,
      });
      expect(
        okValue(
          await storage.listObjectKeys({
            prefix,
            cursor: first.nextCursor,
            limit: 1,
          })
        ).keys
      ).toEqual([good.key]);
      expect((await storage.getObjectMetadata(broken.key)).isError()).toBe(
        true
      );
      expect((await storage.getObjectBytes(broken.key)).isError()).toBe(true);
    }
  );

  it('reports directory I/O errors', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'objects'), '');
    const result = await createStorage().listObjectKeys({
      prefix: 'uploads/',
      limit: 1,
    });
    expect(result.isError() && result.getError().code).toBe(
      'OBJECT_STORAGE_LIST_FAILED'
    );
  });
});

describe('signed read URLs', () => {
  it('issues an absolute URL on the app origin', async () => {
    const url = await signedReadUrl(createStorage(), 'designs/a/base.png');
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe('/api/local-storage');
  });

  it.each([
    ['another key', (url: URL) => url.searchParams.set('k', 'designs/b.png')],
    ['a later expiry', (url: URL) => url.searchParams.set('e', '9999999999')],
    [
      'an added download name',
      (url: URL) => url.searchParams.set('d', 'x.png'),
    ],
    ['a missing signature', (url: URL) => url.searchParams.delete('s')],
    ['a truncated signature', (url: URL) => url.searchParams.set('s', 'AAAA')],
  ])('refuses a URL changed to %s', async (_label, tamper) => {
    const storage = createStorage();
    await storage.putObject({
      objectKey: 'designs/a/base.png',
      body: Uint8Array.of(1),
      contentType: 'image/png',
    });
    await storage.putObject({
      objectKey: 'designs/b.png',
      body: Uint8Array.of(2),
      contentType: 'image/png',
    });
    const url = await signedReadUrl(storage, 'designs/a/base.png');
    expect((await storage.handleRequest(new Request(url))).status).toBe(200);

    tamper(url);
    expect((await storage.handleRequest(new Request(url))).status).toBe(403);
  });

  it('refuses a URL once it has expired', async () => {
    const storage = createStorage();
    await storage.putObject({
      objectKey: 'a.png',
      body: Uint8Array.of(1),
      contentType: 'image/png',
    });
    const url = await signedReadUrl(storage, 'a.png', 60);
    nowMs += 59_000;
    expect((await storage.handleRequest(new Request(url))).status).toBe(200);
    nowMs += 1_000;
    expect((await storage.handleRequest(new Request(url))).status).toBe(403);
  });

  it('refuses a URL signed with a different secret', async () => {
    const url = await signedReadUrl(
      createStorage({ signingSecret: makeTestSecret('another') }),
      'a.png'
    );
    expect((await createStorage().handleRequest(new Request(url))).status).toBe(
      403
    );
  });

  it('does not let a read URL write', async () => {
    const storage = createStorage();
    const url = await signedReadUrl(storage, 'a.png');
    const response = await storage.handleRequest(
      new Request(url, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: Uint8Array.of(1),
      })
    );
    expect(response.status).toBe(403);
    expect(okValue(await storage.getObjectMetadata('a.png')).type).toBe(
      'object_not_found'
    );
  });

  it('fails to sign without a base URL or secret', async () => {
    const storage = new FilesystemObjectStorage({
      directory,
      baseUrl: '',
      signingSecret: SECRET,
    });
    const result = await storage.createSignedReadUrl({
      objectKey: 'a.png',
      expiresInSeconds: 60,
    });
    expect(result.isError() && result.getError().code).toBe(
      'OBJECT_STORAGE_SIGN_FAILED'
    );
  });

  it('rejects other methods', async () => {
    const storage = createStorage();
    const url = await signedReadUrl(storage, 'a.png');
    expect(
      (await storage.handleRequest(new Request(url, { method: 'DELETE' })))
        .status
    ).toBe(405);
  });
});

describe('serving', () => {
  it('sends stored cache policy and forbids content sniffing', async () => {
    const storage = createStorage();
    await storage.putObject({
      objectKey: 'a.png',
      body: Uint8Array.of(1, 2),
      contentType: 'image/png',
      cacheControl: 'private, max-age=60',
    });
    const response = await storage.handleRequest(
      new Request(await signedReadUrl(storage, 'a.png'))
    );
    expect(response.headers.get('cache-control')).toBe('private, max-age=60');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-length')).toBe('2');
    expect(response.headers.get('content-disposition')).toBeNull();
  });

  it.each(['text/html', 'image/svg+xml'])(
    'sends %s as a download so it cannot run on the app origin',
    async (contentType) => {
      const storage = createStorage();
      await storage.putObject({
        objectKey: 'page',
        body: new TextEncoder().encode('<script>alert(1)</script>'),
        contentType,
      });
      const response = await storage.handleRequest(
        new Request(await signedReadUrl(storage, 'page'))
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(
        'application/octet-stream'
      );
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="download"'
      );
    }
  );
});

describe('object keys', () => {
  it('keeps a key with parent-directory segments inside the store', async () => {
    const storage = createStorage();
    const objectKey = '../../../escaped.png';
    okValue(
      await storage.putObject({
        objectKey,
        body: Uint8Array.of(1),
        contentType: 'image/png',
      })
    );
    expect(await readdir(parent)).toEqual(['store']);
    expect(okValue(await storage.getObjectMetadata(objectKey)).type).toBe(
      'object_found'
    );
  });

  it.each(['', 'a\u0000b', 'a\nb', 'x'.repeat(1025)])(
    'refuses to write the invalid key %j',
    async (objectKey) => {
      const storage = createStorage();
      const input = { objectKey, body: Uint8Array.of(1), contentType: 'a/b' };
      expect((await storage.putObject(input)).isError()).toBe(true);
      expect((await storage.createObject(input)).isError()).toBe(true);
      expect(okValue(await storage.getObjectBytes(objectKey)).type).toBe(
        'object_not_found'
      );
    }
  );

  it('does not confuse a key with a longer key that shares its prefix', async () => {
    const storage = createStorage();
    await storage.putObject({
      objectKey: 'designs/a',
      body: Uint8Array.of(1),
      contentType: 'image/png',
    });
    await storage.putObject({
      objectKey: 'designs/a/b',
      body: Uint8Array.of(2, 2),
      contentType: 'image/png',
    });
    expect(okValue(await storage.getObjectMetadata('designs/a'))).toMatchObject(
      { byteLength: 1 }
    );
    expect(
      okValue(await storage.getObjectMetadata('designs/a/b'))
    ).toMatchObject({ byteLength: 2 });
  });
});

describe('uploads', () => {
  it('grants an upload in the shape the upload client reads', async () => {
    const storage = createStorage();
    const response = await negotiate(storage, uploadRequest());
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual({
      files: [
        {
          signedUrl: expect.stringMatching(/^\/api\/local-storage\?/u),
          file: {
            name: 'base.png',
            size: 4,
            type: 'image/png',
            objectInfo: {
              key: 'uploads/base.png',
              metadata: {},
              cacheControl: 'private, max-age=60',
            },
          },
          headers: {},
        },
      ],
      metadata: {},
    });
  });

  it('stores exactly the granted upload', async () => {
    const storage = createStorage();
    const payload = await (await negotiate(storage, uploadRequest())).json();
    const put = (body: Uint8Array<ArrayBuffer>, contentType = 'image/png') =>
      storage.handleRequest(
        new Request(new URL(payload.files[0].signedUrl, ORIGIN), {
          method: 'PUT',
          headers: { 'content-type': contentType },
          body,
        })
      );

    expect((await put(Uint8Array.of(1, 2, 3))).status).toBe(400);
    expect((await put(Uint8Array.of(1, 2, 3, 4, 5))).status).toBe(400);
    expect((await put(Uint8Array.of(1, 2, 3, 4), 'image/jpeg')).status).toBe(
      400
    );
    expect(
      okValue(await storage.getObjectMetadata('uploads/base.png')).type
    ).toBe('object_not_found');

    expect((await put(Uint8Array.of(1, 2, 3, 4))).status).toBe(200);
    expect(
      okValue(await storage.getObjectMetadata('uploads/base.png'))
    ).toEqual({
      type: 'object_found',
      contentType: 'image/png',
      byteLength: 4,
    });
    const read = await storage.handleRequest(
      new Request(await signedReadUrl(storage, 'uploads/base.png'))
    );
    expect(read.headers.get('cache-control')).toBe('private, max-age=60');
  });

  it('refuses an upload grant after two minutes', async () => {
    const storage = createStorage();
    const payload = await (await negotiate(storage, uploadRequest())).json();
    nowMs += 120_000;
    const response = await storage.handleRequest(
      new Request(new URL(payload.files[0].signedUrl, ORIGIN), {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: Uint8Array.of(1, 2, 3, 4),
      })
    );
    expect(response.status).toBe(403);
  });

  it('does not let an upload grant read', async () => {
    const storage = createStorage();
    await storage.putObject({
      objectKey: 'uploads/base.png',
      body: Uint8Array.of(1),
      contentType: 'image/png',
    });
    const payload = await (await negotiate(storage, uploadRequest())).json();
    const response = await storage.handleRequest(
      new Request(new URL(payload.files[0].signedUrl, ORIGIN))
    );
    expect(response.status).toBe(403);
  });

  it.each([
    ['an oversized file', uploadRequest({ size: 17 }), 400, 'file_too_large'],
    [
      'a type the route does not accept',
      uploadRequest({ type: 'image/gif' }),
      400,
      'invalid_file_type',
    ],
    [
      'an unknown route',
      { ...uploadRequest(), route: 'constructor' },
      404,
      'invalid_request',
    ],
    [
      'two files',
      {
        route: 'baseImage',
        files: [
          { name: 'a.png', size: 1, type: 'image/png' },
          { name: 'b.png', size: 1, type: 'image/png' },
        ],
      },
      400,
      'too_many_files',
    ],
    ['a malformed body', { route: 'baseImage' }, 400, 'invalid_request'],
  ])('rejects %s', async (_label, body, status, type) => {
    const response = await negotiate(createStorage(), body);
    expect(response.status).toBe(status);
    expect((await response.json()).error.type).toBe(type);
  });

  it('passes a route rejection to the client as its message key', async () => {
    const response = await negotiate(
      createStorage(),
      uploadRequest(),
      routes({
        prepare: async () =>
          Result.Error(new UploadRejectedError('design:errors.notAllowed')),
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { type: 'rejected', message: 'design:errors.notAllowed' },
    });
  });

  it('only negotiates over POST', async () => {
    const response = await createStorage().createUploadRequestHandler(routes())(
      new Request(`${ORIGIN}/api/upload`)
    );
    expect(response.status).toBe(405);
  });
});

describe('copying from a provider URL', () => {
  const copyInput = {
    sourceUrl: 'https://provider.test/result.png',
    objectKey: 'results/copied.png',
    acceptedContentTypes: ['image/png'],
    maxBytes: 1024,
  };

  it('creates the object once when two copies race', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(Uint8Array.of(1, 2), {
            headers: { 'content-type': 'image/png' },
          })
      )
    );
    const storage = createStorage();
    const outcomes = await Promise.all([
      storage.copyNewObjectFromUrl(copyInput),
      storage.copyNewObjectFromUrl(copyInput),
    ]);
    expect(outcomes.map((outcome) => okValue(outcome).type).sort()).toEqual([
      'object_already_exists',
      'object_created',
    ]);
    expect(okValue(await storage.copyFromUrl(copyInput))).toEqual({
      type: 'object_copied',
      objectKey: copyInput.objectKey,
      contentType: 'image/png',
      byteLength: 2,
    });
  });

  it('rejects a source of the wrong type without writing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html>', { headers: { 'content-type': 'text/html' } })
      )
    );
    const storage = createStorage();
    expect(okValue(await storage.copyNewObjectFromUrl(copyInput))).toEqual({
      type: 'copy_source_rejected',
      reason: 'content_type',
    });
    expect(
      okValue(await storage.getObjectMetadata(copyInput.objectKey)).type
    ).toBe('object_not_found');
  });
});
