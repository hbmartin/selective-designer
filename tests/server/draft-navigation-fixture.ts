import { readFile } from 'node:fs/promises';

import { Client } from 'pg';

import { BetterUploadObjectStorage } from '@/modules/kernel/backend';
import { getStorageConfig } from '@/modules/kernel/infrastructure/config/storage';
import { isLocalhostUrl } from '@/platform/env/url-security';

import { resolveE2EDatabase } from './e2e-database-config';

export const seedDraftNavigationDesign = async (ownerEmail: string) => {
  const { host } = getStorageConfig();
  if (!isLocalhostUrl(host.includes('://') ? host : `http://${host}`)) {
    throw new Error(
      'The draft navigation fixture requires loopback object storage'
    );
  }
  const key = 'e2e-fixtures/draft-navigation.png';
  const storage = new BetterUploadObjectStorage();
  const uploaded = await storage.putObject({
    objectKey: key,
    body: await readFile('public/web-app-manifest-512x512.png'),
    contentType: 'image/png',
  });
  if (uploaded.isError()) throw uploaded.getError();

  const designId = crypto.randomUUID();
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
      [designId, imageId, 'Draft navigation', ownerEmail, key]
    );
    if (inserted.rowCount !== 1)
      throw new Error('Draft navigation fixture owner is missing');
  } finally {
    await db.end();
  }
  return designId;
};
