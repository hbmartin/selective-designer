/* oxlint-disable @tanstack/query/exhaustive-deps -- Keyed by the immutable result; signed URLs rotate per fetch and must not re-run the check. */
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { RenderId, ScopeKey } from '@/modules/kernel';

import { runChangeCheck } from './change-check';
import { renderingQueries } from '../wired-queries';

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
    queryFn: async () => {
      const check = await runChangeCheck({
        sourceUrl: input.sourceUrl ?? '',
        resultUrl: input.resultUrl ?? '',
        maskUrl: input.maskUrl,
        framingChanged: input.framingChanged,
      });
      return {
        check,
        failedInput:
          check.status === 'unavailable' && check.reason === 'image_unreadable'
            ? {
                sourceUrl: input.sourceUrl,
                resultUrl: input.resultUrl,
                maskUrl: input.maskUrl,
              }
            : undefined,
      };
    },
    enabled: Boolean(input.sourceUrl && input.resultUrl),
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  });

export const useChangeCheck = (
  input: ChangeCheckInput & { renderId: RenderId }
) => {
  const scopeKey = useCurrentScopeKey();
  const client = useQueryClient();
  const { data, refetch } = useQuery(changeCheckQuery(scopeKey, input));
  const { sourceUrl, resultUrl, maskUrl } = input;
  const failedInput = data?.failedInput;
  useEffect(() => {
    if (
      failedInput &&
      sourceUrl &&
      resultUrl &&
      (failedInput.sourceUrl !== sourceUrl ||
        failedInput.resultUrl !== resultUrl ||
        failedInput.maskUrl !== maskUrl)
    ) {
      void refetch({ cancelRefetch: false });
    }
  }, [failedInput, sourceUrl, resultUrl, maskUrl, refetch]);

  return {
    data: data?.check,
    retryAction: async (): Promise<'checked' | 'unavailable'> => {
      const render = await client.fetchQuery({
        ...renderingQueries.render({ renderId: input.renderId, scopeKey }),
        staleTime: 0,
      });
      const result = render.results.find((item) => item.id === input.resultId);
      if (!render.sourceUrl || !result?.outputUrl) return 'unavailable';
      await client.fetchQuery({
        ...changeCheckQuery(scopeKey, {
          resultId: input.resultId,
          sourceUrl: render.sourceUrl,
          resultUrl: result.outputUrl,
          maskUrl: render.editMaskUrl,
          framingChanged: result.framingChanged,
        }),
        staleTime: 0,
      });
      return 'checked';
    },
  };
};
