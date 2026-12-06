import { Result } from '@bloodyowl/boxed';
import { okValue } from '@tests/support/result';
import { afterEach, expect, it, vi } from 'vitest';

import { ATTACHMENT_FILE_NAME_MAX_LENGTH } from '@/modules/kernel';
import { ObjectCopySourceError } from '@/modules/kernel/application/ports/object-storage';
import { BetterUploadObjectStorage } from '@/modules/kernel/backend';
import { getS3BucketOrigin } from '@/modules/kernel/infrastructure/storage/better-upload';
import { buildContentSecurityPolicy } from '@/platform/http/security-headers';

const config = vi.hoisted(() => vi.fn());
vi.mock(
  import('@/modules/kernel/infrastructure/config/storage'),
  async (original) => ({
    ...(await original()),
    getS3StorageConfig: config,
  })
);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  config.mockReset();
});

it('returns a storage error when deletion cannot initialize the client', async () => {
  config.mockImplementation(() => {
    throw new Error('Storage configuration is unavailable.');
  });
  const result = await new BetterUploadObjectStorage().deleteObject(
    'region-masks/unpublished.png'
  );
  expect(result.isError() && result.getError().code).toBe(
    'OBJECT_STORAGE_DELETE_FAILED'
  );
});

it.each([
  { status: 404, deleted: true },
  { status: 403, deleted: false },
])(
  'discards a $status S3 response body without changing the outcome',
  async ({ status, deleted }) => {
    config.mockReturnValue({
      host: 'storage.example.test',
      accessKeyId: 'test',
      secretAccessKey: 'test', // pragma: allowlist secret
      region: 'us-east-1',
      forcePathStyle: true,
      secure: true,
      bucketName: 'test-bucket',
    });
    const cancel = vi.fn().mockRejectedValue(new Error('already closed'));
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(new ReadableStream({ cancel }), { status })
        )
    );
    const outcome = await new BetterUploadObjectStorage().deleteObject(
      'region-masks/new.png'
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(outcome.isOk()).toBe(deleted);
    expect(outcome.isError() && outcome.getError().message).toBe(
      deleted ? false : 'Object storage delete failed with status 403'
    );
  }
);

const storageConfig = ({ host = 'storage.example.test', secure = true } = {}) =>
  config.mockReturnValue({
    host,
    accessKeyId: 'test',
    secretAccessKey: 'test', // pragma: allowlist secret
    region: 'us-east-1',
    forcePathStyle: true,
    secure,
    bucketName: 'test-bucket',
  });

it.each([
  {
    host: 'storage.example.test:9443/prefix',
    forcePathStyle: true,
    origin: 'https://storage.example.test:9443',
  },
  {
    host: 'storage.example.test:9443/prefix',
    forcePathStyle: false,
    origin: 'https://test-bucket.storage.example.test:9443',
  },
  {
    host: '[::1]:9443/prefix',
    forcePathStyle: true,
    origin: 'https://[::1]:9443',
  },
])(
  'allows the origins used by signed reads and browser uploads ($origin)',
  async ({ host, forcePathStyle, origin }) => {
    storageConfig({ host });
    config.mockReturnValue({ ...config(), forcePathStyle });
    const storage = new BetterUploadObjectStorage();
    const objectKey = 'region-masks/mask.png';
    const read = okValue(
      await storage.createSignedReadUrl({ objectKey, expiresInSeconds: 60 })
    );
    const response = await storage.createUploadRequestHandler({
      mask: {
        maxFileSize: 1024,
        fileTypes: ['image/png'],
        prepare: async () => Result.Ok({ objectKey }),
      },
    })(
      new Request('https://app.example/api/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: 'mask',
          files: [{ name: 'mask.png', size: 4, type: 'image/png' }],
        }),
      })
    );
    expect(response.status).toBe(200);
    const uploaded = (await response.json()) as {
      files: { signedUrl: string }[];
    };
    expect(new URL(read.url).origin).toBe(origin);
    expect(new URL(uploaded.files[0]!.signedUrl).origin).toBe(origin);
    const policy = buildContentSecurityPolicy({
      s3BucketUrl: getS3BucketOrigin(),
    });
    expect(
      policy.split('; ').find((directive) => directive.startsWith('img-src'))
    ).toContain(origin);
    expect(
      policy
        .split('; ')
        .find((directive) => directive.startsWith('connect-src'))
    ).toContain(origin);
  }
);

it.each([
  { host: '[::1]:9000', origin: 'http://[::1]:9000', prefix: '' },
  {
    host: '[fd00::5]:9000/storage',
    origin: 'http://[fd00::5]:9000',
    prefix: '/storage',
  },
])(
  'uploads to the configured IPv6 endpoint $host',
  async ({ host, origin, prefix }) => {
    storageConfig({ host, secure: false });
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const result = await new BetterUploadObjectStorage().putObject({
      objectKey: 'e2e-fixtures/draft-navigation.png',
      body: Uint8Array.of(1, 2),
      contentType: 'image/png',
    });

    expect(result.isOk()).toBe(true);
    const request = fetch.mock.calls[0]![0] as Request;
    const url = new URL(request.url);
    expect(request.method).toBe('PUT');
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe(
      `${prefix}/test-bucket/e2e-fixtures/draft-navigation.png`
    );
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
  }
);

it.each([
  { status: 201, type: 'object_created' },
  { status: 412, type: 'object_already_exists' },
  { status: 403, type: 'error' },
])(
  'uses create-only PUT and releases a $status response',
  async ({ status, type }) => {
    storageConfig();
    const cancel = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(new ReadableStream({ cancel }), { status })
      );
    vi.stubGlobal('fetch', fetch);
    const result = await new BetterUploadObjectStorage().createObject({
      objectKey: 'region-masks/collision.png',
      body: Uint8Array.of(1, 2),
      contentType: 'image/png',
      cacheControl: 'private, immutable',
    });
    const request = fetch.mock.calls[0]![0] as Request;
    expect(request.method).toBe('PUT');
    expect(request.headers.get('if-none-match')).toBe('*');
    expect(request.headers.get('cache-control')).toBe('private, immutable');
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(
      Uint8Array.of(1, 2)
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(result.isOk() ? result.get().type : 'error').toBe(type);
  }
);

it('preserves bytes when two creates compete for a key', async () => {
  storageConfig();
  let bytes: Uint8Array | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: Request) => {
      const incoming = new Uint8Array(await request.arrayBuffer());
      if (bytes) return new Response(null, { status: 412 });
      bytes = incoming;
      return new Response(null, { status: 201 });
    })
  );
  const storage = new BetterUploadObjectStorage();
  const results = await Promise.all(
    [1, 2].map((byte) =>
      storage.createObject({
        objectKey: 'region-masks/shared.png',
        body: Uint8Array.of(byte),
        contentType: 'image/png',
      })
    )
  );
  expect(
    results.map((result) => result.isOk() && result.get().type).sort()
  ).toEqual(['object_already_exists', 'object_created']);
  const winner = results.findIndex(
    (result) => result.isOk() && result.get().type === 'object_created'
  );
  expect(bytes).toEqual(Uint8Array.of(winner + 1));
});

it.each(['network', 'timeout'] as const)(
  'reports a %s source failure without attempting PUT',
  async (reason) => {
    storageConfig();
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockRejectedValue(
        reason === 'timeout'
          ? new DOMException('timed out', 'AbortError')
          : new Error('connection reset')
      );
    vi.stubGlobal('fetch', fetch);
    const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl({
      sourceUrl: 'https://provider.test/mask.png',
      objectKey: 'region-masks/fresh.png',
      acceptedContentTypes: ['image/png'],
      maxBytes: 100,
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError() && result.getError()).toBeInstanceOf(
      ObjectCopySourceError
    );
    expect(result.isError() && result.getError()).toMatchObject({
      reason,
      attempts: 3,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  }
);

const copyInput = {
  sourceUrl: 'https://provider.test/mask.png?token=private',
  objectKey: 'region-masks/fresh.png',
  acceptedContentTypes: ['image/png'],
  maxBytes: 100,
};

it.each([408, 429, 500, 503])(
  'retries source HTTP %s on the same URL and disposes its body',
  async (status) => {
    storageConfig();
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), { status })
      )
      .mockResolvedValueOnce(
        new Response(Uint8Array.of(1, 2), {
          headers: { 'content-type': 'image/png' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl(
      copyInput
    );
    await vi.runAllTimersAsync();
    expect((await pending).isOk()).toBe(true);
    expect(fetch.mock.calls.slice(0, 2).map(([url]) => String(url))).toEqual([
      copyInput.sourceUrl,
      copyInput.sourceUrl,
    ]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }
);

it('bounds repeated timeouts to the total source budget without attempting a PUT', async () => {
  storageConfig();
  vi.useFakeTimers();
  const fetch = vi.fn(
    (_url: unknown, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener(
          'abort',
          () => reject(new DOMException('timeout', 'AbortError')),
          { once: true }
        );
      })
  );
  vi.stubGlobal('fetch', fetch);
  const started = performance.now();
  const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl(
    copyInput
  );
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError() && result.getError()).toMatchObject({
    reason: 'timeout',
    attempts: 3,
  });
  expect(performance.now() - started).toBe(60_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the original nested network diagnostic after exhaustion', async () => {
  storageConfig();
  vi.useFakeTimers();
  const cause = new TypeError('fetch failed', {
    cause: Object.assign(new Error('TLS handshake failed'), {
      code: 'CERT_HAS_EXPIRED',
    }),
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(cause));
  const pending = new BetterUploadObjectStorage().copyFromUrl(copyInput);
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError() && result.getError().cause).toBe(cause);
});

it.each(['fake', 'adapter'] as const)(
  'honors the create-only copy contract in the %s',
  async (kind) => {
    const { createFakeObjectStorage } =
      await import('@tests/support/fake-kernel-ports');
    const memory = createFakeObjectStorage();
    storageConfig();
    const objects = memory.objects;
    const sources = new Map([
      [
        copyInput.sourceUrl,
        { bytes: Uint8Array.of(1, 2), contentType: 'image/png' },
      ],
    ]);
    memory.addRemoteSource(
      copyInput.sourceUrl,
      sources.get(copyInput.sourceUrl)!
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: URL | Request) => {
        if (request instanceof Request) {
          expect(request.headers.get('if-none-match')).toBe('*');
          const bytes = new Uint8Array(await request.arrayBuffer());
          const key = new URL(request.url).pathname
            .split('/')
            .slice(2)
            .join('/');
          if (objects.has(key)) return new Response(null, { status: 412 });
          objects.set(key, { bytes, contentType: 'image/png' });
          return new Response(null, { status: 201 });
        }
        const source = sources.get(String(request));
        return source
          ? new Response(new Uint8Array(source.bytes), {
              headers: { 'content-type': source.contentType },
            })
          : new Response(null, { status: 404 });
      })
    );
    const storage =
      kind === 'fake' ? memory.storage : new BetterUploadObjectStorage();
    const results = await Promise.all([
      storage.copyNewObjectFromUrl(copyInput),
      storage.copyNewObjectFromUrl(copyInput),
    ]);
    expect(
      results.map((result) => result.isOk() && result.get().type).sort()
    ).toEqual(['object_already_exists', 'object_created']);
    expect(objects.get(copyInput.objectKey)?.bytes).toEqual(
      Uint8Array.of(1, 2)
    );
    const unavailable = await storage.copyNewObjectFromUrl({
      ...copyInput,
      sourceUrl: 'https://provider.test/missing',
    });
    expect(unavailable.isOk() && unavailable.get()).toEqual({
      type: 'copy_source_unavailable',
      status: 404,
    });
    const invalid = await storage.copyNewObjectFromUrl({
      ...copyInput,
      sourceUrl: 'http://provider.test/mask',
    });
    expect(invalid.isOk() && invalid.get()).toEqual({
      type: 'copy_source_rejected',
      reason: 'insecure_url',
    });
  }
);

it.each(['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])(
  'fails fast without a destination write for permanent source code %s',
  async (code) => {
    storageConfig();
    vi.useFakeTimers();
    const cause = new TypeError('fetch failed', {
      cause: Object.assign(new Error('private URL omitted'), { code }),
    });
    const fetch = vi.fn().mockRejectedValue(cause);
    vi.stubGlobal('fetch', fetch);
    const result = await new BetterUploadObjectStorage().copyNewObjectFromUrl(
      copyInput
    );
    expect(result.isError() && result.getError()).toMatchObject({
      retryable: false,
      attempts: 1,
      cause,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }
);

it.each(['EAI_AGAIN', 'ENOTFOUND'])(
  'retries DNS code %s on the same source',
  async (code) => {
    storageConfig();
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code } }))
      .mockResolvedValueOnce(
        new Response(Uint8Array.of(1), {
          headers: { 'content-type': 'image/png' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl(
      copyInput
    );
    await vi.runAllTimersAsync();
    expect((await pending).isOk()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  }
);

it.each(['seconds', 'date'])(
  'honors Retry-After %s before reading the source again',
  async (format) => {
    storageConfig();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T00:00:00Z'));
    const retryAfter =
      format === 'seconds' ? '7' : new Date(Date.now() + 7_000).toUTCString();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { 'retry-after': retryAfter },
        })
      )
      .mockResolvedValueOnce(
        new Response(Uint8Array.of(1), {
          headers: { 'content-type': 'image/png' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl(
      copyInput
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect((await pending).isOk()).toBe(true);
  }
);

it('defers Retry-After beyond the total budget without another source read', async () => {
  storageConfig();
  vi.useFakeTimers();
  const cancel = vi.fn();
  const fetch = vi.fn().mockResolvedValue(
    new Response(new ReadableStream({ cancel }), {
      status: 503,
      headers: { 'retry-after': '120' },
    })
  );
  vi.stubGlobal('fetch', fetch);
  const pending = new BetterUploadObjectStorage().copyNewObjectFromUrl(
    copyInput
  );
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError() && result.getError()).toMatchObject({
    retryAfterMs: 120_000,
    retryable: true,
    sourceStatus: 503,
    attempts: 1,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  '301',
  '2592000',
  '99999999999999999999999999999999999999999999999999999999999999',
  'Wed, 01 Jan 2099 00:00:00 GMT',
])(
  'ends excessive Retry-After %s without retrying early',
  async (retryAfter) => {
    storageConfig();
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue(
      new Response(new ReadableStream({ cancel }), {
        status: 503,
        headers: { 'retry-after': retryAfter },
      })
    );
    vi.stubGlobal('fetch', fetch);
    const result = await new BetterUploadObjectStorage().copyNewObjectFromUrl(
      copyInput
    );
    expect(result.isError() && result.getError()).toMatchObject({
      retryable: false,
      attempts: 1,
      sourceStatus: 503,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }
);

it('defers exactly five minutes through workflow recovery', async () => {
  storageConfig();
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(null, { status: 429, headers: { 'retry-after': '300' } })
    );
  vi.stubGlobal('fetch', fetch);
  const result = await new BetterUploadObjectStorage().copyNewObjectFromUrl(
    copyInput
  );
  expect(result.isError() && result.getError()).toMatchObject({
    retryable: true,
    retryAfterMs: 300_000,
    attempts: 1,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([200, 404, 403])(
  'reads metadata with HEAD and distinguishes status %i',
  async (status) => {
    storageConfig();
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue(
      new Response(new ReadableStream({ cancel }), {
        status,
        headers: { 'content-type': 'image/webp', 'content-length': '27' },
      })
    );
    vi.stubGlobal('fetch', fetch);
    const result = await new BetterUploadObjectStorage().getObjectMetadata(
      'results/attempt.png'
    );
    expect(fetch.mock.calls[0]?.[0].method).toBe('HEAD');
    expect(cancel).toHaveBeenCalledOnce();
    if (status === 200)
      expect(result.isOk() && result.get()).toEqual({
        type: 'object_found',
        contentType: 'image/webp',
        byteLength: 27,
      });
    else if (status === 404)
      expect(result.isOk() && result.get()).toEqual({
        type: 'object_not_found',
      });
    else
      expect(result.isError() && result.getError().code).toBe(
        'OBJECT_STORAGE_HEAD_FAILED'
      );
  }
);

it.each([
  {
    name: 'a short name',
    fileName: 'Villa-base-id1.png',
    expected: 'Villa-base-id1.png',
  },
  {
    name: 'a long JPEG name',
    fileName: `${'b'.repeat(150)}.jpg`,
    expected: `${'b'.repeat(ATTACHMENT_FILE_NAME_MAX_LENGTH - 4)}.jpg`,
  },
  {
    name: 'an over-long name, keeping its extension',
    fileName: `${'é'.repeat(30)}${'a'.repeat(200)}.webp`,
    expected: `-${'a'.repeat(ATTACHMENT_FILE_NAME_MAX_LENGTH - 6)}.webp`,
  },
])('signs a download filename for $name', async ({ fileName, expected }) => {
  config.mockReturnValue({
    host: 'storage.example.test',
    accessKeyId: 'test',
    secretAccessKey: 'test', // pragma: allowlist secret
    region: 'us-east-1',
    forcePathStyle: true,
    secure: true,
    bucketName: 'test-bucket',
  });
  const outcome = await new BetterUploadObjectStorage().createSignedReadUrl({
    objectKey: 'working-images/base.png',
    expiresInSeconds: 60,
    attachmentFileName: fileName,
  });
  const url = new URL(okValue(outcome).url);
  expect(url.searchParams.get('response-content-disposition')).toBe(
    `attachment; filename="${expected}"`
  );
});
