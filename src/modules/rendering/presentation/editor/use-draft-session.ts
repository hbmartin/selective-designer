import {
  onlineManager,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { isMatching, match, P } from 'ts-pattern';
import { useStore } from 'zustand';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { notifyDraftRecovery } from './draft-recovery-notifications';
import {
  canDebounce,
  canDispatch,
  type ComparedDraft,
  type DraftEffect,
  type DraftEvent,
  type ReadFailure,
  type ReadRequest,
  type RenderReview,
  type SubmissionRejection,
  type WriteRequest,
} from './draft-session';
import type { DraftStore } from './draft-store';
import { renderingQueries } from '../wired-queries';
import type { Draft } from '../../domain/render';

type WriteAttempt = { write: WriteRequest; signal: AbortSignal };
type ReadOutcome =
  | { type: 'applied'; changed: boolean }
  | { type: 'superseded' }
  | { type: 'reload_failed'; stage: ReadFailure['stage'] };
type ReadAttempt = {
  read: ReadRequest;
  signal: AbortSignal;
  outcome?: ReadOutcome;
};
export type LeaveOutcome =
  | 'ready'
  | 'offline'
  | 'save_failed'
  | 'draft_changed'
  | 'reload_failed'
  | 'conflict';

const transientFailure = (error: unknown, online: boolean) => {
  if (!isMatching({ status: P.number }, error))
    return error instanceof TypeError || !online;
  return error.status === 408 || error.status === 429 || error.status >= 500;
};

export const useDraftSession = (
  store: DraftStore,
  imageId: ImageId,
  observed: Draft,
  canReachServer: () => boolean
) => {
  const { t } = useTranslation(['rendering']);
  const scopeKey = useCurrentScopeKey();
  const client = useQueryClient();
  const input = { imageId, scopeKey };
  const { queryKey } = renderingQueries.draft(input);
  const state = useStore(store);
  const root = useRef<HTMLDivElement>(null);
  const lifetime = useRef<AbortSignal | null>(null);
  const [, forceRead] = useReducer((n: number) => n + 1, 0);
  const attachRoot = useCallback((element: HTMLDivElement | null) => {
    // A Suspense hide detaches the ref while the same DOM node stays connected.
    if (element) root.current = element;
  }, []);
  const currentSignal = () => {
    const signal = lifetime.current;
    return signal && !signal.aborted && root.current?.isConnected
      ? signal
      : null;
  };
  const cache = (draft: Draft) => {
    try {
      client.setQueryData(queryKey, (old) =>
        old && old.revision <= draft.revision ? draft : undefined
      );
    } catch (error) {
      notifyDraftRecovery(() =>
        frontendLogger.error('rendering.draft.cache.error', { error })
      );
    }
  };
  const logRead = (
    error: unknown,
    read: ReadRequest,
    outcome: ReadOutcome['type']
  ) =>
    notifyDraftRecovery(() =>
      frontendLogger.error('rendering.draft.reload.error', {
        error,
        details: {
          outcome,
          source: read.trigger === 'retry' ? 'autosave' : 'editor',
        },
      })
    );

  // A listener can throw after Zustand installed the state. Re-read it without replaying the effect.
  const adopt = (effect: Extract<DraftEffect, { type: 'adopt' }>) => {
    const { draft, read } = effect;
    const before = store.getState();
    if ((read && before.read !== read) || before.head.revision > draft.revision)
      return;
    try {
      before.load(draft);
    } catch (error) {
      const after = store.getState();
      const applied =
        after.loadVersion === before.loadVersion + 1 &&
        after.editSet === draft.editSet;
      if (after !== before) forceRead();
      if (read) {
        logRead(error, read, applied ? 'applied' : 'reload_failed');
        if (!applied) send({ type: 'readFailed', read, stage: 'apply' });
      } else if (!applied)
        notifyDraftRecovery(() =>
          toast.error(t('rendering:render.applyReloadFailed'))
        );
    }
  };
  const writeOptions = renderingQueries.saveDraft();
  const writer = useMutation({
    mutationKey: writeOptions.mutationKey,
    networkMode: 'always',
    retry: false,
    mutationFn: async ({ write, signal }: WriteAttempt) => {
      if (currentSignal() !== signal) return;
      syncCache();
      if (!canDispatch(store.getState(), write) || !canReachServer()) {
        send({
          type: 'writeFailed',
          write,
          offline: !canReachServer(),
          transient: false,
        });
        return;
      }
      send({ type: 'dispatch', write });
      const response = await writeOptions.mutationFn({
        imageId,
        editSet: write.editSet,
        revision: write.revision,
      });
      cache(response.draft);
      if (currentSignal() !== signal) return;
      syncCache();
      send({
        type: 'reply',
        write,
        result: response.type,
        draft: response.draft,
      });
    },
  });
  const startWrite = (attempt: WriteAttempt) => {
    void writer.mutateAsync(attempt).catch((error: unknown) => {
      const current = store.getState();
      if (current.write !== attempt.write) return;
      if (currentSignal() !== attempt.signal) {
        if (current.dispatched && current.issue?.type !== 'discarded')
          notifyDraftRecovery(() =>
            toast.error(t('rendering:editor.saveFailed'))
          );
        return;
      }
      send({
        type: 'writeFailed',
        write: attempt.write,
        offline: false,
        transient: transientFailure(error, canReachServer()),
      });
    });
  };

  const finishRead = (
    attempt: ReadAttempt,
    outcome: ReadOutcome
  ): ReadOutcome => {
    if (attempt.outcome) return attempt.outcome;
    attempt.outcome = outcome;
    if (
      attempt.read.trigger === 'retry' &&
      currentSignal() === attempt.signal
    ) {
      const details =
        outcome.type === 'reload_failed'
          ? { outcome: outcome.type, stage: outcome.stage }
          : { outcome: outcome.type };
      notifyDraftRecovery(() =>
        frontendLogger.info('rendering.draft.conflict_reload.outcome', {
          details,
        })
      );
    }
    return outcome;
  };
  const failedRead = (attempt: ReadAttempt, stage: ReadFailure['stage']) => {
    if (
      currentSignal() !== attempt.signal ||
      store.getState().read !== attempt.read
    )
      return finishRead(attempt, { type: 'superseded' });
    send({ type: 'readFailed', read: attempt.read, stage });
    return finishRead(attempt, { type: 'reload_failed', stage });
  };
  const readLatest = async (attempt: ReadAttempt) => {
    const { read, signal } = attempt;
    if (!canReachServer()) return failedRead(attempt, 'fetch');
    let pending: Promise<Draft>;
    try {
      pending = client.fetchQuery(renderingQueries.draftReload(input));
    } catch (error) {
      const outcome = failedRead(attempt, 'unexpected');
      logRead(error, read, outcome.type);
      return outcome;
    }
    let draft: Draft;
    try {
      draft = await pending;
    } catch {
      return failedRead(attempt, 'fetch');
    }
    const cached = client.getQueryData(queryKey);
    if (cached && cached.revision > draft.revision) draft = cached;
    cache(draft);
    const before = store.getState();
    if (currentSignal() !== signal || before.read !== read)
      return finishRead(attempt, { type: 'superseded' });
    send({ type: 'readDone', read, draft });
    const after = store.getState();
    if (after.failure?.stage === 'apply')
      return finishRead(attempt, { type: 'reload_failed', stage: 'apply' });
    if (after.loadVersion === before.loadVersion)
      return finishRead(attempt, { type: 'superseded' });
    return finishRead(attempt, {
      type: 'applied',
      changed: after.editSet !== before.editSet,
    });
  };
  const reader = useMutation({
    mutationKey: [...renderingQueries.all(), 'reloadConflictDraft'],
    networkMode: 'always',
    retry: false,
    mutationFn: readLatest,
  });
  const startRead = (attempt: ReadAttempt) => {
    void reader.mutateAsync(attempt).catch((error: unknown) => {
      if (attempt.outcome) return;
      const outcome = failedRead(attempt, 'unexpected');
      logRead(error, attempt.read, outcome.type);
    });
  };
  const execute = (effect: DraftEffect, signal: AbortSignal) => {
    match(effect)
      .with({ type: 'write' }, ({ write }) => startWrite({ write, signal }))
      .with({ type: 'read' }, ({ read }) => startRead({ read, signal }))
      .with({ type: 'adopt' }, adopt)
      .with({ type: 'notice' }, ({ reason }) =>
        notifyDraftRecovery(() => {
          if (reason === 'saveFailed')
            toast.error(t('rendering:editor.saveFailed'));
          else if (reason === 'offline')
            toast.info(t('rendering:editor.saveOffline'));
          else if (reason === 'connectionLost')
            toast.info(t('rendering:render.connectionLost'));
          else toast.info(t('rendering:render.outOfDate'));
        })
      )
      .exhaustive();
  };
  function send(event: DraftEvent) {
    const signal = currentSignal();
    if (!signal) return;
    const effects = store.getState().send(event, (error) => {
      forceRead();
      notifyDraftRecovery(() =>
        frontendLogger.error('rendering.draft.observer.error', { error })
      );
    });
    for (const effect of effects)
      if (currentSignal() === signal) execute(effect, signal);
  }
  function syncCache() {
    const draft = client.getQueryData(queryKey);
    if (draft) send({ type: 'head', draft });
  }

  const connectivity = useEffectEvent(() =>
    send({ type: canReachServer() ? 'reconnect' : 'disconnect' })
  );
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    const unsubscribe = onlineManager.subscribe(connectivity);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [store]);
  const observe = useEffectEvent((draft: Draft) =>
    send({ type: 'head', draft })
  );
  useEffect(() => observe(observed), [observed]);
  const onTimer = useEffectEvent((version: number) =>
    send({ type: 'debounce', version })
  );
  const eligible = canDebounce(state);
  const version = state.version;
  useEffect(() => {
    if (!eligible) return;
    const timer = window.setTimeout(() => onTimer(version), 800);
    return () => window.clearTimeout(timer);
  }, [version, eligible]);

  const requestLeaveAction = (): Promise<LeaveOutcome> => {
    const signal = currentSignal();
    if (!signal) return Promise.resolve('draft_changed');
    if (!canReachServer()) return Promise.resolve('offline');
    syncCache();
    const id = Symbol();
    send({ type: 'request', intent: { type: 'leave', id } });
    return new Promise((resolve) => {
      const finish = (outcome: LeaveOutcome) => {
        unsubscribe();
        signal.removeEventListener('abort', aborted);
        resolve(outcome);
      };
      const aborted = () => finish('draft_changed');
      const check = () => {
        const latest = store.getState();
        if (latest.intent?.type === 'leave' && latest.intent.id === id) return;
        if (latest.conflict) finish('conflict');
        else if (!canReachServer()) finish('offline');
        else if (latest.failure || latest.read) finish('reload_failed');
        else if (latest.issue?.type === 'failed') finish('save_failed');
        else finish(latest.permitLeave === id ? 'ready' : 'draft_changed');
      };
      const unsubscribe = store.subscribe(check);
      signal.addEventListener('abort', aborted, { once: true });
      check();
    });
  };
  const onRejected = (review: RenderReview, reason: SubmissionRejection) => {
    notifyDraftRecovery(() =>
      toast.info(
        reason === 'draft_out_of_date'
          ? t('rendering:render.submissionDraftOutOfDate')
          : t('rendering:render.submissionPlacementMissing')
      )
    );
    if (currentSignal()) send({ type: 'rejected', review });
    else if (client.getQueryData(queryKey) && lifetime.current) {
      // A response after departure may refresh an existing cache entry only.
      void readLatest({
        read: {
          trigger: 'submission',
          version: review.version,
          loadVersion: review.loadVersion,
          revision: review.draft.revision,
        },
        signal: lifetime.current,
      });
    }
  };

  return {
    attachRoot,
    version,
    isDirty: version !== state.savedVersion,
    isSaving: writer.isPending,
    hasFailedSave: state.issue?.type === 'failed',
    preparing: state.intent?.type === 'review',
    review: state.review,
    refreshStatus: match(state)
      .with({ read: P.nonNullable }, () => 'checking' as const)
      .with({ failure: P.nonNullable }, () => 'failed' as const)
      .otherwise(() => null),
    conflict: state.conflict,
    failure: state.failure,
    isReloading: reader.isPending,
    cancel: () => send({ type: 'cancel' }),
    discardUnsent: () => send({ type: 'discard' }),
    retryReadAction: () => send({ type: 'retryRead' }),
    retrySaveAction: () => {
      if (!canReachServer())
        return notifyDraftRecovery(() =>
          toast.info(t('rendering:editor.saveOffline'))
        );
      send({ type: 'retry' });
    },
    requestReviewAction: () => {
      if (!canReachServer())
        return notifyDraftRecovery(() =>
          toast.info(t('rendering:render.connectionLost'))
        );
      const version = store.getState().version;
      syncCache();
      if (store.getState().version === version)
        send({ type: 'request', intent: { type: 'review' } });
    },
    requestLeaveAction,
    onRejected,
    isCurrentReview: (review: RenderReview) => {
      const current = store.getState();
      const cached = client.getQueryData(queryKey);
      return (
        !!currentSignal() &&
        current.review === review &&
        !current.read &&
        !current.failure &&
        current.version === review.version &&
        current.savedVersion === review.version &&
        current.loadVersion === review.loadVersion &&
        current.revision === review.draft.revision &&
        (!cached || cached.revision <= review.draft.revision)
      );
    },
    acceptSaved: (comparison: ComparedDraft) => {
      // A lost replacement requires a fresh read. Record the designer's choice
      // before a matching cache update could resume saving the newer edits.
      if (store.getState().unconfirmed?.base !== comparison.remote.revision)
        syncCache();
      send({ type: 'resolve', choice: 'saved', ...comparison });
    },
    saveMineAction: async (comparison: ComparedDraft) => {
      if (!canReachServer())
        return notifyDraftRecovery(() =>
          toast.info(t('rendering:editor.saveOffline'))
        );
      syncCache();
      send({ type: 'resolve', choice: 'mine', ...comparison });
    },
  };
};
