import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => 'user:owner-1:user',
}));
vi.mock('@/modules/rendering/presentation/review/change-check', () => ({
  runChangeCheck: vi.fn(),
}));

import { toScopeKey, unwrapParseResult } from '@/modules/kernel/testing';
import { changeCheckQueryKey } from '@/modules/rendering/presentation/review/use-change-check';

const owner = unwrapParseResult(toScopeKey('user:owner-1:user'));
const other = unwrapParseResult(toScopeKey('user:owner-2:user'));

describe('change check cache key', () => {
  it('is not refetched when the rendering queries are invalidated', async () => {
    const queryClient = new QueryClient();
    const key = changeCheckQueryKey(owner, 'result-1');
    queryClient.setQueryData(key, { status: 'ready' });
    queryClient.setQueryData(
      ['rendering', 'v1', { scopeKey: owner }, 'render'],
      {
        id: 'render-1',
      }
    );

    // What every render mutation and each poll of a running render does.
    await queryClient.invalidateQueries({ queryKey: ['rendering', 'v1'] });

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    expect(
      queryClient.getQueryState([
        'rendering',
        'v1',
        { scopeKey: owner },
        'render',
      ])?.isInvalidated
    ).toBe(true);
  });

  it('keeps each account’s checks apart', () => {
    expect(changeCheckQueryKey(owner, 'result-1')).not.toEqual(
      changeCheckQueryKey(other, 'result-1')
    );
    expect(changeCheckQueryKey(owner, 'result-1')).not.toEqual(
      changeCheckQueryKey(owner, 'result-2')
    );
  });
});
