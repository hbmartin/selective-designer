import { makeUserRow } from '@tests/server/db-fixtures';
import { createRecoveryTestDatabase } from '@tests/server/recovery-database';
import { okValue } from '@tests/support/result';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toDesignName } from '@/modules/design';
import { createDesignRepository } from '@/modules/design/testing';
import {
  toDesignId,
  toImageId,
  toItemId,
  toItemVersionId,
  toObjectKey,
  toRenderId,
  toRenderResultId,
  toUserId,
} from '@/modules/kernel/domain/ids';
import type { Database } from '@/modules/kernel/infrastructure/db/client';
import {
  design as designTable,
  itemVersion as versionTable,
  user as userTable,
} from '@/modules/kernel/infrastructure/db/schema';
import { unwrapParseResult } from '@/modules/kernel/testing';
import { toItemCategory, toItemName } from '@/modules/moodboard';
import { createItemRepository } from '@/modules/moodboard/testing';
import { createRenderRepository } from '@/modules/rendering/testing';

const ownerId = unwrapParseResult(toUserId('owner-1'));
const designId = (value: string) => unwrapParseResult(toDesignId(value));
const imageId = (value: string) => unwrapParseResult(toImageId(value));
const itemId = (value: string) => unwrapParseResult(toItemId(value));
const versionId = (value: string) => unwrapParseResult(toItemVersionId(value));
const key = (value: string) => unwrapParseResult(toObjectKey(value));

const baseImage = (id: string) => ({
  id: imageId(id),
  kind: 'base' as const,
  originalKey: key(`base-images/${id}.png`),
  originalContentType: 'image/png',
  original: { width: 100, height: 100 },
  workingKey: key(`working-images/${id}.png`),
  working: { width: 100, height: 100 },
});

const version = (id: string) => ({
  id: versionId(id),
  photo: {
    key: key(`item-photos/${id}.png`),
    contentType: 'image/png',
    width: 10,
    height: 20,
  },
  cutoutKey: null,
  maskKey: null,
  cutoutStatus: 'pending' as const,
});

/**
 * The Neon HTTP driver cannot hold a transaction open: its `db.transaction`
 * throws. This wraps a working client so that it behaves the same way, while
 * its transaction runner (in production, a WebSocket connection) still works.
 */
const withoutDirectTransactions = (db: Database): Database =>
  new Proxy(db, {
    get(target, property) {
      if (property === 'transaction') {
        return () => {
          throw new Error('No transactions support in neon-http driver');
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

describe('repository transactions', () => {
  let database: Awaited<ReturnType<typeof createRecoveryTestDatabase>>;

  const createDesign = (db: Database, id: string, image = `img-${id}`) =>
    createDesignRepository({ db }).create({
      id: designId(id),
      ownerId,
      name: okValue(toDesignName(`Design ${id}`)),
      copiedFromDesignId: null,
      baseImage: baseImage(image),
    });

  const createItem = (db: Database, id: string, design = 'd1') =>
    createItemRepository({ db }).create({
      id: itemId(id),
      designId: designId(design),
      kind: 'product',
      name: okValue(toItemName(`Item ${id}`)),
      category: okValue(toItemCategory('Lighting')),
      vendor: null,
      productUrl: null,
      version: version(`${id}-v1`),
    });

  const versionNumbers = async (id: string) =>
    (
      await database.db
        .select({ number: versionTable.number })
        .from(versionTable)
        .where(eq(versionTable.itemId, id))
        .orderBy(asc(versionTable.number))
    ).map((row) => row.number);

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

  it('creates designs, items, versions and renders on a driver whose db.transaction throws', async () => {
    const db = withoutDirectTransactions(database.db);
    expect(() => db.transaction(async () => {})).toThrow(/neon-http/);

    expect(okValue(await createDesign(db, 'd1')).type).toBe('design_created');
    expect(okValue(await createItem(db, 'i1')).type).toBe('item_created');
    expect(
      okValue(
        await createItemRepository({ db }).addVersion({
          itemId: itemId('i1'),
          version: version('i1-v2'),
        })
      )
    ).toMatchObject({
      type: 'item_found',
      item: { currentVersion: { id: 'i1-v2', number: 2 } },
    });
    expect(
      okValue(
        await createRenderRepository({
          db,
          clock: { now: () => new Date() },
        }).createRender({
          attemptStartedAt: new Date('2026-11-02T12:00:00Z'),
          id: unwrapParseResult(toRenderId('render-1')),
          designId: designId('d1'),
          renderSourceImageId: imageId('img-d1'),
          batchId: null,
          batchOptionItemId: null,
          recipe: {
            renderSourceImageId: imageId('img-d1'),
            source: {
              workingKey: 'working-images/img-d1.png',
              width: 100,
              height: 100,
            },
            edits: [],
            prompt: 'Dusk',
            editMaskKey: 'edit-masks/m.png',
          },
          results: [
            {
              id: unwrapParseResult(toRenderResultId('result-1')),
              modelId: 'krea-3',
              status: 'pending',
              skipReason: null,
            },
          ],
        })
      )
    ).toMatchObject({
      type: 'render_created',
      render: { results: [{ id: 'result-1' }] },
    });
  });

  it('leaves no design behind when its base image cannot be written', async () => {
    okValue(await createDesign(database.db, 'd1', 'shared-image'));

    // Same image id again: the second insert of the pair fails.
    const failed = await createDesign(database.db, 'd2', 'shared-image');

    expect(failed.isError()).toBe(true);
    expect(
      await database.db
        .select({ id: designTable.id })
        .from(designTable)
        .orderBy(asc(designTable.id))
    ).toEqual([{ id: 'd1' }]);
  });

  it('refuses two versions of one item with the same number', async () => {
    okValue(await createDesign(database.db, 'd1'));
    okValue(await createItem(database.db, 'i1'));

    await expect(
      database.db.insert(versionTable).values({
        id: 'duplicate',
        itemId: 'i1',
        number: 1,
        photoKey: 'item-photos/duplicate.png',
        photoContentType: 'image/png',
        photoWidth: 10,
        photoHeight: 20,
        cutoutStatus: 'pending',
      })
    ).rejects.toThrow();
    expect(await versionNumbers('i1')).toEqual([1]);
  });

  it('numbers versions in order when they are added one after another', async () => {
    okValue(await createDesign(database.db, 'd1'));
    okValue(await createItem(database.db, 'i1'));
    const repository = createItemRepository({ db: database.db });

    for (const id of ['i1-v2', 'i1-v3']) {
      // oxlint-disable-next-line no-await-in-loop -- order is the point.
      okValue(
        await repository.addVersion({
          itemId: itemId('i1'),
          version: version(id),
        })
      );
    }

    expect(await versionNumbers('i1')).toEqual([1, 2, 3]);
  });

  // PGlite runs every connection in one session, so saves cannot race there.
  it.skipIf(!process.env.RECOVERY_TEST_DATABASE_URL)(
    'gives racing saves of one item distinct, consecutive version numbers',
    async () => {
      okValue(await createDesign(database.db, 'd1'));
      okValue(await createItem(database.db, 'i1'));
      const repository = createItemRepository({ db: database.db });
      const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => `i1-race-${id}`);

      const outcomes = await Promise.all(
        ids.map((id) =>
          repository.addVersion({ itemId: itemId('i1'), version: version(id) })
        )
      );

      expect(outcomes.map((outcome) => okValue(outcome).type)).toEqual(
        ids.map(() => 'item_found')
      );
      expect(await versionNumbers('i1')).toEqual([1, 2, 3, 4, 5, 6, 7]);
    }
  );
});
