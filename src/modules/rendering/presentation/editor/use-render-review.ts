import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { notifyDraftRecovery } from './draft-recovery-notifications';
import type { DraftStore } from './draft-store';
import type { DraftReloadOutcome } from './editor-types';
import { whileRenderingServerReachable } from './rendering-connectivity';
import type { useDraftAutosave } from './use-draft-autosave';
import type { Draft } from '../../domain/render';

export type RenderReview = {
  draft: Draft;
  version: number;
  loadVersion: number;
};

export type SubmissionRejection =
  | 'draft_out_of_date'
  | 'batch_placement_missing';

export const useRenderReview = ({
  store,
  autosave,
  getSignal,
  getDraft,
  canReachServer,
  refresh,
  adopt,
}: {
  store: DraftStore;
  autosave: ReturnType<typeof useDraftAutosave>;
  getSignal: () => AbortSignal | null;
  getDraft: () => Draft;
  canReachServer: () => boolean;
  refresh: (
    review: RenderReview,
    signal: AbortSignal | null
  ) => Promise<DraftReloadOutcome>;
  adopt: (draft: Draft) => void;
}) => {
  const { t } = useTranslation(['rendering']);
  const active = useRef<RenderReview | null>(null);
  const [review, setReview] = useState<RenderReview | null>(null);
  const request = useRef<symbol | null>(null);
  const [preparing, setPreparing] = useState(false);
  const cancel = () => {
    request.current = null;
    setPreparing(false);
    active.current = null;
    setReview(null);
  };
  useEffect(
    () =>
      store.subscribe((next, previous) => {
        if (next.version !== previous.version) cancel();
      }),
    [store]
  );

  const recovery = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (rejected: RenderReview) => {
      const signal = getSignal();
      const result = await refresh(rejected, signal);
      if (!signal || getSignal() !== signal || result.type === 'applied')
        return;
      const current = store.getState();
      if (current.revision !== rejected.draft.revision) return;
      autosave.requireReload(
        result.type === 'reload_failed' ? result.stage : 'conflict'
      );
    },
  });
  const onRejected = (rejected: RenderReview, reason: SubmissionRejection) => {
    if (active.current === rejected) cancel();
    notifyDraftRecovery(() =>
      toast.info(
        reason === 'draft_out_of_date'
          ? t('rendering:render.submissionDraftOutOfDate')
          : t('rendering:render.submissionPlacementMissing')
      )
    );
    recovery.mutate(rejected);
  };
  const requestReviewAction = async () => {
    if (
      request.current ||
      active.current ||
      recovery.isPending ||
      autosave.conflictReloadFailure
    )
      return;
    const signal = getSignal();
    const { version, loadVersion, editSet } = store.getState();
    if (!signal || !editSet.edits.length) return;
    const id = Symbol();
    request.current = id;
    setPreparing(true);
    try {
      const result = await whileRenderingServerReachable(canReachServer, () =>
        autosave.flushAction(version)
      );
      if (request.current !== id || getSignal() !== signal) return;
      if (result.type === 'offline' || !canReachServer()) {
        toast.info(t('rendering:render.connectionLost'));
        return;
      }
      if (result.type !== 'ready') return;
      const current = store.getState();
      if (
        current.version !== version ||
        current.loadVersion !== loadVersion ||
        current.savedVersion !== version ||
        current.revision !== result.snapshot.revision
      )
        return;
      const draft = getDraft();
      if (draft.revision !== current.revision) {
        if (draft.revision > current.revision) adopt(draft);
        toast.info(t('rendering:render.outOfDate'));
        return;
      }
      const ready = { version, loadVersion, draft };
      active.current = ready;
      setReview(ready);
    } catch {
      if (request.current === id && getSignal() === signal)
        toast.error(t('rendering:editor.saveFailed'));
    } finally {
      if (request.current === id) {
        request.current = null;
        setPreparing(false);
      }
    }
  };

  return {
    requestReviewAction,
    preparing,
    review,
    cancel,
    onRejected,
    refreshing: recovery.isPending,
    isCurrentReview: (snapshot: RenderReview) => {
      const current = store.getState();
      return (
        active.current === snapshot &&
        !!getSignal() &&
        current.version === snapshot.version &&
        current.savedVersion === snapshot.version &&
        current.loadVersion === snapshot.loadVersion &&
        current.revision === snapshot.draft.revision &&
        getDraft().revision === snapshot.draft.revision
      );
    },
  };
};
