import { Result } from '@bloodyowl/boxed';

import type {
  ObjectCopyInput,
  ObjectCopyOutcome,
} from '@/modules/kernel/application/ports/object-storage';
import type { ApplicationResult } from '@/modules/kernel/application/result';
import { AppError } from '@/modules/kernel/domain/errors/app-error';
import { ObjectCopySourceError } from '@/modules/kernel/domain/errors/object-copy-source-error';
import { isExcessiveRetryDelay } from '@/modules/kernel/domain/errors/retry-policy';

import {
  discardResponseBody,
  hasOversizedResponseBody,
  readLimitedBody,
} from './limited-response-body';
import {
  isPermanentSourceFailure,
  sourceRetryAfterMs,
} from './source-read-policy';

/** Whole-copy budget: source download, retries and the destination write. */
export const OBJECT_COPY_TIMEOUT_MS = 60_000;

const storageError = (code: string, message: string, cause?: unknown) =>
  new AppError({ code, category: 'system', status: 502, message, cause });

/**
 * Download a provider-hosted source for a copy into owned storage. Shared by
 * every storage adapter so source rules (HTTPS only, accepted types, size
 * limit, bounded retries) cannot drift between them.
 */
export async function readCopySource(input: ObjectCopyInput): Promise<
  ApplicationResult<
    | Exclude<ObjectCopyOutcome, { type: 'object_copied' }>
    | {
        type: 'copy_source_downloaded';
        bytes: Uint8Array;
        contentType: string;
      }
  >
> {
  let source: URL;
  try {
    source = new URL(input.sourceUrl);
  } catch {
    return Result.Ok({
      type: 'copy_source_rejected',
      reason: 'insecure_url',
    });
  }
  if (source.protocol !== 'https:') {
    return Result.Ok({
      type: 'copy_source_rejected',
      reason: 'insecure_url',
    });
  }

  const deadline = performance.now() + OBJECT_COPY_TIMEOUT_MS;
  let lastError: ObjectCopySourceError | undefined;
  let requestedDelay = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const remaining = deadline - performance.now();
      const backoff = Math.max(attempt === 1 ? 1_000 : 3_000, requestedDelay);
      if (remaining <= backoff) break;
      // oxlint-disable-next-line no-await-in-loop -- bounded source-only backoff.
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      Math.min(20_000, remaining)
    );
    let response: Response | undefined;
    try {
      // oxlint-disable-next-line no-await-in-loop -- retry the same URL, never the paid provider call.
      response = await fetch(source, {
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!response.ok) {
        // oxlint-disable-next-line no-await-in-loop -- release every rejected body.
        await discardResponseBody(response);
        if (
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500
        ) {
          lastError = new ObjectCopySourceError({
            reason: 'http',
            attempts: attempt + 1,
            status: response.status,
            retryAfterMs: sourceRetryAfterMs(response),
            cause: storageError(
              'OBJECT_COPY_SOURCE_HTTP',
              `Source HTTP ${response.status}`
            ),
          });
          requestedDelay = lastError.retryAfterMs ?? 0;
          if (isExcessiveRetryDelay(requestedDelay)) {
            return Result.Error(
              new ObjectCopySourceError({
                reason: 'http',
                attempts: attempt + 1,
                status: response.status,
                retryable: false,
                cause: lastError,
              })
            );
          }
          continue;
        }
        return Result.Ok({
          type: 'copy_source_unavailable',
          status: response.status,
        });
      }
      const contentType = (response.headers.get('content-type') ?? '')
        .split(';')[0]
        ?.trim()
        .toLowerCase();
      if (
        !contentType ||
        !input.acceptedContentTypes
          .map((type) => type.toLowerCase())
          .includes(contentType)
      ) {
        // oxlint-disable-next-line no-await-in-loop -- discard unused source.
        await discardResponseBody(response);
        return Result.Ok({
          type: 'copy_source_rejected',
          reason: 'content_type',
        });
      }
      if (hasOversizedResponseBody(response, input.maxBytes)) {
        // oxlint-disable-next-line no-await-in-loop -- discard unused source.
        await discardResponseBody(response);
        return Result.Ok({
          type: 'copy_source_rejected',
          reason: 'declared_too_large',
        });
      }
      // oxlint-disable-next-line no-await-in-loop -- bounded source reads.
      const bytes = await readLimitedBody(response, input.maxBytes);
      if (!bytes)
        return Result.Ok({
          type: 'copy_source_rejected',
          reason: 'too_large',
        });
      return Result.Ok({
        type: 'copy_source_downloaded',
        bytes,
        contentType,
      });
    } catch (cause) {
      if (response) {
        // oxlint-disable-next-line no-await-in-loop -- a failed stream must release its body.
        await discardResponseBody(response);
      }
      lastError = new ObjectCopySourceError({
        reason:
          controller.signal.aborted ||
          (cause instanceof Error && cause.name === 'AbortError')
            ? 'timeout'
            : 'network',
        attempts: attempt + 1,
        cause,
        retryable: !isPermanentSourceFailure(cause),
      });
      if (!lastError.retryable) return Result.Error(lastError);
      requestedDelay = 0;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return Result.Error(
    lastError ??
      new ObjectCopySourceError({
        reason: 'timeout',
        attempts: 0,
        cause: storageError(
          'OBJECT_COPY_SOURCE_TIMEOUT',
          'Source download budget exhausted'
        ),
      })
  );
}
