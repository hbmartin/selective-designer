import { Result } from '@bloodyowl/boxed';
import { and, eq } from 'drizzle-orm';

import {
  AppError,
  toImageId,
  toObjectKey,
  toUserId,
  type TransactionRunner,
} from '@/modules/kernel';
import { createUploadIntentStore } from '@/modules/kernel/backend';
import { uploadIntent } from '@/modules/kernel/infrastructure/db/schema/upload-intent';
import type {
  DbLike,
  DbTransaction,
} from '@/modules/kernel/infrastructure/db/types';

import { createRegionRepository } from './region-repository-drizzle';
import { manualMaskReservation as reservationTable } from './schema';
import type {
  ManualMaskLookup,
  ManualMaskReservations,
  MaskCleanupEligibility,
} from '../../application/ports/manual-mask-reservations';

const maskPersistenceError = (cause: unknown) =>
  new AppError({
    code: 'MANUAL_MASK_PERSISTENCE_FAILED',
    category: 'system',
    status: 500,
    message: 'Manual mask publication state could not be saved or read',
    cause,
  });

const missing = () => Result.Ok({ type: 'reservation_missing' as const });
function lookup(row: typeof reservationTable.$inferSelect | undefined) {
  if (!row) return missing();
  const uploadKey = toObjectKey(row.uploadKey);
  const finalKey = toObjectKey(row.finalKey);
  const userId = toUserId(row.userId);
  const imageId = toImageId(row.imageId);
  if (
    uploadKey.isError() ||
    finalKey.isError() ||
    userId.isError() ||
    imageId.isError()
  )
    return Result.Error(
      maskPersistenceError('Invalid identifiers on a manual mask reservation')
    );
  return Result.Ok<ManualMaskLookup>({
    type: 'reservation_found',
    reservation: {
      ...row,
      uploadKey: uploadKey.get(),
      finalKey: finalKey.get(),
      userId: userId.get(),
      imageId: imageId.get(),
    },
  });
}

const eligibility = (type: MaskCleanupEligibility['type']) =>
  Result.Ok({ type });
const regionGrant = (key: string) =>
  and(eq(uploadIntent.objectKey, key), eq(uploadIntent.purpose, 'region_mask'));
const lockGrant = async (db: DbTransaction, key: string) => {
  const [grant] = await db
    .select()
    .from(uploadIntent)
    .where(regionGrant(key))
    .for('update');
  return grant;
};

export function createManualMaskReservations(
  database: DbLike,
  transactions: TransactionRunner<DbTransaction>
): ManualMaskReservations {
  return {
    async find(uploadKey) {
      try {
        const [row] = await database
          .select()
          .from(reservationTable)
          .where(eq(reservationTable.uploadKey, uploadKey));
        return lookup(row);
      } catch (error) {
        return Result.Error(maskPersistenceError(error));
      }
    },

    async reserve(input, now) {
      try {
        return await transactions.run(async (db) => {
          const grant = await lockGrant(db, input.uploadKey);
          if (!grant || grant.userId !== input.userId) return missing();

          const [existing] = await db
            .select()
            .from(reservationTable)
            .where(eq(reservationTable.uploadKey, input.uploadKey));
          if (existing) return lookup(existing);
          if (grant.consumedAt || grant.expiresAt <= now) return missing();

          const [row] = await db
            .insert(reservationTable)
            .values({
              ...input,
              expiresAt: grant.expiresAt,
              state: 'reserved',
            })
            .returning();
          return lookup(row);
        });
      } catch (error) {
        return Result.Error(maskPersistenceError(error));
      }
    },

    async publish(reservation, region, now) {
      try {
        return await transactions.run(async (db) => {
          const grant = await lockGrant(db, reservation.uploadKey);
          if (!grant || grant.userId !== reservation.userId) return missing();

          const [row] = await db
            .select()
            .from(reservationTable)
            .where(eq(reservationTable.uploadKey, reservation.uploadKey))
            .for('update');
          if (
            !row ||
            row.finalKey !== reservation.finalKey ||
            row.state === 'retired'
          )
            return missing();
          if (row.state === 'published')
            return Result.Ok({ type: 'mask_published' as const });

          const consumed = await createUploadIntentStore({ db }).consume({
            objectKey: reservation.uploadKey,
            purpose: 'region_mask',
            userId: reservation.userId,
            now,
          });
          if (consumed.isError()) throw consumed.getError();
          if (consumed.get().type === 'upload_intent_unowned') return missing();

          const written = await createRegionRepository({ db }).insertMany([
            region,
          ]);
          if (written.isError()) throw written.getError();
          await db
            .update(reservationTable)
            .set({ state: 'published' })
            .where(eq(reservationTable.uploadKey, reservation.uploadKey));
          return Result.Ok({ type: 'mask_published' as const });
        });
      } catch (error) {
        return Result.Error(maskPersistenceError(error));
      }
    },

    async expiredStage({ key, before }) {
      try {
        const [grant] = await database
          .select({ expiresAt: uploadIntent.expiresAt })
          .from(uploadIntent)
          .where(regionGrant(key));
        if (!grant) return eligibility('mask_unknown');
        return eligibility(
          grant.expiresAt.getTime() <= before
            ? 'mask_eligible'
            : 'mask_protected'
        );
      } catch (error) {
        return Result.Error(maskPersistenceError(error));
      }
    },

    async retire({ key, before, dryRun }) {
      try {
        return await transactions.run(async (db) => {
          const [owner] = await db
            .select({ uploadKey: reservationTable.uploadKey })
            .from(reservationTable)
            .where(eq(reservationTable.finalKey, key));
          if (!owner) return eligibility('mask_unknown');
          const grant = await lockGrant(db, owner.uploadKey);
          const [row] = await db
            .select()
            .from(reservationTable)
            .where(eq(reservationTable.finalKey, key))
            .for('update');
          if (!grant || !row || grant.userId !== row.userId)
            return eligibility('mask_unknown');
          if (
            !['reserved', 'retired'].includes(row.state) ||
            row.expiresAt.getTime() > before ||
            grant.expiresAt.getTime() > before
          )
            return eligibility('mask_protected');

          if (row.state === 'reserved' && !dryRun) {
            await db
              .update(reservationTable)
              .set({ state: 'retired' })
              .where(eq(reservationTable.uploadKey, owner.uploadKey));
          }
          return eligibility('mask_eligible');
        });
      } catch (error) {
        return Result.Error(maskPersistenceError(error));
      }
    },
  };
}
