import { getTelemetry, type TelemetryMetricInput } from '@/platform/telemetry';
import {
  deriveOperationMetadataFromKey,
  type OperationMetadata,
} from '@/platform/telemetry/metadata';

type OperationType = 'mutation' | 'query';
type OperationResult<T> =
  | { type: 'returned'; value: T }
  | { type: 'threw'; error: unknown };

export const getQueryOperationMetadata = (
  queryKey: readonly unknown[],
  operationType: OperationType
): OperationMetadata | undefined => {
  try {
    return deriveOperationMetadataFromKey(queryKey, operationType);
  } catch {
    // A key can be usable by TanStack Query even when telemetry cannot describe it.
    return undefined;
  }
};

const recordMetric = (input: TelemetryMetricInput) => {
  try {
    getTelemetry().recordMetric(input);
  } catch {
    // Metric delivery must leave the operation's result intact.
  }
};

const isPromiseLike = <T>(value: T): value is T & Promise<Awaited<T>> =>
  value !== null &&
  value !== undefined &&
  typeof value === 'object' &&
  'then' in value &&
  typeof (value as { then?: unknown }).then === 'function';

const recordOperationMetric = (
  metadata: OperationMetadata,
  durationMs: number,
  status: 'error' | 'success'
) => {
  recordMetric({
    attributes: {
      ...metadata.attributes,
      status,
    },
    name: 'app.query.operation.duration',
    type: 'histogram',
    unit: 'ms',
    value: durationMs,
  });
};

export const observeQueryOperation = <T>(
  queryKey: readonly unknown[],
  operationType: OperationType,
  fn: () => T
): T => {
  const metadata = getQueryOperationMetadata(queryKey, operationType);
  if (!metadata) return fn();
  const start = performance.now();
  const recordDuration = (status: 'error' | 'success') =>
    recordOperationMetric(metadata, performance.now() - start, status);
  let operation: OperationResult<T> | undefined;

  const run = (): T => {
    if (!operation) {
      try {
        const result = fn();
        if (isPromiseLike(result)) {
          operation = {
            type: 'returned',
            value: Promise.resolve(result).then(
              (value) => {
                recordDuration('success');
                return value;
              },
              (error: unknown) => {
                recordDuration('error');
                throw error;
              }
            ) as T,
          };
        } else {
          operation = { type: 'returned', value: result };
          recordDuration('success');
        }
      } catch (error) {
        operation = { type: 'threw', error };
        recordDuration('error');
      }
    }
    if (operation.type === 'threw') throw operation.error;
    return operation.value;
  };

  // A span can fail after the request starts. The fallback reuses that request.
  try {
    const observed = getTelemetry().startSpan(
      {
        attributes: metadata.attributes,
        name: `${operationType}.${metadata.operationName}`,
        op: `tanstack.${operationType}`,
      },
      run
    );
    return isPromiseLike(observed)
      ? (Promise.resolve(observed).catch(run) as T)
      : observed;
  } catch {
    return run();
  }
};

export const recordQueryCacheEvent = (
  queryKey: readonly unknown[],
  operationType: OperationType,
  status: 'error' | 'success'
) => {
  const metadata = getQueryOperationMetadata(queryKey, operationType);
  if (!metadata) return;
  recordMetric({
    attributes: {
      ...metadata.attributes,
      status,
    },
    name: 'app.query.cache.event',
    type: 'counter',
    value: 1,
  });
};
