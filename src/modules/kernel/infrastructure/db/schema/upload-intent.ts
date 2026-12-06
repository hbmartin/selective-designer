import { sql, type SQLWrapper } from 'drizzle-orm';
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { createdAtColumn } from './common';
import {
  REGION_MASK_FILENAME_PATTERN,
  REGION_MASK_STAGING_PREFIX,
} from '../../../domain/upload-policy';

export const managedRegionMaskIntent = (columns: {
  purpose: SQLWrapper;
  objectKey: SQLWrapper;
}) =>
  // PostgreSQL must be able to match the index predicate in generic plans.
  sql<boolean>`${columns.purpose} = ${'region_mask'} AND ${columns.objectKey} ~ ${`^${REGION_MASK_STAGING_PREFIX}${REGION_MASK_FILENAME_PATTERN}$`}`.inlineParams();

/**
 * A presigned upload issued to one user for one purpose. Registering the
 * uploaded object consumes the intent exactly once, so a caller can only
 * attach objects it was actually issued. Durable across serverless instances.
 */
export const uploadIntent = pgTable(
  'upload_intent',
  {
    objectKey: text('objectKey').primaryKey(),
    // Kernel cannot reference the auth-owned user table; intents expire anyway.
    userId: text('userId').notNull(),
    purpose: text('purpose').notNull(),
    contentType: text('contentType').notNull(),
    createdAt: createdAtColumn(),
    expiresAt: timestamp('expiresAt', { precision: 3, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumedAt', { precision: 3, mode: 'date' }),
  },
  (table) => [
    index('upload_intent_user_idx').on(table.userId),
    index('upload_intent_expires_at_idx').on(table.expiresAt),
    index('upload_intent_managed_region_expiry_idx')
      .on(table.expiresAt, table.objectKey)
      .where(managedRegionMaskIntent(table)),
  ]
);
