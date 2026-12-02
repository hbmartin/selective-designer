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
type ConflictReloadFailure = DraftReloadFeedback & { snapshot: DraftSnapshot };
type SaveDraftOutcome =
  | { type: 'settled' }
  | { type: 'conflict_reload_failed' };

/**
 * Debounced autosave against the draft revision. A conflict (another tab
 * saved first) replaces the local draft with the stored one.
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
  const inFlight = useRef<Promise<unknown> | null>(null);
  const [failedReload, setFailedReload] =
    useState<ConflictReloadFailure | null>(null);
  // A save waiting on inFlight can resume before React publishes the failure.
  const failedReloadRef = useRef<ConflictReloadFailure | null>(null);
  const updateFailedReload = useCallback(
    (failure: ConflictReloadFailure | null) => {
      failedReloadRef.current = failure;
      setFailedReload(failure);
    },
    []
  );
  const conflictReloadFailure =
    failedReload &&
    matchesDraftSnapshot(
      { version, savedVersion, revision },
      failedReload.snapshot
    )
      ? failedReload
      : null;

  const saveNow = useCallback(async (): Promise<SaveDraftOutcome> => {
    while (inFlight.current) {
      // oxlint-disable-next-line no-await-in-loop -- another waiter can start a save first.
      await inFlight.current.catch(() => undefined);
    }
    const state = store.getState();
    const failure = failedReloadRef.current;
    if (failure && matchesDraftSnapshot(state, failure.snapshot)) {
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
      const { version, savedVersion, revision } = store.getState();
      const outcome = applyLoadedDraft(response.draft, 'autosave');
      if (outcome.type === 'reload_failed') {
        updateFailedReload({
          type: 'reload_failed',
          stage: 'apply',
          revision,
          snapshot: { version, savedVersion, revision },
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
    inFlight.current = attempt;
    try {
      return await attempt;
    } finally {
      if (inFlight.current === attempt) inFlight.current = null;
    }
  }, [applyLoadedDraft, imageId, saveDraft, store, t, updateFailedReload]);

  const retryConflictReloadAction = async () => {
    const failure = failedReloadRef.current;
    if (
      inFlight.current ||
      !failure ||
      !matchesDraftSnapshot(store.getState(), failure.snapshot)
    ) {
      return;
    }
    const attempt = (async () => {
      let outcome: DraftReloadOutcome;
      try {
        outcome = await reloadConflictDraftAction(failure.snapshot);
      } catch (error) {
        outcome = matchesDraftSnapshot(store.getState(), failure.snapshot)
          ? {
              type: 'reload_failed',
              stage: 'unexpected',
              revision: failure.revision,
            }
          : { type: 'superseded' };
        frontendLogger.error('rendering.draft.reload.error', {
          error,
          details: { outcome: outcome.type, source: 'autosave' },
        });
      }
      if (
        outcome.type === 'reload_failed' &&
        matchesDraftSnapshot(store.getState(), failure.snapshot)
      ) {
        updateFailedReload({
          ...outcome,
          snapshot: failure.snapshot,
          attempt: failure.attempt + 1,
          repeated: failure.stage === outcome.stage,
        });
        return;
      }
      updateFailedReload(null);
      if (outcome.type === 'applied') {
        toast.info(t('rendering:editor.draftReloaded'));
      }
    })();
    inFlight.current = attempt;
    try {
      await attempt;
    } finally {
      if (inFlight.current === attempt) inFlight.current = null;
    }
  };

  const flushAction = async (
    expectedVersion: number
  ): Promise<FlushDraftOutcome> => {
    if (store.getState().version !== expectedVersion) {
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
    retryConflictReloadAction,
    version,
    isSaving,
    isDirty: version !== savedVersion,
  };
};
