import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { observeQueryOperation } from '@/platform/lib/tanstack-query/observability';
import {
  createAppQueryClient,
  shouldRetryQuery,
} from '@/platform/lib/tanstack-query/query-client';

import {
  createNoOpTelemetry,
  setTelemetry,
  type TelemetryAdapter,
} from '@/platform/telemetry';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';
import { deriveOperationMetadataFromKey } from '@/platform/telemetry/metadata';

afterEach(() => {
  setTelemetry(createNoOpTelemetry());
});

describe('createAppQueryClient', () => {
  it('sets bounded query and mutation defaults', () => {
    const client = createAppQueryClient();
    const queryDefaults = client.getDefaultOptions().queries;
    const mutationDefaults = client.getDefaultOptions().mutations;

    expect(queryDefaults?.gcTime).toBe(5 * 60_000);
    expect(queryDefaults?.staleTime).toBe(60_000);
    expect(queryDefaults?.retry).toBe(shouldRetryQuery);
    expect(mutationDefaults?.retry).toBe(0);
  });

  it('records query and mutation cache telemetry callbacks', async () => {
    const telemetry: TelemetryAdapter = {
      ...createNoOpTelemetry(),
      recordMetric: vi.fn(),
    };
    setTelemetry(telemetry);
    const client = createAppQueryClient();

    await client.fetchQuery({
      queryFn: async () => 'ok',
      queryKey: ['design', 'v1', 'getAll'] as const,
    });
    const mutation = client.getMutationCache().build(client, {
      mutationFn: async () => 'ok',
      mutationKey: ['design', 'v1', 'create'] as const,
    });
    await mutation.execute(undefined);

    expect(telemetry.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          'operation.name': 'design.getAll',
          status: 'success',
        }),
        name: 'app.query.cache.event',
      })
    );
    expect(telemetry.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          'operation.name': 'design.create',
          status: 'success',
        }),
        name: 'app.query.cache.event',
      })
    );
  });

  it('uses the same telemetry key for independent query attempts', async () => {
    const recordMetric = vi.fn();
    setTelemetry({ ...createNoOpTelemetry(), recordMetric });
    const client = createAppQueryClient();
    const key = [
      'rendering',
      'v1',
      { scopeKey: 'owner' },
      'draft',
      { imageId: 'image' },
    ];
    const expected = deriveOperationMetadataFromKey(key, 'query').attributes;
    const failure = { status: 401 };

    await client.fetchQuery({
      queryKey: [...key, { reloadAttempt: 'first' }],
      queryFn: async () => 'loaded',
      meta: { telemetryQueryKey: key },
    });
    await expect(
      client.fetchQuery({
        queryKey: [...key, { reloadAttempt: 'second' }],
        queryFn: async () => {
          throw failure;
        },
        meta: { telemetryQueryKey: key },
      })
    ).rejects.toBe(failure);

    expect(recordMetric.mock.calls).toEqual([
      [
        {
          attributes: { ...expected, status: 'success' },
          name: 'app.query.cache.event',
          type: 'counter',
          value: 1,
        },
      ],
      [
        {
          attributes: { ...expected, status: 'error' },
          name: 'app.query.cache.event',
          type: 'counter',
          value: 1,
        },
      ],
    ]);
  });

  it('preserves query results and errors when metrics and logging throw', async () => {
    const telemetryFailure = new Error('Telemetry unavailable');
    const recordMetric = vi.fn(() => {
      throw telemetryFailure;
    });
    setTelemetry({ ...createNoOpTelemetry(), recordMetric });
    const logSuccess = vi
      .spyOn(frontendLogger, 'debug')
      .mockImplementation(() => {
        throw telemetryFailure;
      });
    const logError = vi
      .spyOn(frontendLogger, 'error')
      .mockImplementation(() => {
        throw telemetryFailure;
      });
    onTestFinished(() => {
      logSuccess.mockRestore();
      logError.mockRestore();
    });
    const onError = vi.fn();
    const client = createAppQueryClient({ onError });
    const successKey = ['rendering', 'v1', 'draft', { reloadAttempt: 1 }];
    const failureKey = ['rendering', 'v1', 'draft', { reloadAttempt: 2 }];
    const success = vi.fn(async () => 'loaded');
    const requestFailure = { status: 401 };

    await expect(
      client.fetchQuery({
        queryKey: successKey,
        queryFn: () => observeQueryOperation(successKey, 'query', success),
      })
    ).resolves.toBe('loaded');
    expect(client.getQueryState(successKey)?.status).toBe('success');
    expect(success).toHaveBeenCalledOnce();
    expect(logSuccess).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();

    await expect(
      client.fetchQuery({
        queryKey: failureKey,
        queryFn: () =>
          observeQueryOperation(failureKey, 'query', async () => {
            throw requestFailure;
          }),
      })
    ).rejects.toBe(requestFailure);
    expect(logError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(requestFailure);
    expect(recordMetric).toHaveBeenCalledTimes(4);
  });

  it('preserves a query when the key can be serialized but telemetry cannot inspect it', async () => {
    const key = [
      'rendering',
      'v1',
      'draft',
      {
        toJSON: () => 'serializable-key',
        get unreadable(): never {
          throw new Error('Metadata unavailable');
        },
      },
    ] as const;
    const recordMetric = vi.fn();
    const telemetry = { ...createNoOpTelemetry(), recordMetric };
    const startSpan = vi.spyOn(telemetry, 'startSpan');
    onTestFinished(() => startSpan.mockRestore());
    setTelemetry(telemetry);
    const request = vi.fn(async () => 'loaded');
    const client = createAppQueryClient();

    await expect(
      client.fetchQuery({
        queryKey: key,
        queryFn: () => observeQueryOperation(key, 'query', request),
      })
    ).resolves.toBe('loaded');

    expect(request).toHaveBeenCalledOnce();
    expect(client.getQueryState(key)?.status).toBe('success');
    expect(startSpan).not.toHaveBeenCalled();
    expect(recordMetric).not.toHaveBeenCalled();
  });

  it.each(['query', 'mutation'] as const)(
    'reports a %s error even when telemetry cannot inspect its key',
    async (operationType) => {
      const key = [
        {
          toJSON: () => 'serializable-key',
          get unreadable(): never {
            throw new Error('Metadata unavailable');
          },
        },
      ];
      const recordMetric = vi.fn();
      setTelemetry({ ...createNoOpTelemetry(), recordMetric });
      const logError = vi
        .spyOn(frontendLogger, 'error')
        .mockImplementation(() => {});
      onTestFinished(() => logError.mockRestore());
      const onError = vi.fn();
      const client = createAppQueryClient({ onError });
      const failure = { status: 401 };
      const fail = async () => {
        throw failure;
      };
      const request =
        operationType === 'query'
          ? client.fetchQuery({ queryKey: key, queryFn: fail })
          : client
              .getMutationCache()
              .build(client, {
                mutationKey: key,
                mutationFn: fail,
              })
              .execute(undefined);

      await expect(request).rejects.toBe(failure);
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        `query.${operationType}.error`,
        {
          details: {
            operationName: `${operationType}.anonymous`,
            operationType,
            status: 'error',
          },
          error: failure,
        }
      );
      expect(recordMetric).toHaveBeenCalledExactlyOnceWith({
        attributes: {
          ...deriveOperationMetadataFromKey([], operationType).attributes,
          status: 'error',
        },
        name: 'app.query.cache.event',
        type: 'counter',
        value: 1,
      });
    }
  );

  it.each([
    'before the operation',
    'after invoking it',
    'after settlement',
  ] as const)(
    'preserves an asynchronous mutation outcome when tracing fails %s',
    async (stage) => {
      const tracingError = new Error('Tracing failed');
      setTelemetry({
        ...createNoOpTelemetry(),
        startSpan: (_options, fn) => {
          if (stage === 'before the operation') throw tracingError;
          const result = fn();
          if (stage === 'after invoking it') throw tracingError;
          const failTracing = () => {
            throw tracingError;
          };
          return Promise.resolve(result).then(
            failTracing,
            failTracing
          ) as typeof result;
        },
      });
      const client = createAppQueryClient();
      const completed = { renderIds: ['render'] };
      const mutationError = new Error('Render unavailable');
      const succeed = vi.fn(async () => completed);
      const fail = vi.fn(async () => {
        throw mutationError;
      });
      const mutationKey = ['rendering', 'v1', 'submit'];
      const success = client.getMutationCache().build(client, {
        mutationKey,
        mutationFn: () =>
          observeQueryOperation(mutationKey, 'mutation', succeed),
      });
      const failure = client.getMutationCache().build(client, {
        mutationKey,
        mutationFn: () => observeQueryOperation(mutationKey, 'mutation', fail),
      });

      await expect(success.execute(undefined)).resolves.toBe(completed);
      await expect(failure.execute(undefined)).rejects.toBe(mutationError);
      expect(succeed).toHaveBeenCalledOnce();
      expect(fail).toHaveBeenCalledOnce();
    }
  );

  it('preserves synchronous outcomes without calling the operation again', () => {
    const tracingError = new Error('Tracing failed');
    setTelemetry({
      ...createNoOpTelemetry(),
      startSpan: (_options, fn) => {
        try {
          fn();
        } catch {
          // Simulate a tracing error that masks the original error.
        }
        throw tracingError;
      },
    });
    const queryKey = ['rendering', 'v1', 'draft'];
    const saved = { revision: 2 };
    const requestError = new Error('Draft unavailable');
    const succeed = vi.fn(() => saved);
    const fail = vi.fn(() => {
      throw requestError;
    });

    expect(observeQueryOperation(queryKey, 'query', succeed)).toBe(saved);
    expect(() => observeQueryOperation(queryKey, 'query', fail)).toThrow(
      requestError
    );
    expect(succeed).toHaveBeenCalledOnce();
    expect(fail).toHaveBeenCalledOnce();
  });

  it('keeps broad cache operations compatible with versioned query keys', async () => {
    const client = createAppQueryClient();
    const userListKey = [
      'user',
      'v1',
      { scopeKey: 'scope-a' },
      'getAll',
    ] as const;
    const userDetailKey = [
      'user',
      'v1',
      { scopeKey: 'scope-a' },
      'getById',
      { id: 'user-1' },
    ] as const;
    const designListKey = [
      'design',
      'v1',
      { scopeKey: 'scope-a' },
      'getAll',
    ] as const;

    client.setQueryData(userListKey, ['user-list']);
    client.setQueryData(userDetailKey, { id: 'user-1' });
    client.setQueryData(designListKey, ['design-list']);

    await client.invalidateQueries({ queryKey: ['user'] });

    expect(
      client.getQueryCache().find({ queryKey: userListKey })?.state
        .isInvalidated
    ).toBe(true);
    expect(
      client.getQueryCache().find({ queryKey: userDetailKey })?.state
        .isInvalidated
    ).toBe(true);
    expect(
      client.getQueryCache().find({ queryKey: designListKey })?.state
        .isInvalidated
    ).toBe(false);

    client.removeQueries({ queryKey: ['user'] });

    expect(client.getQueryData(userListKey)).toBeUndefined();
    expect(client.getQueryData(userDetailKey)).toBeUndefined();
    expect(client.getQueryData(designListKey)).toEqual(['design-list']);
  });
});

describe('shouldRetryQuery', () => {
  it('does not retry client errors', () => {
    expect(shouldRetryQuery(0, { status: 400 })).toBe(false);
    expect(shouldRetryQuery(0, { status: 401 })).toBe(false);
    expect(shouldRetryQuery(0, { status: 403 })).toBe(false);
    expect(shouldRetryQuery(0, { status: 404 })).toBe(false);
    expect(shouldRetryQuery(0, { status: 499 })).toBe(false);
  });

  it('retries transient and network failures only up to the configured bound', () => {
    expect(shouldRetryQuery(0, { status: 500 })).toBe(true);
    expect(shouldRetryQuery(1, new Error('network'))).toBe(true);
    expect(shouldRetryQuery(2, { status: 500 })).toBe(false);
    expect(shouldRetryQuery(2, new Error('network'))).toBe(false);
  });

  it('retries errors without numeric HTTP status', () => {
    expect(shouldRetryQuery(0, new Error('network failure'))).toBe(true);
    expect(shouldRetryQuery(0, { message: 'error' })).toBe(true);
    expect(shouldRetryQuery(0, null)).toBe(true);
    expect(shouldRetryQuery(0, undefined)).toBe(true);
    expect(shouldRetryQuery(0, { status: 'not-a-number' })).toBe(true);
  });
});
