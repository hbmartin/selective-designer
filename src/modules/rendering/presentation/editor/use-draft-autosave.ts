import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useStore } from 'zustand';

import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { notifyDraftRecovery } from './draft-recovery-notifications';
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
type ConflictReloadAttempt = {
  failure: DraftReloadFeedback;
  snapshot: DraftSnapshot;
  outcome?: DraftReloadOutcome;
};

/**
 * Debounced autosave against the draft revision. If applying the stored draft
 * after a conflict fails, that revision requires an explicit reload.
 */
export const useDraftAutosave = (
  store: DraftStore,
  imageId: ImageId,
  applyLoadedDraft: ApplyLoadedDraft,
  cacheCommittedDraft: (draft: Draft) => void,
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
  const finishConflictReload = (
    attempt: ConflictReloadAttempt,
    result: DraftReloadOutcome
  ): DraftReloadOutcome => {
    if (attempt.outcome) return attempt.outcome;
    const { failure, snapshot } = attempt;
    const current = store.getState();
    const ownsFailure = failedReloadRef.current === failure;
    const outcome: DraftReloadOutcome =
      result.type !== 'applied' &&
      (!ownsFailure || !matchesDraftSnapshot(current, snapshot))
        ? { type: 'superseded' }
        : result;
    attempt.outcome = outcome;
    const applied = ownsFailure && outcome.type === 'applied';
    if (applied) {
      updateFailedReload(null);
      if (outcome.changed) setConflictReviewLoadVersion(outcome.loadVersion);
    } else if (ownsFailure && current.revision === failure.revision) {
      const feedback =
        outcome.type === 'reload_failed'
          ? { ...outcome, repeated: failure.stage === outcome.stage }
          : { ...failure, retrySuperseded: true as const };
      updateFailedReload({ ...feedback, attempt: failure.attempt + 1 });
    }
    notifyDraftRecovery(() =>
      frontendLogger.info('rendering.draft.conflict_reload.outcome', {
        details: {
          outcome: outcome.type,
          ...(outcome.type === 'reload_failed' && { stage: outcome.stage }),
        },
      })
    );
    if (applied) {
      notifyDraftRecovery(() =>
        toast.info(t('rendering:editor.draftReloaded'))
      );
    }
    return outcome;
  };
  const finishUnexpectedReload = (
    attempt: ConflictReloadAttempt,
    error: unknown
  ) => {
    const outcome = finishConflictReload(attempt, {
      type: 'reload_failed',
      stage: 'unexpected',
      revision: attempt.snapshot.revision,
    });
    notifyDraftRecovery(() =>
      frontendLogger.error('rendering.draft.reload.error', {
        error,
        details: { outcome: outcome.type, source: 'autosave' },
      })
    );
    return outcome;
  };
  const reload = useMutation({
    mutationKey: [...renderingQueries.all(), 'reloadConflictDraft'],
    mutationFn: async (
      attempt: ConflictReloadAttempt
    ): Promise<DraftReloadOutcome> => {
      let outcome: DraftReloadOutcome;
      try {
        outcome = await reloadConflictDraftAction(attempt.snapshot);
      } catch (error) {
        return finishUnexpectedReload(attempt, error);
      }
      return finishConflictReload(attempt, outcome);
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
        cacheCommittedDraft(response.draft);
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
        cacheCommittedDraft(response.draft);
        notifyDraftRecovery(() =>
          toast.info(t('rendering:editor.draftReloaded'))
        );
      }
      return { type: 'settled' };
    })();
    saveInFlight.current = attempt;
    try {
      return await attempt;
    } finally {
      if (saveInFlight.current === attempt) saveInFlight.current = null;
    }
  }, [
    applyLoadedDraft,
    cacheCommittedDraft,
    imageId,
    saveDraft,
    store,
    t,
    updateFailedReload,
  ]);

  const retryConflictReloadAction = (): Promise<void> => {
    const failure = failedReloadRef.current;
    const { version, savedVersion, revision } = store.getState();
    if (failure?.revision !== revision) return Promise.resolve();
    if (reloadInFlight.current?.failure === failure) {
      return reloadInFlight.current.promise;
    }
    const attempt: ConflictReloadAttempt = {
      failure,
      snapshot: { version, savedVersion, revision },
    };
    const promise = (async () => {
      try {
        await reload.mutateAsync(attempt);
      } catch (error) {
        // Query lifecycle callbacks can throw after the draft outcome was handled.
        if (!attempt.outcome) finishUnexpectedReload(attempt, error);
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
