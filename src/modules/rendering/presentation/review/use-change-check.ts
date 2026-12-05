/* oxlint-disable @tanstack/query/exhaustive-deps -- Keyed by the immutable result; signed URLs rotate per fetch and must not re-run the check. */
import { queryOptions, useQuery } from '@tanstack/react-query';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { ScopeKey } from '@/modules/kernel';

import { runChangeCheck } from './change-check';

type ChangeCheckInput = {
  resultId: string;
  sourceUrl: string | null;
  resultUrl: string | null;
  maskUrl: string | null;
  framingChanged: boolean;
};

/**
 * Deliberately not under the `['rendering', 'v1']` prefix. Every render
 * mutation invalidates that prefix, and a result's check never changes:
 * sharing the prefix re-ran this pixel comparison for every visible result on
 * each poll and mutation. The scope keeps one account's checks from being
 * read by the next account on the same browser.
 */
export const changeCheckQueryKey = (scopeKey: ScopeKey, resultId: string) =>
  ['rendering-change-check', 'v1', { scopeKey }, resultId] as const;

/**
 * Keyed by result only: results and their sources are immutable, while the
 * signed URLs rotate on every refetch and would otherwise re-run the check.
 */
const changeCheckQuery = (scopeKey: ScopeKey, input: ChangeCheckInput) =>
  queryOptions({
    queryKey: changeCheckQueryKey(scopeKey, input.resultId),
    queryFn: () =>
      runChangeCheck({
        sourceUrl: input.sourceUrl ?? '',
        resultUrl: input.resultUrl ?? '',
        maskUrl: input.maskUrl,
        framingChanged: input.framingChanged,
      }),
    enabled: Boolean(input.sourceUrl && input.resultUrl),
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  });

/** The checker runs when a result is viewed, once per result per session. */
export const useChangeCheck = (input: ChangeCheckInput) =>
  useQuery(changeCheckQuery(useCurrentScopeKey(), input));
