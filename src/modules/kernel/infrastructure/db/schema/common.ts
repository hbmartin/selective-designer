import { createId } from '@paralleldrive/cuid2';
import { sql } from 'drizzle-orm';
import { text, timestamp } from 'drizzle-orm/pg-core';

export const idColumn = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => createId());

/**
 * The current time as UTC wall-clock time. These columns are `timestamp
 * without time zone` and every value the app writes is UTC, so the database
 * default must be UTC too. A bare `now()` is converted using the session's
 * time zone, which is not UTC on every connection.
 */
export const utcNow = sql`(now() at time zone 'UTC')`;

export const createdAtColumn = () =>
  timestamp('createdAt', { precision: 3, mode: 'date' })
    .default(utcNow)
    .notNull();

export const updatedAtColumn = () =>
  timestamp('updatedAt', { precision: 3, mode: 'date' })
    .default(utcNow)
    .$onUpdate(() => new Date())
    .notNull();
