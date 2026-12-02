import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useStore } from 'zustand';

import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import {
  type DraftSnapshot,
  type DraftStore,
  matchesDraftSnapshot,
} from './draft-store';
import type { DraftReloadFeedback, DraftReloadOutcome } from './editor-types';
import { renderingQueries } from '../wired-queries';
import type { Draft } from '../../domain/render';

const AUTOSAVE_DELAY_MS = 800;

export type DraftSubmissionSnapshot = { version: number; revision: number };
export type FlushDraftOutcome =
  | { type: 'ready'; snapshot: DraftSubmissionSnapshot }
  | { type: 'draft_changed' }
  | { type: 'conflict_reload_failed' };
export type ApplyLoadedDraft = (
  draft: Pick<Draft, 'editSet' | 'revision'>,
  origin: 'editor' | 'autosave'
) =>
  | { type: 'applied'; loadVersion: number }
  | { type: 'reload_failed' }
  | { type: 'superseded' };
type SaveDraftOutcome =
  | { type: 'settled' }
  | { type: 'conflict_reload_failed' };

/**
 * Debounced autosave against the draft revision. If applying the stored draft
 * after a conflict fails, that revision requires an explicit reload.
 */
export const useDraftAutosave = (
  store: DraftStore,
  imageId: ImageId,
  applyLoadedDraft: ApplyLoadedDraft,
  reloadConflictDraftAction: (
    snapshot: DraftSnapshot
  ) => Promise<DraftReloadOutcome>
) => {
  const { t } = useTranslation(['rendering']);
  const version = useStore(store, (state) => state.version);
  const savedVersion = useStore(store, (state) => state.savedVersion);
  const revision = useStore(store, (state) => state.revision);
  const { mutateAsync: saveDraft, isPending: isSaving } = useMutation(
    renderingQueries.saveDraft()
  );
  const saveInFlight = useRef<Promise<SaveDraftOutcome> | null>(null);
  const reloadInFlight = useRef<{
    failure: DraftReloadFeedback;
    promise: Promise<void>;
  } | null>(null);
  const [failedReload, setFailedReload] = useState<DraftReloadFeedback | null>(
    null
  );
  const [conflictReviewLoadVersion, setConflictReviewLoadVersion] = useState<
    number | null
  >(null);
  // A save waiting on an earlier save can resume before React publishes the failure.
  const failedReloadRef = useRef<DraftReloadFeedback | null>(null);
  const updateFailedReload = useCallback(
    (failure: DraftReloadFeedback | null) => {
      failedReloadRef.current = failure;
      setFailedReload(failure);
    },
    []
  );
  const conflictReloadFailure =
    failedReload?.revision === revision ? failedReload : null;
  const reload = useMutation({
    mutationKey: [...renderingQueries.all(), 'reloadConflictDraft'],
    mutationFn: async ({
      failure,
      snapshot,
    }: {
      failure: DraftReloadFeedback;
      snapshot: DraftSnapshot;
    }): Promise<DraftReloadOutcome> => {
      const isCurrent = () =>
        failedReloadRef.current === failure &&
        matchesDraftSnapshot(store.getState(), snapshot);
      let outcome: DraftReloadOutcome;
      try {
        outcome = await reloadConflictDraftAction(snapshot);
        if (outcome.type !== 'applied' && !isCurrent())
          outcome = { type: 'superseded' };
      } catch (error) {
        outcome = isCurrent()
          ? {
              type: 'reload_failed',
              stage: 'unexpected',
              revision: snapshot.revision,
            }
          : { type: 'superseded' };
        frontendLogger.error('rendering.draft.reload.error', {
          error,
          details: { outcome: outcome.type, source: 'autosave' },
        });
      }
      frontendLogger.info('rendering.draft.conflict_reload.outcome', {
        details: {
          outcome: outcome.type,
          ...(outcome.type === 'reload_failed' && { stage: outcome.stage }),
        },
      });
      return outcome;
    },
  });
  const isReloadingConflict =
    reload.isPending && reload.variables.failure === conflictReloadFailure;

  const saveNow = useCallback(async (): Promise<SaveDraftOutcome> => {
    while (saveInFlight.current) {
      if (failedReloadRef.current?.revision === store.getState().revision) {
        return { type: 'conflict_reload_failed' };
      }
      // oxlint-disable-next-line no-await-in-loop -- another waiter can start a save first.
      await saveInFlight.current.catch(() => undefined);
    }
    const state = store.getState();
    const failure = failedReloadRef.current;
    if (failure?.revision === state.revision) {
      return { type: 'conflict_reload_failed' };
    }
    if (failure) updateFailedReload(null);
    if (state.version === state.savedVersion) return { type: 'settled' };
    const attempt = (async (): Promise<SaveDraftOutcome> => {
      const savingVersion = state.version;
      const response = await saveDraft({
        imageId,
        editSet: state.editSet,
        revision: state.revision,
      });
      if (response.type === 'saved') {
        store.getState().markSaved(response.draft.revision, savingVersion);
        return { type: 'settled' };
      }
      const { revision } = store.getState();
      const outcome = applyLoadedDraft(response.draft, 'autosave');
      if (outcome.type === 'reload_failed') {
        updateFailedReload({
          type: 'reload_failed',
          stage: 'apply',
          revision,
          attempt: 1,
          repeated: false,
        });
        return { type: 'conflict_reload_failed' };
      }
      if (outcome.type === 'applied') {
        toast.info(t('rendering:editor.draftReloaded'));
      }
      return { type: 'settled' };
    })();
    saveInFlight.current = attempt;
    try {
      return await attempt;
    } finally {
      if (saveInFlight.current === attempt) saveInFlight.current = null;
    }
  }, [applyLoadedDraft, imageId, saveDraft, store, t, updateFailedReload]);

  const retryConflictReloadAction = (): Promise<void> => {
    const failure = failedReloadRef.current;
    const { version, savedVersion, revision } = store.getState();
    if (failure?.revision !== revision) return Promise.resolve();
    if (reloadInFlight.current?.failure === failure) {
      return reloadInFlight.current.promise;
    }
    const snapshot = { version, savedVersion, revision };
    const promise = (async () => {
      const outcome = await reload.mutateAsync({ failure, snapshot });
      if (failedReloadRef.current !== failure) return;
      if (outcome.type === 'applied') {
        updateFailedReload(null);
        if (outcome.changed) setConflictReviewLoadVersion(outcome.loadVersion);
        toast.info(t('rendering:editor.draftReloaded'));
        return;
      }
      const current = store.getState();
      if (current.revision !== revision) return;
      const attempt = failure.attempt + 1;
      if (
        outcome.type === 'reload_failed' &&
        matchesDraftSnapshot(current, snapshot)
      ) {
        updateFailedReload({
          ...outcome,
          attempt,
          repeated: failure.stage === outcome.stage,
        });
      } else {
        updateFailedReload({ ...failure, attempt, retrySuperseded: true });
      }
    })().finally(() => {
      if (reloadInFlight.current?.promise === promise)
        reloadInFlight.current = null;
    });
    reloadInFlight.current = { failure, promise };
    return promise;
  };

  const flushAction = async (
    expectedVersion: number
  ): Promise<FlushDraftOutcome> => {
    const current = store.getState();
    if (failedReloadRef.current?.revision === current.revision) {
      return { type: 'conflict_reload_failed' };
    }
    if (current.version !== expectedVersion) {
      return { type: 'draft_changed' };
    }
    const outcome = await saveNow();
    if (outcome.type === 'conflict_reload_failed') return outcome;
    const { version, savedVersion, revision } = store.getState();
    return version === expectedVersion && version === savedVersion
      ? { type: 'ready', snapshot: { version, revision } }
      : { type: 'draft_changed' };
  };

  useEffect(() => {
    if (version === savedVersion || conflictReloadFailure) return;
    const timer = window.setTimeout(() => {
      saveNow().catch(() => toast.error(t('rendering:editor.saveFailed')));
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [version, savedVersion, revision, conflictReloadFailure, saveNow, t]);

  return {
    flushAction,
    conflictReloadFailure,
    conflictReviewLoadVersion,
    isReloadingConflict,
    retryConflictReloadAction,
    version,
    isSaving,
    isDirty: version !== savedVersion,
  };
};
