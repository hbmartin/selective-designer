import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useStore } from 'zustand';

import type { ImageId } from '@/modules/kernel/domain/ids';

import type { DraftStore } from './draft-store';
import { renderingQueries } from '../wired-queries';

const AUTOSAVE_DELAY_MS = 800;

export type DraftSubmissionSnapshot = { version: number; revision: number };
export type FlushDraftOutcome =
  | { type: 'ready'; snapshot: DraftSubmissionSnapshot }
  | { type: 'draft_changed' };

/**
 * Debounced autosave against the draft revision. A conflict (another tab
 * saved first) replaces the local draft with the stored one.
 */
export const useDraftAutosave = (store: DraftStore, imageId: ImageId) => {
  const { t } = useTranslation(['rendering']);
  const version = useStore(store, (state) => state.version);
  const savedVersion = useStore(store, (state) => state.savedVersion);
  const { mutateAsync: saveDraft, isPending: isSaving } = useMutation(
    renderingQueries.saveDraft()
  );
  const inFlight = useRef<Promise<void> | null>(null);

  const saveNow = useCallback(async (): Promise<void> => {
    while (inFlight.current) {
      // oxlint-disable-next-line no-await-in-loop -- another waiter can start a save first.
      await inFlight.current.catch(() => undefined);
    }
    const state = store.getState();
    if (state.version === state.savedVersion) return;
    const attempt = (async () => {
      const savingVersion = state.version;
      const response = await saveDraft({
        imageId,
        editSet: state.editSet,
        revision: state.revision,
      });
      if (response.type === 'saved') {
        store.getState().markSaved(response.draft.revision, savingVersion);
        return;
      }
      store.getState().load(response.draft);
      toast.info(t('rendering:editor.draftReloaded'));
    })();
    inFlight.current = attempt;
    try {
      await attempt;
    } finally {
      if (inFlight.current === attempt) inFlight.current = null;
    }
  }, [imageId, saveDraft, store, t]);

  const flushAction = async (
    expectedVersion: number
  ): Promise<FlushDraftOutcome> => {
    if (store.getState().version !== expectedVersion) {
      return { type: 'draft_changed' };
    }
    await saveNow();
    const { version, savedVersion, revision } = store.getState();
    return version === expectedVersion && version === savedVersion
      ? { type: 'ready', snapshot: { version, revision } }
      : { type: 'draft_changed' };
  };

  useEffect(() => {
    if (version === savedVersion) return;
    const timer = window.setTimeout(() => {
      saveNow().catch(() => toast.error(t('rendering:editor.saveFailed')));
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [version, savedVersion, saveNow, t]);

  return {
    flushAction,
    version,
    isSaving,
    isDirty: version !== savedVersion,
  };
};
