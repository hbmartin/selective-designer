import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { design, image } from '@/modules/design/infrastructure/drizzle/schema';
import {
  createdAtColumn,
  idColumn,
} from '@/modules/kernel/infrastructure/db/schema/common';

import type {
  DetectionPhase,
  DetectionProgress,
} from '../../application/ports/ports';

export const region = pgTable(
  'region',
  {
    id: idColumn(),
    createdAt: createdAtColumn(),
    designId: text('designId')
      .notNull()
      .references(() => design.id, { onDelete: 'cascade' }),
    imageId: text('imageId')
      .notNull()
      .references(() => image.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    label: text('label').notNull(),
    maskKey: text('maskKey').notNull(),
    box: jsonb('box')
      .$type<{ x: number; y: number; width: number; height: number }>()
      .notNull(),
    score: real('score'),
    isSuggestion: boolean('isSuggestion').default(false).notNull(),
    carriedFromRegionId: text('carriedFromRegionId'),
  },
  (table) => [
    index('region_image_idx').on(table.imageId, table.source),
    // Deleting a design cascades here by designId.
    index('region_design_idx').on(table.designId),
    index('region_mask_key_idx').on(table.maskKey),
  ]
);

/**
 * The selection and owner metadata needed to publish and replay within a grant.
 */
export const manualMaskReservation = pgTable('manual_mask_reservation', {
  uploadKey: text('uploadKey').primaryKey(),
  userId: text('userId').notNull(),
  imageId: text('imageId').notNull(),
  source: text('source').$type<'brush' | 'lasso'>().notNull(),
  label: text('label').notNull(),
  box: jsonb('box')
    .$type<{ x: number; y: number; width: number; height: number }>()
    .notNull(),
  finalKey: text('finalKey').notNull().unique(),
  sha256: text('sha256').notNull(),
  byteLength: integer('byteLength').notNull(),
  expiresAt: timestamp('expiresAt', { precision: 3, mode: 'date' }).notNull(),
  state: text('state').$type<'reserved' | 'published' | 'retired'>().notNull(),
});

/** The keys still needed after an upload intent and its reservation expire. */
export const manualMaskCleanupRecord = pgTable(
  'manual_mask_cleanup_record',
  {
    uploadKey: text('uploadKey').primaryKey(),
    expiresAt: timestamp('expiresAt', { precision: 3, mode: 'date' }).notNull(),
    finalKey: text('finalKey').unique(),
    state: text('state').$type<'staged' | 'published' | 'retired'>().notNull(),
  },
  (table) => [
    check(
      'manual_mask_cleanup_record_state',
      sql`(${table.state} = 'staged' AND ${table.finalKey} IS NULL) OR (${table.state} IN ('published', 'retired') AND ${table.finalKey} IS NOT NULL)`
    ),
  ]
);

export type RegionRow = typeof region.$inferSelect;

/** Durable detection state, retained until its image is deleted. */
export const activeDetection = pgTable('active_detection', {
  imageId: text('imageId')
    .primaryKey()
    .references(() => image.id, { onDelete: 'cascade' }),
  // Null identifies leases acquired before run IDs were introduced.
  runId: text('runId'),
  imageWriteId: text('imageWriteId').unique(),
  completedAt: timestamp('completedAt', { precision: 3, mode: 'date' }),
  phase: text('phase').$type<DetectionPhase>(),
  workerId: text('workerId'),
  failed: boolean('failed').default(false).notNull(),
  progress: jsonb('progress').$type<DetectionProgress>(),
  expiresAt: timestamp('expiresAt', { precision: 3, mode: 'date' }).notNull(),
});
