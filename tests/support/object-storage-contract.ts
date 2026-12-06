import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ObjectStoragePort } from '@/modules/kernel';

import { okValue } from './result';

export type ObjectStorageContractSubject = {
  storage: ObjectStoragePort;
  /**
   * Fetch a URL the store signed. Leave it out for a store whose URLs cannot be
   * fetched (the in-memory fake); the signed-URL cases are then skipped.
   */
  fetchSigned?: (url: string) => Promise<Response>;
  cleanup?: () => Promise<void>;
};

const png = (...bytes: number[]) => Uint8Array.of(0x89, 0x50, ...bytes);

/**
 * Behaviour every {@link ObjectStoragePort} adapter must share. Run it against
 * each adapter so the local filesystem store cannot drift from the real bucket.
 */
export const describeObjectStorageContract = (
  name: string,
  create: () => Promise<ObjectStorageContractSubject>
) => {
  describe(`object storage contract: ${name}`, () => {
    let subject: ObjectStorageContractSubject;
    const prefix = `contract-tests/${randomUUID()}`;
    const used: string[] = [];
    const key = (suffix: string) => {
      const objectKey = `${prefix}/${suffix}`;
      used.push(objectKey);
      return objectKey;
    };

    beforeAll(async () => {
      subject = await create();
    });

    afterAll(async () => {
      await Promise.all(
        used.map((objectKey) => subject.storage.deleteObject(objectKey))
      );
      await subject.cleanup?.();
    });

    it('pages keys for an exact prefix and bounds object reads', async () => {
      const first = key('listing/first.png');
      const second = key('listing/second.png');
      const other = key('listing-sibling/other.png');
      const body = png(1, 2, 3);
      await Promise.all(
        [first, second, other].map(async (objectKey) =>
          okValue(
            await subject.storage.putObject({
              objectKey,
              body,
              contentType: 'image/png',
            })
          )
        )
      );
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = okValue(
          await subject.storage.listObjectKeys({
            prefix: `${prefix}/listing/`,
            cursor,
            limit: 1,
          })
        );
        expect(page.keys.length).toBeLessThanOrEqual(1);
        expect(!page.nextCursor || page.nextCursor !== cursor).toBe(true);
        found.push(...page.keys);
        cursor = page.nextCursor;
      } while (cursor);
      expect(found.sort()).toEqual([first, second]);
      expect((await subject.storage.getObjectBytes(first, 1)).isError()).toBe(
        true
      );
      expect(
        okValue(await subject.storage.getObjectBytes(first, body.byteLength))
      ).toMatchObject({ type: 'object_found', bytes: body });
    });

    it('reports a missing object as not found', async () => {
      const objectKey = key('missing.png');
      expect(
        okValue(await subject.storage.getObjectMetadata(objectKey))
      ).toEqual({ type: 'object_not_found' });
      expect(okValue(await subject.storage.getObjectBytes(objectKey))).toEqual({
        type: 'object_not_found',
      });
    });

    it('stores an object and reads back its bytes, type and length', async () => {
      const objectKey = key('stored.png');
      const body = png(1, 2, 3);
      expect(
        okValue(
          await subject.storage.putObject({
            objectKey,
            body,
            contentType: 'image/png',
          })
        )
      ).toEqual({ type: 'object_stored', objectKey });

      expect(
        okValue(await subject.storage.getObjectMetadata(objectKey))
      ).toEqual({
        type: 'object_found',
        contentType: 'image/png',
        byteLength: 5,
      });
      const read = okValue(await subject.storage.getObjectBytes(objectKey));
      expect(read.type).toBe('object_found');
      if (read.type !== 'object_found') return;
      expect(Array.from(read.bytes)).toEqual(Array.from(body));
      expect(read.contentType).toBe('image/png');
    });

    it('replaces an object on a second put', async () => {
      const objectKey = key('replaced.png');
      await subject.storage.putObject({
        objectKey,
        body: png(1),
        contentType: 'image/png',
      });
      await subject.storage.putObject({
        objectKey,
        body: png(2, 2),
        contentType: 'image/webp',
      });
      expect(
        okValue(await subject.storage.getObjectMetadata(objectKey))
      ).toEqual({
        type: 'object_found',
        contentType: 'image/webp',
        byteLength: 4,
      });
    });

    it('lets exactly one concurrent create win and never changes the winner', async () => {
      const objectKey = key('created.png');
      const bodies = [png(1), png(2), png(3)];
      const outcomes = await Promise.all(
        bodies.map(async (body) =>
          okValue(
            await subject.storage.createObject({
              objectKey,
              body,
              contentType: 'image/png',
            })
          )
        )
      );
      expect(outcomes.map((outcome) => outcome.type).sort()).toEqual([
        'object_already_exists',
        'object_already_exists',
        'object_created',
      ]);
      const winner = bodies[
        outcomes.findIndex((outcome) => outcome.type === 'object_created')
      ] as Uint8Array;

      expect(
        okValue(
          await subject.storage.createObject({
            objectKey,
            body: png(9, 9, 9),
            contentType: 'image/webp',
          })
        )
      ).toEqual({ type: 'object_already_exists' });
      const read = okValue(await subject.storage.getObjectBytes(objectKey));
      expect(read.type).toBe('object_found');
      if (read.type !== 'object_found') return;
      expect(Array.from(read.bytes)).toEqual(Array.from(winner));
      expect(read.contentType).toBe('image/png');
    });

    it('deletes an object, and deleting again still succeeds', async () => {
      const objectKey = key('deleted.png');
      await subject.storage.putObject({
        objectKey,
        body: png(1),
        contentType: 'image/png',
      });
      expect(okValue(await subject.storage.deleteObject(objectKey))).toEqual({
        type: 'object_deleted',
      });
      expect(
        okValue(await subject.storage.getObjectMetadata(objectKey))
      ).toEqual({ type: 'object_not_found' });
      expect(okValue(await subject.storage.deleteObject(objectKey))).toEqual({
        type: 'object_deleted',
      });
    });

    it.each(['http://provider.test/result.png', 'not a url'])(
      'refuses to copy from %s and writes nothing',
      async (sourceUrl) => {
        const objectKey = key('copied.png');
        const input = {
          sourceUrl,
          objectKey,
          acceptedContentTypes: ['image/png'],
          maxBytes: 1024,
        };
        const rejected = {
          type: 'copy_source_rejected',
          reason: 'insecure_url',
        };
        expect(okValue(await subject.storage.copyFromUrl(input))).toEqual(
          rejected
        );
        expect(
          okValue(await subject.storage.copyNewObjectFromUrl(input))
        ).toEqual(rejected);
        expect(
          okValue(await subject.storage.getObjectMetadata(objectKey))
        ).toEqual({ type: 'object_not_found' });
      }
    );

    it('signs a read URL that returns the stored bytes', async (context) => {
      if (!subject.fetchSigned) return context.skip();
      const objectKey = key('signed.png');
      const body = png(4, 5, 6);
      await subject.storage.putObject({
        objectKey,
        body,
        contentType: 'image/png',
      });
      const signed = okValue(
        await subject.storage.createSignedReadUrl({
          objectKey,
          expiresInSeconds: 60,
        })
      );
      expect(new URL(signed.url).protocol).toMatch(/^https?:$/u);

      const response = await subject.fetchSigned(signed.url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
        Array.from(body)
      );
    });

    it('signs a download URL with a safe attachment filename', async (context) => {
      if (!subject.fetchSigned) return context.skip();
      const objectKey = key('download.png');
      await subject.storage.putObject({
        objectKey,
        body: png(7),
        contentType: 'image/png',
      });
      const signed = okValue(
        await subject.storage.createSignedReadUrl({
          objectKey,
          expiresInSeconds: 60,
          attachmentFileName: 'Kitchen "final" / v2.png',
        })
      );
      const response = await subject.fetchSigned(signed.url);
      expect(response.status).toBe(200);
      await response.body?.cancel();
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="Kitchen-final-v2.png"'
      );
    });

    it('answers a signed URL for a missing object with 404', async (context) => {
      if (!subject.fetchSigned) return context.skip();
      const signed = okValue(
        await subject.storage.createSignedReadUrl({
          objectKey: key('never-stored.png'),
          expiresInSeconds: 60,
        })
      );
      const response = await subject.fetchSigned(signed.url);
      await response.body?.cancel();
      expect(response.status).toBe(404);
    });
  });
};
