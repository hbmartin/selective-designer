import { Result } from '@bloodyowl/boxed';
import { makeUserRow } from '@tests/server/db-fixtures';
import { createPgliteTestDatabase } from '@tests/server/pglite';
import { runBlockedSubmissions } from '@tests/support/blocked-submissions';
import {
  createFakeObjectStorage,
  createFakeProviderCallLog,
} from '@tests/support/fake-kernel-ports';
import { makeProviderReceipt } from '@tests/support/provider-receipt';
import { updateRenderResultFixture } from '@tests/support/render-result-fixture';
import { okValue } from '@tests/support/result';
import { getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { encode } from 'fast-png';
import { Client } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  deferTerminalDiagnostic,
  reportTerminalDiagnostic,
} from '@/composition/telemetry/terminal-diagnostic';

vi.mock('@/composition/telemetry/terminal-diagnostic', () => ({
  deferTerminalDiagnostic: vi.fn(),
  reportTerminalDiagnostic: vi.fn(),
}));

import {
  renderImageIdentity,
  writeImageWithDetection,
  writeRenderImageWithDetection,
} from '@/composition/image-detection-intent';
import {
  createResultImages,
  createResultOutputReferences,
} from '@/composition/rendering-pipeline';
import { toDesignName } from '@/modules/design';
import * as designBackend from '@/modules/design/backend';
import { createDesignRepository } from '@/modules/design/testing';
import {
  AppError,
  toDesignId,
  toGeneratedId,
  toImageId,
  toItemId,
  toItemVersionId,
  toObjectKey,
  toProviderCallId,
  toRegionId,
  toRenderId,
  toRenderResultId,
  toUserId,
} from '@/modules/kernel';
import {
  createProviderAccounting,
  createTransactionRunner,
  createUploadIntentStore,
} from '@/modules/kernel/backend';
import { createDbClient } from '@/modules/kernel/infrastructure/db/client';
import {
  manualMaskCleanupRecord,
  manualMaskReservation,
  uploadIntent,
  user as userTable,
} from '@/modules/kernel/infrastructure/db/schema';
import * as schema from '@/modules/kernel/infrastructure/db/schema';
import {
  type BackgroundRemover,
  createMoodboardPipelineUseCases,
  toItemCategory,
  toItemName,
} from '@/modules/moodboard';
import { createItemRepository } from '@/modules/moodboard/testing';
import {
  createRenderingPipelineUseCases,
  type ImageModelAdapter,
  type MaskCompositor,
} from '@/modules/rendering';
import { createRenderRepository } from '@/modules/rendering/testing';
import {
  createSegmentationUseCases,
  RegionWriteError,
} from '@/modules/segmentation';
import {
  createManualMaskCleanup,
  createManualMaskReservations,
  createManualRegionWriter,
  runManualMaskSweep,
} from '@/modules/segmentation/backend';
import { createRegionRepository } from '@/modules/segmentation/testing';

import { createRecoveryTestDatabase } from '../../server/recovery-database';
import { resolveNativeTestDatabaseUrl } from '../../server/native-test-database';

const ownerId = okValue(toUserId('owner'));
const designId = okValue(toDesignId('design'));
const image = (id = 'result') => ({
  id: okValue(toImageId(id)),
  designId,
  kind: 'base' as const,
  originalKey: okValue(toObjectKey('renders/result.png')),
  originalContentType: 'image/png',
  original: { width: 100, height: 100 },
  workingKey: okValue(toObjectKey('renders/result.png')),
  working: { width: 100, height: 100 },
});

const nativeUrl = process.env.RECOVERY_TEST_DATABASE_URL;
// The socket emulator cannot safely replay SQL error responses. Its path
// rolls back real transactions with driver-shaped failures; native PostgreSQL
// uses a trigger to raise the same errors inside the server.
async function installIntentFault(
  db: Awaited<ReturnType<typeof createPgliteTestDatabase>>['db'],
  code: string,
  failures: number,
  table: 'active_detection' | 'region' = 'active_detection'
) {
  if (!nativeUrl) {
    const transact = db.$runInTransaction!;
    let remaining = failures;
    const spy = vi
      .spyOn(db, '$runInTransaction')
      .mockImplementation((work, options) =>
        transact(async (tx) => {
          let targeted = false;
          const insert = tx.insert;
          tx.insert = ((...args: Parameters<typeof tx.insert>) => {
            if (getTableName(args[0]) === table) targeted = true;
            return insert.apply(tx, args);
          }) as typeof tx.insert;
          const result = await work(tx);
          if (targeted && remaining-- > 0)
            throw new AppError({
              code: 'WRAPPED_DRIVER_ERROR',
              category: 'system',
              status: 500,
              cause: new Error('query failed', {
                cause: Object.assign(new Error('injected rollback'), { code }),
              }),
            });
          return result;
        }, options)
      );
    return async () => {
      spy.mockRestore();
    };
  }
  await db.$client.query('CREATE SEQUENCE image_write_fault_sequence');
  await db.$client
    .query(`CREATE FUNCTION fail_image_intent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('image_write_fault_sequence') <= ${failures} THEN RAISE EXCEPTION 'injected rollback' USING ERRCODE = '${code}'; END IF;
    RETURN NEW; END $$`);
  await db.$client.query(
    `CREATE TRIGGER image_write_fault BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_image_intent()`
  );
  return async () => {
    await db.$client.query(
      `DROP TRIGGER IF EXISTS image_write_fault ON ${table}`
    );
    await db.$client.query('DROP FUNCTION IF EXISTS fail_image_intent()');
    await db.$client.query(
      'DROP SEQUENCE IF EXISTS image_write_fault_sequence'
    );
  };
}

describe('atomic image and detection writes', () => {
  let database: Awaited<ReturnType<typeof createPgliteTestDatabase>>;
  beforeAll(async () => {
    database = await createRecoveryTestDatabase();
  });
  beforeEach(async () => {
    await database.truncate();
    await database.db.insert(userTable).values(makeUserRow({ id: ownerId }));
  });
  afterAll(async () => {
    await database?.close();
  });

  const setup = () => {
    const createId = vi.fn(() => toGeneratedId('stable-write'));
    const kernel = {
      db: database.db,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      clock: { now: () => new Date('2026-11-05T00:00:00Z') },
      idGenerator: { createId },
    };
    const wait = vi.fn(async () => {});
    return {
      kernel,
      createId,
      wait,
      input: {
        id: designId,
        ownerId,
        name: okValue(toDesignName('Villa')),
        copiedFromDesignId: null,
        baseImage: image(),
      },
    };
  };

  it.each(['40001', '40P01', '55P03'])(
    'retries complete transactions after PostgreSQL %s rollbacks',
    async (code) => {
      const cleanup = await installIntentFault(database.db, code, 2);
      const ctx = setup();
      try {
        const result = await writeImageWithDetection(ctx.kernel, ctx.input, {
          delay: ctx.wait,
        });
        expect(okValue(result).design.baseImage.id).toBe(image().id);
        expect(ctx.createId).toHaveBeenCalledOnce();
        expect(ctx.wait.mock.calls).toEqual([[100], [300]]);
        expect(
          okValue(
            await createRegionRepository({ db: database.db }).matchImageWrite(
              image().id,
              'stable-write'
            )
          )
        ).toEqual({ type: 'image_write_matched' });
        const rows = okValue(
          await createDesignRepository({ db: database.db }).listImages({
            designId,
            kind: 'base',
          })
        );
        expect(rows.images).toHaveLength(1);
      } finally {
        await cleanup();
      }
    }
  );

  it('rolls back the image and intent after retry exhaustion', async () => {
    const cleanup = await installIntentFault(database.db, '40001', 3);
    const ctx = setup();
    try {
      expect(
        (
          await writeImageWithDetection(ctx.kernel, ctx.input, {
            delay: ctx.wait,
          })
        ).isError()
      ).toBe(true);
      expect(ctx.wait.mock.calls).toEqual([[100], [300]]);
      expect(
        okValue(
          await createDesignRepository({ db: database.db }).findImage(
            image().id
          )
        ).type
      ).toBe('image_not_found');
      expect(
        okValue(
          await createRegionRepository({ db: database.db }).findDetection(
            image().id
          )
        ).type
      ).toBe('no_detection');
    } finally {
      await cleanup();
    }
  });

  it('does not retry a constraint rejection or a configuration failure', async () => {
    const cleanup = await installIntentFault(database.db, '23514', 1);
    const ctx = setup();
    try {
      expect(
        (
          await writeImageWithDetection(ctx.kernel, ctx.input, {
            delay: ctx.wait,
          })
        ).isError()
      ).toBe(true);
      expect(ctx.wait).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
    const error = new AppError({
      code: 'CONFIGURATION_ERROR',
      category: 'system',
      status: 500,
    });
    const reject = vi
      .spyOn(database.db, '$runInTransaction')
      .mockRejectedValueOnce(error);
    const result = await writeImageWithDetection(ctx.kernel, ctx.input, {
      delay: ctx.wait,
    });
    expect(result.isError() && result.getError()).toBe(error);
    expect(ctx.wait).not.toHaveBeenCalled();
    reject.mockRestore();
  });

  it.each([undefined, 'EPIPE', '08006'])(
    'reconciles a committed image after a lost commit response with code %s',
    async (code) => {
      const ctx = setup();
      const transact = database.db.$runInTransaction!;
      const lost = Object.assign(new Error('commit response lost'), { code });
      let first = true;
      const spy = vi
        .spyOn(database.db, '$runInTransaction')
        .mockImplementation(async (work, options) => {
          const result = await transact(work, options);
          if (first) {
            first = false;
            throw lost;
          }
          return result;
        });
      try {
        expect(
          okValue(
            await writeImageWithDetection(ctx.kernel, ctx.input, {
              delay: ctx.wait,
            })
          ).design.baseImage.id
        ).toBe(image().id);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(ctx.wait).not.toHaveBeenCalled();
        expect(spy.mock.calls[1]?.[1]).toEqual({
          isolationLevel: 'repeatable read',
          accessMode: 'read only',
        });
      } finally {
        spy.mockRestore();
      }
    }
  );

  it.each([
    'rollback',
    'unavailable',
    'wrong identity',
    'wrong image',
  ] as const)(
    'preserves the original failure when reconciliation finds %s',
    async (scenario) => {
      const ctx = setup();

      const transact = database.db.$runInTransaction!;
      const lost = new Error('original commit diagnostic');
      let first = true;
      const spy = vi
        .spyOn(database.db, '$runInTransaction')
        .mockImplementation(async (work, options) => {
          if (first) {
            first = false;
            if (scenario === 'rollback')
              return transact(async (tx) => {
                await work(tx);
                throw lost;
              }, options);
            await transact(work, options);
            if (scenario === 'wrong image')
              await database.db.$client.query(
                "UPDATE image SET \"workingKey\" = 'another-key' WHERE id = 'result'"
              );
            if (scenario === 'wrong identity')
              await database.db.$client.query(
                'UPDATE active_detection SET "imageWriteId" = \'another-write\' WHERE "imageId" = \'result\''
              );
            throw lost;
          }
          if (scenario === 'unavailable')
            throw new Error('reconciliation unavailable');
          return transact(work, options);
        });
      try {
        const result = await writeImageWithDetection(ctx.kernel, ctx.input, {
          delay: ctx.wait,
        });
        expect(result.isError() && result.getError().cause).toBe(lost);
        expect(spy).toHaveBeenCalledTimes(4);
        expect(ctx.wait.mock.calls).toEqual([[100], [300]]);
        expect(deferTerminalDiagnostic).toHaveBeenCalledWith({
          event: 'image.write.unresolved',
          details: {
            imageId: image().id,
            errorNames: ['Error'],
            errorCodes: [],
          },
        });
      } finally {
        spy.mockRestore();
      }
    }
  );
  const renderSetup = async () => {
    const ctx = setup();
    okValue(await writeImageWithDetection(ctx.kernel, ctx.input));
    const renders = {
      ...createRenderRepository({ db: database.db, clock: ctx.kernel.clock }),
    };
    const resultId = okValue(toRenderResultId('render-result'));
    const sourceId = image().id;
    okValue(
      await renders.createRender({
        attemptStartedAt: new Date('2026-11-02T12:00:00Z'),
        id: okValue(toRenderId('render')),
        designId,
        renderSourceImageId: sourceId,
        batchId: null,
        batchOptionItemId: null,
        recipe: {
          renderSourceImageId: sourceId,
          source: { workingKey: 'source.png', width: 1, height: 1 },
          edits: [],
          prompt: '',
          editMaskKey: 'mask.png',
        },
        results: [
          {
            id: resultId,
            modelId: 'krea-3',
            status: 'pending',
            skipReason: null,
          },
        ],
      })
    );
    okValue(
      await updateRenderResultFixture(ctx.kernel.db, {
        resultId,
        changes: {
          status: 'submitted',
          providerRequestId: 'paid-request',
          accountingIdentity: {
            invocationId: 'invocation-one',
            providerRequestId: 'paid-request',
            receipt: makeProviderReceipt({
              designId,
              subjectId: resultId,
              providerRequestId: 'paid-request',
              startedAt: ctx.kernel.clock.now().toISOString(),
            }),
          },
        },
      })
    );
    const storage = createFakeObjectStorage();
    const bytes = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
        'base64'
      )
    );
    const kernel = {
      ...ctx.kernel,
      objectStorage: storage.storage,
      providerAccounting: createProviderAccounting({
        db: database.db,
        clock: ctx.kernel.clock,
        logger: ctx.kernel.logger,
      }),
    };
    const scheduler = {
      schedule: vi.fn(async () =>
        Result.Ok({ type: 'auto_detection_scheduled' as const })
      ),
    };
    const resultImages = createResultImages(kernel, scheduler);
    const poll = vi.fn<ImageModelAdapter['poll']>().mockResolvedValue(
      Result.Ok({
        type: 'model_completed',
        outputUrl: null,
        outputBytes: { bytes, contentType: 'image/png' },
        modelVersion: 'v1',
        costUsdMicros: 123,
        costSource: 'reported',
      })
    );
    const pipeline = createRenderingPipelineUseCases({
      ...kernel,
      renderRepository: renders,
      resultImages,
      resultOutputReferences: createResultOutputReferences(
        createDesignRepository({ db: ctx.kernel.db }),
        renders
      ),
      renderInputs: {
        sourceImage: vi.fn(),
        sourceImages: vi.fn(),
        item: vi.fn(),
        region: vi.fn(),
      },
      maskCompositor: {
        composeEditMask: vi.fn<MaskCompositor['composeEditMask']>(),
        maskForModel: vi.fn<MaskCompositor['maskForModel']>(),
      },
      imageModels: {
        adapterFor: () => ({
          submit: vi.fn<ImageModelAdapter['submit']>(),
          poll,
        }),
      },
    });
    const identity = {
      resultId,
      attempt: 1,
      providerRequestId: 'paid-request',
      workflowRunId: 'workflow-1',
    };
    okValue(await renders.claimExecution(identity));
    return {
      ...ctx,
      kernel,
      renders,
      resultImages,
      storage,
      scheduler,
      pipeline,
      poll,
      bytes,
      identity,
    };
  };

  it.skipIf(!nativeUrl)(
    'publishes paid output while cost-log delivery remains unavailable',
    async () => {
      const ctx = await renderSetup();
      await database.db.$client.query(
        `ALTER TABLE provider_call ADD CONSTRAINT accounting_publication_test_down CHECK (status <> 'succeeded')`
      );
      try {
        expect(okValue(await ctx.pipeline.poll(ctx.identity)).type).toBe(
          'result_succeeded'
        );
        expect(ctx.poll).toHaveBeenCalledOnce();
        const { rows } = await database.db.$client.query(
          'SELECT id, "deliveredAt" FROM provider_call_receipt'
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.deliveredAt).toBeNull();
        expect(
          (await database.db.$client.query('SELECT id FROM provider_call')).rows
        ).toHaveLength(0);
      } finally {
        await database.db.$client.query(
          'ALTER TABLE provider_call DROP CONSTRAINT accounting_publication_test_down'
        );
      }
      const { rows } = await database.db.$client.query(
        'SELECT id FROM provider_call_receipt'
      );
      expect(
        okValue(
          await ctx.kernel.providerAccounting.deliver(
            okValue(toProviderCallId(String(rows[0]?.id)))
          )
        ).type
      ).toBe('receipt_delivered');
      expect(ctx.poll).toHaveBeenCalledOnce();
    }
  );

  it('captures journaled acceptance even when its render was deleted', async () => {
    const ctx = await renderSetup();
    const context = okValue(
      await ctx.renders.publicationContext(ctx.identity.resultId)
    );
    if (
      context.type !== 'publication_context' ||
      !context.context.accountingIdentity
    )
      throw new Error('Missing accounting identity');
    const accountingIdentity = {
      ...context.context.accountingIdentity,
      receipt: {
        ...context.context.accountingIdentity.receipt,
        status: 'submitted' as const,
        costUsdMicros: undefined,
        costSource: 'unavailable' as const,
        completedAt: undefined,
      },
    };
    await database.db.$client.query('DELETE FROM render');
    expect(
      okValue(
        await ctx.pipeline.persistSubmission({
          ...ctx.identity,
          settings: {},
          prompt: '',
          attemptDeadlineAt: '2026-11-06T19:30:00.000Z',
          submittedAt: ctx.kernel.clock.now().toISOString(),
          accountingIdentity,
        })
      ).type
    ).toBe('result_attempt_superseded');
    expect(
      (
        await database.db.$client.query(
          'SELECT status FROM provider_call_receipt'
        )
      ).rows
    ).toEqual([{ status: 'submitted' }]);
    expect(ctx.poll).not.toHaveBeenCalled();
  });

  it('recovers a stored URL render after publication failed and the provider URL expired', async () => {
    const ctx = await renderSetup();
    const url = 'https://provider.test/raw';
    ctx.storage.addRemoteSource(url, {
      bytes: ctx.bytes,
      contentType: 'image/png',
    });
    ctx.poll.mockResolvedValue(
      Result.Ok({
        type: 'model_completed',
        outputUrl: url,
        outputBytes: null,
        modelVersion: 'v1',
        costUsdMicros: 123,
        costSource: 'reported',
      })
    );
    const cleanup = await installIntentFault(database.db, '23514', 1);
    try {
      expect((await ctx.pipeline.poll(ctx.identity)).isError()).toBe(true);
    } finally {
      await cleanup();
    }
    const context = okValue(
      await ctx.renders.publicationContext(ctx.identity.resultId)
    );
    expect(context).toMatchObject({
      type: 'publication_context',
      context: {
        checkpoint: { source: { kind: 'url', url } },
        result: { status: 'submitted' },
      },
    });
    ctx.poll.mockRejectedValue(new Error('provider result expired'));
    const copy = vi
      .spyOn(ctx.storage.storage, 'copyNewObjectFromUrl')
      .mockRejectedValue(new Error('source URL expired'));
    expect(okValue(await ctx.pipeline.poll(ctx.identity))).toEqual({
      type: 'result_succeeded',
    });
    expect(copy).not.toHaveBeenCalled();
    expect(ctx.poll).toHaveBeenCalledOnce();
    expect(
      ctx.storage.objects.get(`results/${ctx.identity.resultId}/1/raw.img`)
        ?.bytes
    ).toEqual(ctx.bytes);
    expect(
      (await database.db.$client.query('SELECT id FROM provider_call_receipt'))
        .rows
    ).toHaveLength(1);
  });

  it('recovers a checkpoint whose successful database reply was lost', async () => {
    const ctx = await renderSetup();
    const save = ctx.renders.saveOutput;
    const lost = new AppError({
      code: 'REPLY_LOST',
      category: 'system',
      status: 502,
      cause: { code: 'EPIPE' },
    });
    const spy = vi
      .spyOn(ctx.renders, 'saveOutput')
      .mockImplementationOnce(async (input) => {
        okValue(await save(input));
        return Result.Error(lost);
      });
    try {
      expect((await ctx.pipeline.poll(ctx.identity)).isError()).toBe(true);
    } finally {
      spy.mockRestore();
    }
    ctx.poll.mockRejectedValue(new Error('must load the durable checkpoint'));
    expect(okValue(await ctx.pipeline.poll(ctx.identity))).toEqual({
      type: 'result_succeeded',
    });
    expect(ctx.poll).toHaveBeenCalledOnce();
  });

  it('atomically claims retries, clears recovery state, and fences stale execution failures', async () => {
    const ctx = await renderSetup();
    const duplicate = okValue(
      await ctx.renders.claimExecution({
        ...ctx.identity,
        workflowRunId: 'duplicate',
      })
    );
    expect(duplicate.type).toBe('result_attempt_superseded');
    okValue(
      await ctx.renders.saveOutput({
        ...ctx.identity,
        checkpoint: {
          receipt: makeProviderReceipt({
            designId,
            subjectId: ctx.identity.resultId,
            providerRequestId: ctx.identity.providerRequestId,
            startedAt: ctx.kernel.clock.now().toISOString(),
          }),
          source: { kind: 'url', url: 'https://provider.test/old' },
          objectKey: okValue(
            toObjectKey(
              `results/${ctx.identity.resultId}/${ctx.identity.attempt}/raw.img`
            )
          ),
          contentType: null,
          modelVersion: null,
          costUsdMicros: 1,
          costSource: 'reported',
          completedAt: new Date().toISOString(),
        },
      })
    );
    okValue(
      await ctx.renders.failResultAttempt({
        ...ctx.identity,
        reason: 'failed',
        now: new Date(),
      })
    );
    const retryAt = new Date();
    vi.spyOn(ctx.kernel.clock, 'now').mockReturnValue(retryAt);
    const claims = await Promise.all(
      [1, 2].map(() =>
        ctx.renders.retryAttempt({
          startedAt: retryAt,
          expiredBeforeMs: 0,
          resultId: ctx.identity.resultId,
          expectedAttempt: 1,
        })
      )
    );
    expect(claims.map((value) => okValue(value).type).sort()).toEqual([
      'result_attempt_superseded',
      'result_retry_claimed',
    ]);
    const current = okValue(
      await ctx.renders.publicationContext(ctx.identity.resultId)
    );
    expect(current).toMatchObject({
      type: 'publication_context',
      context: {
        checkpoint: null,
        workflowRunId: null,
        result: { attempt: 2, status: 'pending' },
      },
    });
    expect(
      okValue(
        await ctx.renders.failResultAttempt({
          ...ctx.identity,
          reason: 'old timeout',
          now: new Date(),
        })
      ).type
    ).toBe('result_attempt_superseded');
    expect(
      okValue(
        await ctx.renders.saveSubmission({
          ...ctx.identity,
          providerRequestId: 'stale',
          settings: {},
          prompt: '',
          attemptDeadlineAt: '2026-11-06T19:30:00.000Z',
          submittedAt: new Date().toISOString(),
          accountingIdentity: {
            invocationId: 'replacement',
            receipt: makeProviderReceipt(),
          },
        })
      ).type
    ).toBe('result_attempt_superseded');
  });

  it.each(['source read', 'publication', 'checkpoint reply'] as const)(
    'recovers cutout %s against persisted PostgreSQL checkpoints',
    async (phase) => {
      const ctx = await renderSetup();
      const items = { ...createItemRepository({ db: database.db }) };
      const versionId = okValue(toItemVersionId('cutout-version'));
      const attempt = { versionId, attemptId: 'cutout-attempt' };
      okValue(
        await items.create({
          id: okValue(toItemId('cutout-item')),
          designId,
          kind: 'product',
          name: okValue(toItemName('Chair')),
          category: okValue(toItemCategory('Furniture')),
          vendor: null,
          productUrl: null,
          version: {
            id: versionId,
            photo: {
              key: image().workingKey,
              contentType: 'image/png',
              width: 100,
              height: 100,
            },
            cutoutKey: null,
            maskKey: null,
            cutoutStatus: 'pending',
            cutoutAttempt: { id: attempt.attemptId, startedAt: new Date() },
          },
        })
      );
      const url = 'https://provider.test/cutout';
      ctx.storage.addRemoteSource(url, {
        bytes: ctx.bytes,
        contentType: 'image/png',
      });
      const remove = vi
        .fn<BackgroundRemover['removeBackground']>()
        .mockResolvedValue(
          Result.Ok({
            type: 'background_removed',
            result: { kind: 'url', url },
            provider: 'fal',
            endpoint: 'birefnet',
            providerRequestId: 'paid-cutout',
            costUsdMicros: 321,
            costSource: 'reported',
          })
        );
      const pipeline = createMoodboardPipelineUseCases({
        ...ctx.kernel,
        itemRepository: items,
        designAccess: {
          ownerOf: async () => Result.Ok({ type: 'owner', userId: ownerId }),
          isOwnedBy: vi.fn(),
        },
        backgroundRemover: { removeBackground: remove },
      });
      const error = new AppError({
        code: 'REPLY_LOST',
        category: 'system',
        status: 502,
        cause: { code: 'EPIPE' },
      });
      const copy = vi.spyOn(ctx.storage.storage, 'copyNewObjectFromUrl');
      if (phase === 'source read')
        copy.mockResolvedValueOnce(Result.Error(error));
      if (phase === 'publication')
        vi.spyOn(items, 'finishCutoutAttempt').mockResolvedValueOnce(
          Result.Error(error)
        );
      if (phase === 'checkpoint reply') {
        const save = items.saveCutoutOutput;
        vi.spyOn(items, 'saveCutoutOutput').mockImplementationOnce(
          async (input) => {
            okValue(await save(input));
            return Result.Error(error);
          }
        );
      }
      const failed = await pipeline.removeBackground(attempt);
      expect(failed.isError() && failed.getError()).toBe(error);
      expect(okValue(await items.findVersion(versionId))).toMatchObject({
        cutoutOutput: { source: { kind: 'url', url } },
      });
      remove.mockRejectedValue(
        new Error('must never purchase the checkpointed work again')
      );
      if (phase === 'publication')
        copy.mockRejectedValue(new Error('source URL expired'));
      expect(okValue(await pipeline.removeBackground(attempt))).toEqual({
        type: 'cutout_ready',
      });
      expect(remove).toHaveBeenCalledOnce();
      expect(
        (
          await database.db.$client.query(
            'SELECT status, "costUsdMicros" FROM provider_call_receipt WHERE purpose = \'background_removal\''
          )
        ).rows
      ).toEqual([{ status: 'succeeded', costUsdMicros: '321' }]);
      expect(
        ctx.storage.objects.get(
          `item-cutouts/${versionId}/${attempt.attemptId}.png`
        )?.bytes
      ).toEqual(ctx.bytes);
    }
  );

  it('reuses a committed render after every immediate reconciliation read failed', async () => {
    const ctx = await renderSetup();
    // Prepare a paid checkpoint and accounting before injecting a lost publication reply.
    const prepareFault = await installIntentFault(database.db, '23514', 1);
    try {
      expect((await ctx.pipeline.poll(ctx.identity)).isError()).toBe(true);
    } finally {
      await prepareFault();
    }
    const transact = database.db.$runInTransaction!;
    const lost = Object.assign(new Error('lost reply'), { code: 'EPIPE' });
    let committed = false;
    const spy = vi
      .spyOn(database.db, '$runInTransaction')
      .mockImplementation(async (work, options) => {
        if (committed) throw new Error('database unavailable');
        await transact(work, options);
        committed = true;
        throw lost;
      });
    try {
      const outcome = await ctx.pipeline.poll(ctx.identity);
      expect(outcome.isError() && outcome.getError().cause).toBe(lost);
      expect(ctx.scheduler.schedule).not.toHaveBeenCalled();
      expect(reportTerminalDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'image.write.unresolved' })
      );
    } finally {
      spy.mockRestore();
    }
    const copy = vi.spyOn(ctx.storage.storage, 'createObject');
    expect(okValue(await ctx.pipeline.poll(ctx.identity))).toEqual({
      type: 'result_succeeded',
    });
    expect(ctx.poll).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
    const images = okValue(
      await createDesignRepository({ db: database.db }).listImages({
        designId,
        kind: 'result',
      })
    );
    expect(images.images).toHaveLength(1);
    expect(images.images[0]?.id).toBe(
      renderImageIdentity(ctx.identity).imageId
    );
    expect(ctx.scheduler.schedule).toHaveBeenCalledOnce();
    const calls = await database.db.$client.query(
      'SELECT status, "costUsdMicros" FROM provider_call_receipt'
    );
    expect(calls.rows).toEqual([{ status: 'succeeded', costUsdMicros: '123' }]);
  });

  it.skipIf(!nativeUrl)(
    'serializes simultaneous completions and preserves the winning object and intent',
    async () => {
      const ctx = await renderSetup();
      const results = await Promise.all([
        ctx.pipeline.poll(ctx.identity),
        ctx.pipeline.poll(ctx.identity),
      ]);
      expect(results.every((value) => value.isOk())).toBe(true);
      const images = okValue(
        await createDesignRepository({ db: database.db }).listImages({
          designId,
          kind: 'result',
        })
      );
      expect(images.images).toHaveLength(1);
      expect(
        ctx.storage.objects.get(`results/${ctx.identity.resultId}/1/raw.png`)
          ?.bytes
      ).toEqual(ctx.bytes);
      const intent = okValue(
        await createRegionRepository({ db: database.db }).findDetection(
          images.images[0]!.id
        )
      );
      expect(intent).toMatchObject({
        imageWriteId: renderImageIdentity(ctx.identity).writeId,
      });
    }
  );

  it('keeps separate images for explicitly retried attempts and rejects a stale completion', async () => {
    const ctx = await renderSetup();
    okValue(await ctx.pipeline.poll(ctx.identity));
    okValue(
      await updateRenderResultFixture(ctx.kernel.db, {
        resultId: ctx.identity.resultId,
        changes: {
          attempt: 2,
          status: 'submitted',
          providerRequestId: 'second-paid-request',
          outputImageId: null,
        },
      })
    );
    expect(
      okValue(await ctx.resultImages.findRegistered(ctx.identity))
    ).toEqual({ type: 'result_attempt_superseded' });
    const stale = await writeRenderImageWithDetection(ctx.kernel, {
      ...ctx.identity,
      designId,
      image: { ...image(), kind: 'result' },
      carryFromImageId: image().id,
      completion: {
        modelVersion: null,
        costUsdMicros: 1,
        costSource: 'reported',
        completedAt: ctx.kernel.clock.now(),
        framingChanged: false,
      },
    });
    expect(okValue(stale)).toEqual({ type: 'result_attempt_superseded' });
    const second = {
      ...ctx.identity,
      attempt: 2,
      providerRequestId: 'second-paid-request',
      workflowRunId: 'workflow-2',
    };
    await database.db.$client.query(
      'UPDATE render_result SET "workflowRunId" = NULL, "outputCheckpoint" = NULL WHERE id = $1',
      [ctx.identity.resultId]
    );
    okValue(await ctx.renders.claimExecution(second));
    okValue(await ctx.pipeline.poll(second));
    const images = okValue(
      await createDesignRepository({ db: database.db }).listImages({
        designId,
        kind: 'result',
      })
    );
    expect(images.images).toHaveLength(2);
    const failed = okValue(
      await ctx.renders.failResultAttempt({
        ...ctx.identity,
        reason: 'late failure',
        now: ctx.kernel.clock.now(),
      })
    );
    expect(failed.type).toBe('result_attempt_superseded');
    const current = okValue(
      await ctx.renders.findResult(ctx.identity.resultId)
    );
    expect(current).toMatchObject({
      result: { attempt: 2, status: 'succeeded', costUsdMicros: 123 },
    });
  });

  it('rolls back render completion, image and intent together while retaining paid cost', async () => {
    const ctx = await renderSetup();
    const cleanup = await installIntentFault(database.db, '23514', 1);
    try {
      expect((await ctx.pipeline.poll(ctx.identity)).isError()).toBe(true);
      expect(
        okValue(await ctx.renders.findResult(ctx.identity.resultId))
      ).toMatchObject({ result: { status: 'submitted', outputImageId: null } });
      expect(
        okValue(
          await createDesignRepository({ db: database.db }).findImage(
            renderImageIdentity(ctx.identity).imageId
          )
        ).type
      ).toBe('image_not_found');
      expect(
        okValue(
          await createRegionRepository({ db: database.db }).findDetection(
            renderImageIdentity(ctx.identity).imageId
          )
        ).type
      ).toBe('no_detection');
      expect(
        (
          await database.db.$client.query(
            'SELECT status FROM provider_call_receipt'
          )
        ).rows
      ).toEqual([{ status: 'succeeded' }]);
    } finally {
      await cleanup();
    }
  });

  const prepareManualRegionWrite = async () => {
    const ctx = setup();
    okValue(await writeImageWithDetection(ctx.kernel, ctx.input));
    const upload = {
      objectKey: okValue(toObjectKey('region-masks/staged.png')),
      userId: ownerId,
      purpose: 'region_mask' as const,
      now: ctx.kernel.clock.now(),
    };
    const intents = createUploadIntentStore({ db: database.db });
    okValue(
      await intents.remember({
        ...upload,
        contentType: 'image/png',
        expiresAt: new Date(upload.now.getTime() + 1000),
      })
    );
    const region = {
      id: okValue(toRegionId('manual-staged')),
      designId,
      imageId: image().id,
      source: 'brush' as const,
      label: 'Wall',
      box: { x: 0, y: 0, width: 0.2, height: 0.2 },
      maskKey: okValue(
        toObjectKey('region-masks/manual/manual-staged/stored.png')
      ),
      score: null,
      isSuggestion: false,
      carriedFromRegionId: null,
    };
    return { upload, intents, region };
  };

  it('rolls back manual region publication and its upload claim together', async () => {
    const { upload, intents, region } = await prepareManualRegionWrite();
    const write = createManualRegionWriter(
      createTransactionRunner(database.db)
    );
    const removeFault = await installIntentFault(
      database.db,
      '23514',
      1,
      'region'
    );
    try {
      expect((await write(upload, region)).isError()).toBe(true);
      expect(okValue(await intents.inspect(upload)).type).toBe(
        'upload_intent_active'
      );
      expect(
        okValue(
          await createRegionRepository({ db: database.db }).findById(region.id)
        ).type
      ).toBe('region_not_found');
    } finally {
      await removeFault();
    }
    expect(okValue(await write(upload, region)).type).toBe('regions_saved');
    expect(okValue(await write(upload, region)).type).toBe(
      'upload_intent_unowned'
    );
    expect(okValue(await intents.inspect(upload)).type).toBe(
      'upload_intent_spent'
    );
  });

  it.skipIf(!nativeUrl).each([
    { finish: 'commit', expected: 'upload_intent_unowned' },
    { finish: 'roll back', expected: 'regions_saved' },
  ])(
    'resolves a waiting manual region write when the first writer will $finish',
    async ({ finish, expected }) => {
      const { upload, intents, region } = await prepareManualRegionWrite();
      const contender = {
        ...region,
        id: okValue(toRegionId('manual-contender')),
        label: 'Other claim',
      };
      const other = createDbClient({ driver: 'node-pg', url: nativeUrl });
      try {
        const first = createTransactionRunner(database.db);
        const [secondResult] = await runBlockedSubmissions({
          block: async (announceLock, release) => {
            const writeFirst = createManualRegionWriter({
              run: (work, options) =>
                first.run(async (tx) => {
                  const result = await work(tx);
                  announceLock();
                  await release;
                  if (finish === 'roll back')
                    throw new Error('Rollback after writing the first region');
                  return result;
                }, options),
            });
            const result = await writeFirst(upload, region);
            if (finish === 'commit') {
              expect(okValue(result).type).toBe('regions_saved');
            } else {
              expect(result.isError()).toBe(true);
            }
          },
          submissions: [
            () =>
              createManualRegionWriter(createTransactionRunner(other))(
                upload,
                contender
              ),
          ],
          observe: async () => {
            await expect
              .poll(
                async () => {
                  const { rows } = await database.db.$client.query<{
                    count: number;
                  }>(
                    `select count(*)::int as count
                       from pg_stat_activity
                      where datname = current_database()
                        and wait_event_type = 'Lock'
                        and query ilike 'update "upload_intent" %'`
                  );
                  return rows[0]?.count;
                },
                { timeout: 5_000 }
              )
              .toBe(1);
          },
        });
        expect(secondResult && okValue(secondResult).type).toBe(expected);
        expect(okValue(await intents.inspect(upload)).type).toBe(
          'upload_intent_spent'
        );
        const { rows } = await database.db.$client.query(
          'select id from region where "imageId" = $1',
          [region.imageId]
        );
        expect(rows).toEqual([
          { id: finish === 'commit' ? region.id : contender.id },
        ]);
      } finally {
        await other.$close();
      }
    },
    15_000
  );

  const managedMask = async () => {
    const ctx = setup();
    okValue(await writeImageWithDetection(ctx.kernel, ctx.input));
    const objectStorage = createFakeObjectStorage();
    const now = ctx.kernel.clock.now();
    const expiresAt = new Date(now.getTime() + 1000);
    let requestTime = now;
    const staged = okValue(toObjectKey('region-masks/staged-v2/staged.png'));
    const finalKey = okValue(toObjectKey('region-masks/manual-v2/staged.png'));
    const bytes = encode({
      width: 100,
      height: 100,
      data: new Uint8Array(10_000).fill(255),
      channels: 1,
      depth: 8,
    });
    const stored = { bytes, contentType: 'image/png' };
    objectStorage.objects.set(staged, stored);
    const grant = createUploadIntentStore({ db: database.db });
    okValue(
      await grant.remember({
        objectKey: staged,
        userId: ownerId,
        purpose: 'region_mask',
        expiresAt,
        contentType: 'image/png',
      })
    );
    const transactionRunner = createTransactionRunner(database.db);
    const repository = createRegionRepository({ db: database.db });
    const reservations = createManualMaskReservations(
      database.db,
      transactionRunner
    );
    const region = {
      id: okValue(toRegionId('manual-staged')),
      designId,
      imageId: image().id,
      source: 'brush' as const,
      label: 'Wall',
      box: { x: 0, y: 0, width: 0.2, height: 0.2 },
      maskKey: finalKey,
      score: null,
      isSuggestion: false,
      carriedFromRegionId: null,
    };
    const request = {
      currentUserId: ownerId,
      imageId: region.imageId,
      label: region.label,
      source: region.source,
      maskKey: staged,
      box: region.box,
    };
    const reserve = () =>
      reservations.reserve(
        {
          uploadKey: staged,
          imageId: request.imageId,
          userId: ownerId,
          source: request.source,
          label: request.label,
          box: request.box,
          finalKey,
          sha256: 'a'.repeat(64),
          byteLength: bytes.byteLength,
        },
        now
      );
    const useCases = createSegmentationUseCases({
      ...ctx.kernel,
      clock: { now: () => requestTime },
      objectStorage: objectStorage.storage,
      providerAccounting: createFakeProviderCallLog().accounting,
      regionRepository: repository,
      imageAccess: {
        find: async () =>
          Result.Ok({
            type: 'image_found',
            image: {
              imageId: region.imageId,
              designId,
              ownerId,
              workingKey: image().workingKey,
              width: 100,
              height: 100,
            },
          }),
      },
      permissionChecker: {
        hasPermission: async () => Result.Ok({ type: 'permission_granted' }),
      },
      uploadIntentStore: grant,
      manualMasks: reservations,
      writeManualRegion: createManualRegionWriter(transactionRunner),
      detectionRetry: { retry: vi.fn() },
      segmenter: { segment: vi.fn() },
    });
    return {
      ...ctx,
      reserve,
      region,
      request,
      grant,
      objectStorage,
      stored,
      reservations,
      now,
      expiresAt,
      expire: () => {
        requestTime = expiresAt;
      },
      staged,
      finalKey,
      useCases,
      repository,
    };
  };

  it('reuses a verified mask after an uncertain object write and recovers a lost commit reply', async () => {
    const ctx = await managedMask();
    const lost = new AppError({
      code: 'LOST_REPLY',
      category: 'system',
      status: 502,
    });
    const create = ctx.objectStorage.storage.createObject;
    const read = ctx.objectStorage.storage.getObjectBytes;
    vi.spyOn(ctx.objectStorage.storage, 'createObject').mockImplementationOnce(
      async (input) => {
        okValue(await create(input));
        return Result.Error(lost);
      }
    );
    vi.spyOn(ctx.objectStorage.storage, 'getObjectBytes').mockImplementation(
      async (key, limit) =>
        key === ctx.finalKey ? Result.Error(lost) : read(key, limit)
    );
    expect((await ctx.useCases.createManual(ctx.request)).isError()).toBe(true);
    expect(Array.from(ctx.objectStorage.objects.keys())).toEqual([
      ctx.staged,
      ctx.finalKey,
    ]);
    vi.mocked(ctx.objectStorage.storage.getObjectBytes).mockRestore();

    expect(
      okValue(
        await ctx.useCases.createManual({ ...ctx.request, label: 'Different' })
      ).type
    ).toBe('region_invalid');
    ctx.objectStorage.objects.set(ctx.finalKey, {
      ...ctx.stored,
      bytes: new Uint8Array(ctx.stored.bytes.byteLength),
    });
    expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
      'region_invalid'
    );
    ctx.objectStorage.objects.set(ctx.finalKey, ctx.stored);
    const publish = ctx.reservations.publish;
    vi.spyOn(ctx.reservations, 'publish').mockImplementationOnce(
      async (...input) => {
        okValue(await publish(...input));
        return Result.Error(lost);
      }
    );
    expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
      'regions_created'
    );
    expect(ctx.objectStorage.objects.has(ctx.staged)).toBe(false);
    expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
      'regions_created'
    );
    expect(
      okValue(await ctx.repository.listByImage(ctx.region.imageId)).regions
    ).toHaveLength(1);
    okValue(await ctx.repository.remove(ctx.region.id));
    expect(
      okValue(
        await ctx.reservations.retire({
          key: ctx.finalKey,
          before: ctx.expiresAt.getTime(),
          dryRun: false,
        })
      ).type
    ).toBe('mask_protected');
  });

  it.each(
    (
      [
        { failure: 'rejected stage', trigger: 'staged_rejected' },
        { failure: 'failed stage read', trigger: 'staged_read' },
        { failure: 'failed publish', trigger: 'publish' },
      ] as const
    ).flatMap((scenario) =>
      (['reservation', 'retained record'] as const).map((lookup) => ({
        ...scenario,
        lookup,
      }))
    )
  )(
    'preserves a committed Region when a $failure meets a failed $lookup lookup',
    async ({ failure, lookup, trigger }) => {
      const ctx = await managedMask();
      const lostReply = new AppError({
        code: 'LOST_REPLY',
        category: 'system',
        status: 502,
      });
      const lookupError = new AppError({
        code: 'MANUAL_MASK_PERSISTENCE_FAILED',
        category: 'system',
        status: 500,
      });
      const failConfirmation = async () => {
        if (lookup === 'retained record') {
          ctx.expire();
          okValue(
            await ctx.reservations.compactExpired({
              before: ctx.expiresAt.getTime(),
              dryRun: false,
            })
          );
          vi.spyOn(
            ctx.reservations,
            'findRetainedPublication'
          ).mockResolvedValueOnce(Result.Error(lookupError));
        } else {
          vi.spyOn(ctx.reservations, 'find').mockResolvedValueOnce(
            Result.Error(lookupError)
          );
        }
      };
      if (failure === 'failed publish') {
        const publish = ctx.reservations.publish;
        vi.spyOn(ctx.reservations, 'publish').mockImplementationOnce(
          async (...input) => {
            okValue(await publish(...input));
            await failConfirmation();
            return Result.Error(lostReply);
          }
        );
      } else {
        const storage = ctx.objectStorage.storage;
        const read = storage.getObjectMetadata;
        vi.spyOn(storage, 'getObjectMetadata').mockImplementationOnce(
          async (key) => {
            expect(
              okValue(await ctx.useCases.createManual(ctx.request)).type
            ).toBe('regions_created');
            expect(ctx.objectStorage.objects.has(ctx.staged)).toBe(false);
            await failConfirmation();
            return failure === 'rejected stage'
              ? read(key)
              : Result.Error(lostReply);
          }
        );
      }

      const result = await ctx.useCases.createManual(ctx.request);
      if (result.isOk())
        throw new Error(`Unexpected save outcome: ${result.get().type}`);
      expect(result.getError()).toBe(lookupError);
      expect(ctx.kernel.logger.warn).toHaveBeenCalledExactlyOnceWith({
        event: 'segmentation.mask.publication_confirmation_failed',
        details: {
          imageId: ctx.request.imageId,
          source: ctx.request.source,
          uploadKey: ctx.staged,
          trigger,
          confirmation: {
            errorNames: ['AppError'],
            errorCodes: ['MANUAL_MASK_PERSISTENCE_FAILED'],
          },
          ...(failure !== 'rejected stage' && {
            original: {
              errorNames: ['AppError'],
              errorCodes: ['LOST_REPLY'],
            },
          }),
        },
      });
      expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
        'regions_created'
      );
      const { regions } = okValue(
        await ctx.repository.listByImage(ctx.region.imageId)
      );
      expect(regions.map((region) => region.id)).toEqual([ctx.region.id]);
    }
  );

  it('replays a saved Region after its owner and selection metadata expire', async () => {
    const ctx = await managedMask();
    const { storage, objects } = ctx.objectStorage;
    const stagedRead = storage.getObjectMetadata;
    vi.spyOn(storage, 'getObjectMetadata').mockImplementationOnce(
      async (key) => {
        // A concurrent save can publish and remove staging after a retry
        // observes an active upload but before it loads the staged object.
        expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
          'regions_created'
        );
        return stagedRead(key);
      }
    );
    expect(okValue(await ctx.useCases.createManual(ctx.request)).type).toBe(
      'regions_created'
    );
    expect(objects.has(ctx.staged)).toBe(false);
    expect(objects.has(ctx.finalKey)).toBe(true);
    const retry = { ...ctx.request, label: 'Changed label' };
    expect(okValue(await ctx.useCases.createManual(retry)).type).toBe(
      'region_invalid'
    );
    ctx.expire();
    expect(okValue(await ctx.useCases.createManual(retry)).type).toBe(
      'regions_created'
    );
    expect(
      okValue(
        await ctx.reservations.compactExpired({
          before: ctx.expiresAt.getTime(),
          dryRun: false,
        })
      )
    ).toEqual({ count: 1, hasMore: false });
    expect(await database.db.select().from(manualMaskReservation)).toEqual([]);
    expect(await database.db.select().from(uploadIntent)).toEqual([]);
    expect(await database.db.select().from(manualMaskCleanupRecord)).toEqual([
      {
        uploadKey: ctx.staged,
        finalKey: ctx.finalKey,
        expiresAt: ctx.expiresAt,
        state: 'published',
      },
    ]);
    expect(okValue(await ctx.useCases.createManual(retry)).type).toBe(
      'regions_created'
    );
    expect(
      okValue(
        await ctx.useCases.createManual({
          ...retry,
          imageId: image('other').id,
        })
      ).type
    ).toBe('region_upload_unowned');
    expect(
      okValue(
        await ctx.useCases.createManual({
          ...retry,
          currentUserId: okValue(toUserId('other')),
        })
      ).type
    ).toBe('image_not_found');
    expect(
      okValue(await ctx.repository.listByImage(ctx.region.imageId)).regions
    ).toHaveLength(1);
    okValue(await ctx.repository.remove(ctx.region.id));
    expect(
      okValue(
        await ctx.reservations.retire({
          key: ctx.finalKey,
          before: ctx.expiresAt.getTime(),
          dryRun: false,
        })
      ).type
    ).toBe('mask_protected');
    expect(okValue(await ctx.useCases.createManual(retry)).type).toBe(
      'region_upload_unowned'
    );
  });

  it('rescans late masks and only deletes from managed prefixes with durable eligibility', async () => {
    const ctx = await managedMask();
    const reserved = okValue(await ctx.reserve());
    if (reserved.type !== 'reservation_found')
      throw new Error('Expected a reservation');
    const { objects, storage } = ctx.objectStorage;
    const missing = okValue(
      toObjectKey('region-masks/staged-v2/no-upload.png')
    );
    for (const key of [
      missing,
      okValue(toObjectKey('region-masks/legacy.png')),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- a PGlite fixture uses one session.
      okValue(
        await ctx.grant.remember({
          objectKey: key,
          userId: ownerId,
          purpose: 'region_mask',
          expiresAt: ctx.expiresAt,
          contentType: 'image/png',
        })
      );
    }
    const excluded = [
      {
        objectKey: 'region-masks/staged-v2/nested/valid.png',
        purpose: 'region_mask',
        expiresAt: ctx.expiresAt,
      },
      {
        objectKey: 'region-masks/staged-v2/other-purpose.png',
        purpose: 'base_image',
        expiresAt: ctx.expiresAt,
      },
      {
        objectKey: 'region-masks/staged-v2/future.png',
        purpose: 'region_mask',
        expiresAt: new Date(ctx.expiresAt.getTime() + 1_000),
      },
    ];
    await database.db.insert(uploadIntent).values(
      excluded.map((grant) => ({
        ...grant,
        userId: ownerId,
        contentType: 'image/png',
      }))
    );
    await database.db.insert(uploadIntent).values(
      Array.from({ length: 100 }, (_, index) => ({
        objectKey: `region-masks/staged-v2/expired-grant-${index}.png`,
        userId: ownerId,
        purpose: 'region_mask',
        expiresAt: ctx.expiresAt,
        contentType: 'image/png',
      }))
    );
    const old = 'region-masks/manual/manual-staged/old.png';
    const unknown = 'region-masks/manual-v2/unknown.png';
    objects.set(old, ctx.stored);
    objects.set(unknown, ctx.stored);
    objects.set(ctx.finalKey, ctx.stored);
    for (const index of Array.from({ length: 100 }, (_, index) => index))
      objects.set(`region-masks/staged-v2/unknown-${index}.png`, ctx.stored);
    const cleanup = createManualMaskCleanup({
      reservations: ctx.reservations,
      objectStorage: storage,
      clock: { now: () => ctx.expiresAt },
      logger: ctx.kernel.logger,
    });
    const run = (dryRun: boolean) =>
      runManualMaskSweep(
        {
          cutoff: async () => cleanup.cutoff(),
          compactExpired: async (input) =>
            okValue(await cleanup.compactExpired(input)),
          page: async (input) => okValue(await cleanup.page(input)),
        },
        dryRun
      );
    expect(await run(true)).toMatchObject({
      expiredGrants: 102,
      completed: 2,
      unknown: 101,
      failed: 0,
    });
    expect(objects.has(ctx.finalKey)).toBe(true);
    expect(okValue(await ctx.reservations.find(ctx.staged))).toMatchObject({
      reservation: { state: 'reserved' },
    });

    vi.spyOn(storage, 'deleteObject').mockResolvedValueOnce(
      Result.Error(
        new AppError({
          code: 'DELETE_UNAVAILABLE',
          category: 'system',
          status: 502,
        })
      )
    );
    expect(await run(false)).toMatchObject({
      expiredGrants: 102,
      completed: 1,
      failed: 1,
    });
    expect(await run(false)).toMatchObject({
      expiredGrants: 0,
      completed: 1,
      failed: 0,
    });
    expect(objects.has(ctx.staged)).toBe(false);
    expect(objects.has(ctx.finalKey)).toBe(false);

    objects.set(ctx.finalKey, ctx.stored);
    objects.set(ctx.staged, ctx.stored);
    objects.set(missing, ctx.stored);
    expect(await run(false)).toMatchObject({ completed: 3, failed: 0 });
    expect(objects.has(old)).toBe(true);
    expect(objects.has(unknown)).toBe(true);
    expect(okValue(await ctx.reservations.find(ctx.staged)).type).toBe(
      'reservation_missing'
    );
    const remaining = await database.db
      .select({ objectKey: uploadIntent.objectKey })
      .from(uploadIntent);
    expect(remaining.map(({ objectKey }) => objectKey).sort()).toEqual(
      [
        'region-masks/legacy.png',
        ...excluded.map(({ objectKey }) => objectKey),
      ].sort()
    );
    expect(
      okValue(
        await ctx.reservations.publish(
          reserved.reservation,
          ctx.region,
          ctx.now
        )
      ).type
    ).toBe('reservation_missing');
  });

  it.skipIf(!nativeUrl)(
    'uses the managed expiry index for generic compaction plans',
    async () => {
      const client = new Client({
        connectionString: resolveNativeTestDatabaseUrl(),
      });
      await client.connect();
      try {
        await client.query(`
        insert into upload_intent ("objectKey", "userId", purpose, "contentType", "expiresAt")
        select
          case g % 3
            when 0 then 'region-masks/staged-v2/nested/' || g || '.png'
            when 1 then 'region-masks/legacy-' || g || '.png'
            else 'region-masks/staged-v2/other-' || g || '.png'
          end, 'owner', case when g % 3 = 2 then 'base_image' else 'region_mask' end,
          'image/png', timestamp '2026-01-01'
        from generate_series(1, 60000) g;
        insert into upload_intent ("objectKey", "userId", purpose, "contentType", "expiresAt")
        select 'region-masks/staged-v2/managed-' || g || '.png', 'owner', 'region_mask',
          'image/png', timestamp '2026-02-01'
        from generate_series(1, 205) g;
        analyze upload_intent;
      `);
        const queries: { statement: string; parameters: unknown[] }[] = [];
        const db = drizzle({
          client,
          schema,
          logger: {
            logQuery: (statement, parameters) =>
              queries.push({ statement, parameters }),
          },
        });
        const manager = createManualMaskReservations(db, {
          run: (work) => db.transaction(work),
        });
        const before = Date.parse('2026-02-01T00:00:00Z');
        expect(
          okValue(await manager.compactExpired({ before, dryRun: true }))
        ).toEqual({ count: 205, hasMore: false });
        expect(
          okValue(await manager.compactExpired({ before, dryRun: false }))
        ).toEqual({ count: 100, hasMore: true });
        // Account for the visibility map an aged grant table has after autovacuum.
        await client.query('vacuum analyze upload_intent');
        const [dryRun, batch] = queries.filter(
          ({ statement }) =>
            statement.startsWith('select') &&
            statement.includes('from "upload_intent"')
        );
        expect(dryRun?.statement).toContain('count(');
        expect(batch?.statement).toContain('for update');
        // EXPLAIN (GENERIC_PLAN) needs PostgreSQL 16. Older servers still
        // check the plan for the actual statement and bindings.
        const server = await client.query<{ version: number }>(
          "select current_setting('server_version_num')::int as version"
        );
        const explainsGenericPlans = server.rows[0]!.version >= 160_000;
        for (const step of [dryRun!, batch!]) {
          // oxlint-disable-next-line no-await-in-loop -- this test uses a single native connection.
          const generic = await (explainsGenericPlans
            ? client.query(
                `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${step.statement}`
              )
            : undefined);
          // oxlint-disable-next-line no-await-in-loop -- explain the actual repository statement and bindings.
          const actual = await client.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${step.statement}`,
            step.parameters
          );
          for (const result of generic ? [generic, actual] : [actual]) {
            const serialized = JSON.stringify(
              result.rows[0]!['QUERY PLAN'][0].Plan
            );
            expect(serialized).toContain(
              'upload_intent_managed_region_expiry_idx'
            );
            expect(serialized).not.toMatch(
              /"Node Type":"(?:Incremental )?Sort"/u
            );
          }
          if (step === batch)
            expect(actual.rows[0]!['QUERY PLAN'][0].Plan['Actual Rows']).toBe(
              100
            );
        }
      } finally {
        await client.end();
      }
    }
  );

  it.skipIf(!nativeUrl).each(['publish', 'retire', 'compact'] as const)(
    'serializes a competing reservation decision when %s locks the grant first',
    async (first) => {
      const ctx = await managedMask();
      const reserved = okValue(await ctx.reserve());
      if (reserved.type !== 'reservation_found')
        throw new Error('Expected a signed grant');
      const { reservation } = reserved;
      const retirement = {
        key: ctx.finalKey,
        before: ctx.expiresAt.getTime(),
        dryRun: false,
      };
      const other = createDbClient({ driver: 'node-pg', url: nativeUrl });
      try {
        const leadingTransactions = createTransactionRunner(database.db);
        const following = createManualMaskReservations(
          other,
          createTransactionRunner(other)
        );
        const [waiting] = await runBlockedSubmissions({
          block: async (announceLock, release) => {
            const leading = createManualMaskReservations(database.db, {
              run: (work, options) =>
                leadingTransactions.run(async (tx) => {
                  const result = await work(tx);
                  announceLock();
                  await release;
                  return result;
                }, options),
            });
            if (first === 'publish')
              expect(
                okValue(await leading.publish(reservation, ctx.region, ctx.now))
                  .type
              ).toBe('mask_published');
            else if (first === 'retire')
              expect(okValue(await leading.retire(retirement)).type).toBe(
                'mask_eligible'
              );
            else
              expect(okValue(await leading.compactExpired(retirement))).toEqual(
                { count: 1, hasMore: false }
              );
          },
          submissions: [
            async () =>
              first === 'publish'
                ? okValue(await following.retire(retirement)).type
                : okValue(
                    await following.publish(reservation, ctx.region, ctx.now)
                  ).type,
          ],
          observe: async () => {
            await expect
              .poll(
                async () => {
                  const { rows } = await database.db.$client.query<{
                    count: number;
                  }>(
                    `select count(*)::int as count from pg_stat_activity
                 where datname = current_database() and wait_event_type = 'Lock'
                   and query ilike '%from "upload_intent"%for update%'`
                  );
                  return rows[0]?.count;
                },
                { timeout: 5_000 }
              )
              .toBe(1);
          },
        });
        expect(waiting).toBe(
          first === 'publish' ? 'mask_protected' : 'reservation_missing'
        );
        expect(okValue(await ctx.repository.findById(ctx.region.id)).type).toBe(
          first === 'publish' ? 'region_found' : 'region_not_found'
        );
      } finally {
        await other.$close();
      }
    },
    15_000
  );

  it('rejects a mismatched saved image before committing its intent', async () => {
    const ctx = setup();
    const original = designBackend.createDesignRepository;
    const spy = vi
      .spyOn(designBackend, 'createDesignRepository')
      .mockImplementation((input) => {
        const repository = original(input);
        return {
          ...repository,
          async create(value) {
            return (await repository.create(value)).map((saved) => ({
              ...saved,
              design: {
                ...saved.design,
                baseImage: {
                  ...saved.design.baseImage,
                  id: okValue(toImageId('wrong-image')),
                },
              },
            }));
          },
        };
      });
    try {
      expect(
        (await writeImageWithDetection(ctx.kernel, ctx.input)).isError()
      ).toBe(true);
      expect(
        okValue(await original({ db: database.db }).findImage(image().id)).type
      ).toBe('image_not_found');
    } finally {
      spy.mockRestore();
    }
  });
  it
    .skipIf(!nativeUrl)
    .each(['40001', '40P01', '55P03', 'XX000', '53000', '58030'])(
    'preserves cleanup certainty for server-reported %s',
    async (code) => {
      const ctx = await renderSetup();
      const regions = createRegionRepository({ db: database.db });
      const useCases = createSegmentationUseCases({
        ...ctx.kernel,
        regionRepository: regions,
        imageAccess: {
          find: async () =>
            Result.Ok({
              type: 'image_found',
              image: {
                imageId: image().id,
                designId,
                ownerId,
                workingKey: image().workingKey,
                width: 100,
                height: 100,
              },
            }),
        },
        permissionChecker: {
          hasPermission: async () => Result.Ok({ type: 'permission_granted' }),
        },
        uploadIntentStore: {
          consume: vi.fn(),
          inspect: vi.fn(),
          remember: vi.fn(),
        },
        manualMasks: {
          find: vi.fn(),
          findRetainedPublication: vi.fn(),
          compactExpired: vi.fn(),
          reserve: vi.fn(),
          publish: vi.fn(),
          expiredStage: vi.fn(),
          retire: vi.fn(),
        },
        writeManualRegion: vi.fn(),
        detectionRetry: { retry: vi.fn() },
        segmenter: {
          segment: async () =>
            Result.Ok({
              type: 'segmented',
              provider: 'fake',
              endpoint: 'sam',
              costUsdMicros: 10,
              costSource: 'reported',
              providerRequestId: 'sam-paid',
              masks: [
                {
                  mask: { kind: 'bytes', bytes: Uint8Array.of(1) },
                  box: [0, 0, 1, 1],
                  score: 1,
                },
              ],
            }),
        },
      });
      const cleanup = await installIntentFault(database.db, code, 1, 'region');
      try {
        const result = await useCases.segment({
          currentUserId: ownerId,
          imageId: image().id,
          prompt: { type: 'text', text: 'chair' },
          label: 'chair',
        });
        expect(result.isError() && result.getError()).toBeInstanceOf(
          RegionWriteError
        );
        expect(result.isError() && result.getError()).toMatchObject({
          publication: ['40001', '40P01', '55P03'].includes(code)
            ? 'rejected'
            : 'unknown',
        });
        expect(ctx.storage.objects.size).toBe(
          ['40001', '40P01', '55P03'].includes(code) ? 0 : 1
        );
        expect(
          (await database.db.$client.query('SELECT id FROM region')).rows
        ).toEqual([]);
      } finally {
        await cleanup();
      }
    }
  );
});
