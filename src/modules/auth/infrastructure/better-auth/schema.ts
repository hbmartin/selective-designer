import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import {
  createdAtColumn,
  idColumn,
  updatedAtColumn,
} from '@/modules/kernel/infrastructure/db/schema/common';

export const userRoleEnum = pgEnum('UserRole', ['user', 'admin']);

// Better Auth owns the core auth table shape. App-owned profile fields remain
// here until they are migrated behind a provider-neutral user profile table.
export const user = pgTable(
  'user',
  {
    id: idColumn(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    emailVerified: boolean('emailVerified').notNull(),
    credentialVersion: integer('credentialVersion').notNull().default(0),
    image: text('image'),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),

    role: userRoleEnum('role').default('user').notNull(),
    banned: boolean('banned'),
    banReason: text('banReason'),
    banExpires: timestamp('banExpires', { precision: 3, mode: 'date' }),
    onboardedAt: timestamp('onboardedAt', { precision: 3, mode: 'date' }),
  },
  (table) => [
    uniqueIndex('user_email_key').on(table.email),
    check(
      'user_credential_version_nonnegative',
      sql`${table.credentialVersion} >= 0`
    ),
  ]
);

// There is no session table. Sessions live only in the session store (Redis in
// production), which is where Better Auth reads and writes them; see ADR 0010.

export const account = pgTable(
  'account',
  {
    id: idColumn(),
    accountId: text('accountId').notNull(),
    providerId: text('providerId').notNull(),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('accessToken'),
    refreshToken: text('refreshToken'),
    idToken: text('idToken'),
    accessTokenExpiresAt: timestamp('accessTokenExpiresAt', {
      precision: 3,
      mode: 'date',
    }),
    refreshTokenExpiresAt: timestamp('refreshTokenExpiresAt', {
      precision: 3,
      mode: 'date',
    }),
    scope: text('scope'),
    password: text('password'),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (table) => [
    index('account_user_id_idx').on(table.userId),
    uniqueIndex('account_provider_account_key').on(
      table.providerId,
      table.accountId
    ),
  ]
);

export const verification = pgTable(
  'verification',
  {
    id: idColumn(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expiresAt', { precision: 3, mode: 'date' }).notNull(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (table) => [
    uniqueIndex('verification_identifier_value_key').on(
      table.identifier,
      table.value
    ),
  ]
);
