import { queryOptions, replaceEqualDeep } from '@tanstack/react-query';

import {
  scopedEntityQueryOptions,
  scopedListQueryOptions,
  type ScopedQueryInput,
  serverMutationOptions,
} from '@/platform/lib/tanstack-query/scoped-query-options';
import type { ServerFunctionFacade } from '@/platform/lib/tanstack-start/server-function-types';

import type { ImageId, RenderId, ScopeKey } from '@/modules/kernel/domain/ids';

import type { EditSet } from '../domain/edit-set';
import type { Draft } from '../domain/render';
import type { RenderingServerFunctions } from '../server';

export type RenderingQueryFacade =
  ServerFunctionFacade<RenderingServerFunctions>;

export const createRenderingQueries = <TFacade extends RenderingQueryFacade>(
  facade: TFacade
) => {
  const all = () => ['rendering', 'v1'] as const;
  const draftBaseKey = (scopeKey: ScopeKey) =>
    [...all(), { scopeKey }, 'draft'] as const;
  const draft = (input: { imageId: ImageId } & ScopedQueryInput<ScopeKey>) => ({
    ...scopedEntityQueryOptions({
      baseKey: draftBaseKey,
      input,
      queryFn: (data) => facade.renderDraftGet({ data }),
    }),
    structuralSharing: (previous: unknown, next: unknown) => {
      const cached = previous as Draft | undefined;
      const latest = next as Draft;
      return cached && cached.revision > latest.revision
        ? cached
        : replaceEqualDeep(cached, latest);
    },
  });
  return {
    all,
    source: (input: { imageId: ImageId } & ScopedQueryInput<ScopeKey>) => ({
      ...scopedEntityQueryOptions({
        baseKey: (scopeKey: ScopeKey) =>
          [...all(), { scopeKey }, 'source'] as const,
        input,
        queryFn: (data) => facade.renderSourceGet({ data }),
      }),
      // Signed URLs last an hour; refresh well before that.
      staleTime: 20 * 60 * 1000,
    }),
    draft,
    draftReload: (input: { imageId: ImageId } & ScopedQueryInput<ScopeKey>) => {
      const canonical = draft(input);
      const attempt = {
        imageId: input.imageId,
        reloadAttempt: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      };
      return queryOptions({
        ...canonical,
        // Recovery needs a fresh read even while an earlier request is pending.
        queryKey: [...draftBaseKey(input.scopeKey), attempt] as const,
        meta: { telemetryQueryKey: canonical.queryKey },
        networkMode: 'always',
        staleTime: 0,
        gcTime: 0,
      });
    },
    renders: (input: { imageId: ImageId } & ScopedQueryInput<ScopeKey>) =>
      scopedEntityQueryOptions({
        baseKey: (scopeKey: ScopeKey) =>
          [...all(), { scopeKey }, 'renders'] as const,
        input,
        queryFn: (data) => facade.rendersGet({ data }),
      }),
    /** Read-only preview of which models will run (POST: edit sets are large). */
    plan: (
      input: {
        imageId: ImageId;
        editSet: EditSet;
        draftLoadVersion: number;
      } & ScopedQueryInput<ScopeKey>
    ) =>
      scopedEntityQueryOptions({
        baseKey: (scopeKey: ScopeKey) =>
          [...all(), { scopeKey }, 'plan'] as const,
        input,
        queryFn: ({ imageId, editSet }) =>
          facade.renderPlanPreview({ data: { imageId, editSet } }),
      }),
    render: (input: { renderId: RenderId } & ScopedQueryInput<ScopeKey>) => ({
      ...scopedEntityQueryOptions({
        baseKey: (scopeKey: ScopeKey) =>
          [...all(), { scopeKey }, 'render'] as const,
        input,
        queryFn: (data) => facade.renderGet({ data }),
      }),
      staleTime: 20 * 60 * 1000,
    }),
    scorecard: (input: ScopedQueryInput<ScopeKey>) =>
      scopedListQueryOptions({
        baseKey: (scopeKey: ScopeKey) =>
          [...all(), { scopeKey }, 'scorecard'] as const,
        input,
        queryFn: () => facade.renderScorecardGet(),
      }),
    draftFromOriginal: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'draftFromOriginal'],
        mutationFn: facade.renderDraftFromOriginal,
      }),
    saveDraft: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'saveDraft'],
        mutationFn: facade.renderDraftSave,
      }),
    submit: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'submit'],
        mutationFn: facade.renderSubmit,
      }),
    submitBatch: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'submitBatch'],
        mutationFn: facade.renderSubmitBatch,
      }),
    retry: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'retry'],
        mutationFn: facade.renderResultRetry,
      }),
    prefer: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'prefer'],
        mutationFn: facade.renderResultPrefer,
      }),
    nameScheme: () =>
      serverMutationOptions({
        mutationKey: [...all(), 'nameScheme'],
        mutationFn: facade.renderResultNameScheme,
      }),
  };
};
