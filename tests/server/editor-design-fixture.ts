import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

import { FilesystemObjectStorage } from '@/modules/kernel/infrastructure/storage/filesystem-object-storage';

import { resolveE2EDatabase } from './e2e-database-config';
import { resolveE2EStorageDirectory } from './e2e-storage-config';

/** A mood board item; a `product` gets a ready cut-out, so it can be corrected. */
type SeedItem = { name: string; category: string; kind?: 'swatch' | 'product' };

export const seedEditorDesign = async (
  ownerEmail: string,
  items: readonly SeedItem[] = []
) => {
  const designId = crypto.randomUUID();
  const key = `e2e-fixtures/editor/${designId}.png`;
  const storage = new FilesystemObjectStorage({
    directory: await resolveE2EStorageDirectory(),
  });
  const uploaded = await storage.putObject({
    objectKey: key,
    body: await readFile('public/web-app-manifest-512x512.png'),
    contentType: 'image/png',
  });
  if (uploaded.isError()) throw uploaded.getError();

  const imageId = crypto.randomUUID();
  const db = new Client({ connectionString: resolveE2EDatabase().databaseUrl });
  await db.connect();
  try {
    const inserted = await db.query(
      `WITH seeded_design AS (
        INSERT INTO design (id, "ownerId", "baseImageId", name)
        SELECT $1, id, $2, $3 FROM "user" WHERE email = $4
        RETURNING id
      )
      INSERT INTO image (
        id, "designId", kind, "originalKey", "originalContentType",
        "originalWidth", "originalHeight", "workingKey", "workingWidth", "workingHeight"
      ) SELECT $2, id, 'base', $5, 'image/png', 512, 512, $5, 512, 512 FROM seeded_design`,
      [designId, imageId, 'Editor fixture', ownerEmail, key]
    );
    if (inserted.rowCount !== 1)
      throw new Error('Editor fixture owner is missing');
    for (const { name, category, kind = 'swatch' } of items) {
      const product = kind === 'product';
      await db.query(
        `WITH seeded_item AS (
          INSERT INTO item (id, "designId", kind, name, category, "currentVersionId")
          VALUES ($1, $2, $7, $3, $4, $5)
          RETURNING id, "currentVersionId"
        )
        INSERT INTO item_version (
          id, "itemId", number, "photoKey", "photoContentType", "photoWidth", "photoHeight",
          "cutoutKey", "cutoutStatus"
        ) SELECT "currentVersionId", id, 1, $6, 'image/png', 512, 512, $8, $9 FROM seeded_item`,
        [
          crypto.randomUUID(),
          designId,
          name,
          category,
          crypto.randomUUID(),
          key,
          kind,
          product ? key : null,
          product ? 'ready' : 'not_needed',
        ]
      );
    }
  } finally {
    await db.end();
  }
  return designId;
};

export const readCurrentItemVersions = async (designId: string) => {
  const db = new Client({ connectionString: resolveE2EDatabase().databaseUrl });
  await db.connect();
  try {
    const { rows } = await db.query<{ id: string; number: number }>(
      `SELECT item.id, item_version.number
       FROM item JOIN item_version ON item."currentVersionId" = item_version.id
       WHERE item."designId" = $1 AND item."removedAt" IS NULL`,
      [designId]
    );
    return rows;
  } finally {
    await db.end();
  }
};

export const readBrushMasks = async (designId: string) => {
  const db = new Client({ connectionString: resolveE2EDatabase().databaseUrl });
  await db.connect();
  try {
    const { rows } = await db.query<{ id: string; maskKey: string }>(
      `select id, "maskKey" from region where "designId" = $1 and source = 'brush'`,
      [designId]
    );
    const storage = new FilesystemObjectStorage({
      directory: await resolveE2EStorageDirectory(),
    });
    return await Promise.all(
      rows.map(async (row) => {
        const object = await storage.getObjectBytes(row.maskKey);
        if (object.isError()) throw object.getError();
        const stored = object.get();
        if (stored.type !== 'object_found')
          throw new Error('Brush mask is missing');
        return { ...row, bytes: stored.bytes };
      })
    );
  } finally {
    await db.end();
  }
};
