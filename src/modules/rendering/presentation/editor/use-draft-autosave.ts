import { hashKey, onlineManager, useMutation } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { isMatching, match, P } from 'ts-pattern';
import { useStore } from 'zustand';

import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { notifyDraftRecovery } from './draft-recovery-notifications';
import { matchesDraftBase } from './draft-session';
import {
  type DraftSnapshot,
  type DraftStore,
  matchesDraftSnapshot,
} from './draft-store';
import type { DraftReloadFeedback, DraftReloadOutcome } from './editor-types';
import { canReachRenderingServer } from './rendering-connectivity';
import { renderingQueries } from '../wired-queries';
import { type EditSet, zEditSet } from '../../domain/edit-set';
import type { Draft } from '../../domain/render';

const AUTOSAVE_DELAY_MS = 800;
const editSetSchema = zEditSet();
const editSetFingerprint = (editSet: EditSet) => {
  const parsed = editSetSchema.safeParse(editSet);
  return parsed.success ? hashKey([parsed.data]) : undefined;
};

export type DraftSubmissionSnapshot = { version: number; revision: number };
type BlockedSave = {
  type: 'conflict_reload_failed';
  stage: DraftReloadFeedback['stage'];
};
export type FlushDraftOutcome =
  | { type: 'ready'; snapshot: DraftSubmissionSnapshot }
  | { type: 'offline' }
  | { type: 'draft_changed' }
  | { type: 'save_failed' }
  | BlockedSave;
export type ApplyLoadedDraft = (
  draft: Pick<Draft, 'editSet' | 'revision'>,
  origin: 'editor' | 'autosave'
) =>
  | { type: 'applied'; loadVersion: number }
  | { type: 'reload_failed' }
  | { type: 'superseded' };
type SaveDraftOutcome =
  | { type: 'settled' }
  | { type: 'rebased' }
  | { type: 'offline' }
  | { type: 'draft_changed' }
  | { type: 'save_failed'; version: number }
  | BlockedSave;
type UnconfirmedSaves = {
  revision: number;
  loadVersion: number;
  versionsByFingerprint: Map<string, number>;
};
type SaveIssue = { snapshot: DraftSnapshot } & (
  | { type: 'offline' }
  | { type: 'failed'; retryOnReconnect: boolean }
);
type InFlightSave = {
  promise: Promise<SaveDraftOutcome>;
  conflictProtection: { keepLocal: boolean };
};
type SaveTrigger = 'debounce' | 'explicit' | 'reconnect';
const isTransientSaveFailure = (error: unknown, online: boolean) => {
  if (!isMatching({ status: P.number }, error))
    return error instanceof TypeError || !online;
  return error.status === 408 || error.status === 429 || error.status >= 500;
};
type ConflictReloadAttempt = {
  failure: DraftReloadFeedback;
  snapshot: DraftSnapshot;
  signal: AbortSignal;
  generation: number;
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
  getReloadSignal: () => AbortSignal | null,
  reloadConflictDraftAction: (
    snapshot: DraftSnapshot,
    signal: AbortSignal,
    canApply: () => boolean
  ) => Promise<DraftReloadOutcome>,
  {
    canReachServer = canReachRenderingServer,
    preserveConflict = () => false,
  }: {
    canReachServer?: () => boolean;
    preserveConflict?: () => boolean;
  } = {}
) => {
  const { t } = useTranslation(['rendering']);
  const version = useStore(store, (state) => state.version);
  const savedVersion = useStore(store, (state) => state.savedVersion);
  const revision = useStore(store, (state) => state.revision);
  const generation = useRef(0);
  const discardedVersion = useRef<number | null>(null);
  const saveOptions = renderingQueries.saveDraft();
  const { mutateAsync: saveDraft, isPending: isSaving } = useMutation({
    mutationKey: saveOptions.mutationKey,
    networkMode: 'always',
    retry: false,
    mutationFn: async ({
      input,
      signal,
      saveGeneration,
      onDispatch,
    }: {
      input: Parameters<typeof saveOptions.mutationFn>[0];
      signal: AbortSignal;
      saveGeneration: number;
      onDispatch: () => void;
    }) => {
      // Mutation lifecycle callbacks can run before the request is dispatched.
      if (generation.current !== saveGeneration || getReloadSignal() !== signal)
        return { type: 'abandoned' } as const;
      if (!canReachServer()) return { type: 'offline' } as const;
      onDispatch();
      return saveOptions.mutationFn(input);
    },
  });
  const saveInFlight = useRef<InFlightSave | null>(null);
  const conflictRecoveryRevision = useRef<number | null>(null);
  const unconfirmedSaves = useRef<UnconfirmedSaves | null>(null);
  const saveIssueRef = useRef<SaveIssue | null>(null);
  const [saveIssue, setSaveIssue] = useState<SaveIssue | null>(null);
  const updateSaveIssue = useCallback((issue: SaveIssue | null) => {
    saveIssueRef.current = issue;
    setSaveIssue(issue);
  }, []);
  const reloadInFlight = useRef<{
    attempt: ConflictReloadAttempt;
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
  const isCurrentReload = (attempt: ConflictReloadAttempt) =>
    generation.current === attempt.generation &&
    getReloadSignal() === attempt.signal;
  const finishConflictReload = (
    attempt: ConflictReloadAttempt,
    result: DraftReloadOutcome
  ): DraftReloadOutcome => {
    if (attempt.outcome) return attempt.outcome;
    if (!isCurrentReload(attempt)) {
      attempt.outcome = { type: 'superseded' };
      return attempt.outcome;
    }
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
    networkMode: 'always',
    mutationFn: async (
      attempt: ConflictReloadAttempt
    ): Promise<DraftReloadOutcome> => {
      if (!isCurrentReload(attempt))
        return finishConflictReload(attempt, { type: 'superseded' });
      let outcome: DraftReloadOutcome;
      try {
        outcome = await reloadConflictDraftAction(
          attempt.snapshot,
          attempt.signal,
          () => isCurrentReload(attempt)
        );
      } catch (error) {
        return finishUnexpectedReload(attempt, error);
      }
      return finishConflictReload(attempt, outcome);
    },
  });
  const isReloadingConflict =
    reload.isPending && reload.variables.failure === conflictReloadFailure;

  const reportUnexpectedSave = (saveGeneration: number) => {
    if (generation.current !== saveGeneration) return;
    notifyDraftRecovery(() => toast.error(t('rendering:editor.saveFailed')));
  };

  const saveNow = async (
    trigger: SaveTrigger,
    saveGeneration: number,
    expectedVersion?: number
  ): Promise<SaveDraftOutcome> => {
    const isCurrentGeneration = () => generation.current === saveGeneration;
    if (!isCurrentGeneration()) return { type: 'settled' };
    if (
      trigger !== 'explicit' &&
      store.getState().version === discardedVersion.current
    ) {
      return { type: 'settled' };
    }
    const keepLocal = preserveConflict();
    while (saveInFlight.current) {
      const active = saveInFlight.current;
      const current = store.getState();
      const failure = failedReloadRef.current;
      if (failure?.revision === current.revision)
        return { type: 'conflict_reload_failed', stage: failure.stage };
      if (expectedVersion !== undefined && current.version !== expectedVersion)
        return { type: 'draft_changed' };
      // Save and leave can join an autosave that started before the dialog opened.
      if (keepLocal) active.conflictProtection.keepLocal = true;
      // oxlint-disable-next-line no-await-in-loop -- another waiter can start a save first.
      const outcome = await active.promise.catch(() => undefined);
      if (!isCurrentGeneration()) return { type: 'settled' };
      if (
        outcome?.type === 'save_failed' &&
        outcome.version === store.getState().version
      ) {
        return outcome;
      }
      if (outcome?.type === 'offline') return outcome;
    }
    const state = store.getState();
    const failure = failedReloadRef.current;
    if (failure?.revision === state.revision) {
      return { type: 'conflict_reload_failed', stage: failure.stage };
    }
    if (expectedVersion !== undefined && state.version !== expectedVersion)
      return { type: 'draft_changed' };
    if (state.version === state.savedVersion) return { type: 'settled' };
    const signal = getReloadSignal();
    if (!signal) return { type: 'settled' };
    if (trigger === 'explicit') discardedVersion.current = null;
    if (failure) updateFailedReload(null);
    const snapshot: DraftSnapshot = {
      version: state.version,
      savedVersion: state.savedVersion,
      revision: state.revision,
    };
    const previousIssue = saveIssueRef.current;
    const previousFailure =
      previousIssue?.type === 'failed' &&
      matchesDraftSnapshot(state, previousIssue.snapshot)
        ? previousIssue
        : null;
    if (trigger === 'debounce' && previousFailure)
      return { type: 'save_failed', version: snapshot.version };
    const isActive = () =>
      getReloadSignal() === signal && isCurrentGeneration();
    const deferOffline = (): SaveDraftOutcome => {
      if (isActive() && matchesDraftSnapshot(store.getState(), snapshot)) {
        conflictRecoveryRevision.current = snapshot.revision;
        if (!previousFailure) updateSaveIssue({ type: 'offline', snapshot });
      }
      return { type: 'offline' };
    };
    if (!canReachServer()) return deferOffline();
    const retryingFailure = trigger === 'reconnect' && previousFailure !== null;
    if (retryingFailure)
      updateSaveIssue({ ...previousFailure, retryOnReconnect: false });
    const conflictProtection = { keepLocal: keepLocal || preserveConflict() };
    const unconfirmed = unconfirmedSaves.current;
    const versionsByFingerprint =
      unconfirmed && matchesDraftBase(state, unconfirmed)
        ? unconfirmed.versionsByFingerprint
        : undefined;
    const attempt = (async (): Promise<SaveDraftOutcome> => {
      const savingVersion = snapshot.version;
      const rememberUnconfirmedSave = () => {
        const fingerprint = editSetFingerprint(state.editSet);
        if (fingerprint === undefined) return;
        const versions = versionsByFingerprint ?? new Map<string, number>();
        versions.set(fingerprint, savingVersion);
        unconfirmedSaves.current = {
          revision: snapshot.revision,
          loadVersion: state.loadVersion,
          versionsByFingerprint: versions,
        };
      };
      let dispatched = false;
      let response: Awaited<ReturnType<typeof saveDraft>>;
      try {
        response = await saveDraft({
          input: {
            imageId,
            editSet: state.editSet,
            revision: snapshot.revision,
          },
          signal,
          saveGeneration,
          onDispatch: () => {
            dispatched = true;
          },
        });
      } catch (error) {
        const current = store.getState();
        if (current.version !== current.savedVersion) {
          if (
            getReloadSignal() === signal &&
            matchesDraftBase(current, state)
          ) {
            if (dispatched) rememberUnconfirmedSave();
            if (isCurrentGeneration()) {
              conflictRecoveryRevision.current = snapshot.revision;
              updateSaveIssue({
                type: 'failed',
                snapshot,
                retryOnReconnect:
                  !retryingFailure &&
                  (previousFailure?.retryOnReconnect ?? true) &&
                  isTransientSaveFailure(error, canReachServer()),
              });
            }
          }
          reportUnexpectedSave(saveGeneration);
        }
        return isCurrentGeneration()
          ? { type: 'save_failed', version: savingVersion }
          : { type: 'settled' };
      }
      if (response.type === 'abandoned') return { type: 'settled' };
      if (response.type === 'offline') return deferOffline();
      cacheCommittedDraft(response.draft);
      const current = store.getState();
      if (!matchesDraftBase(current, state) || getReloadSignal() !== signal)
        return { type: 'settled' };
      const { revision } = current;
      const acknowledgeSave = (savedVersion: number) => {
        // Edits made during this request can still need protection on the next revision.
        conflictRecoveryRevision.current =
          conflictRecoveryRevision.current === revision &&
          current.version > savedVersion
            ? response.draft.revision
            : null;
        updateSaveIssue(null);
        current.markSaved({
          base: state,
          version: savedVersion,
          revision: response.draft.revision,
        });
      };
      if (response.type === 'saved') {
        // A confirmed write advances the draft even after an interrupted departure.
        acknowledgeSave(savingVersion);
        return { type: 'settled' };
      }
      if (!isCurrentGeneration()) return { type: 'settled' };
      if (
        conflictRecoveryRevision.current === revision ||
        conflictProtection.keepLocal ||
        preserveConflict()
      ) {
        const fingerprint = editSetFingerprint(response.draft.editSet);
        if (fingerprint !== undefined) {
          if (fingerprint === editSetFingerprint(state.editSet)) {
            acknowledgeSave(savingVersion);
            return { type: 'settled' };
          }
          // A save can commit only the next revision of its base draft.
          if (response.draft.revision === revision + 1) {
            const savedVersion = versionsByFingerprint?.get(fingerprint);
            if (savedVersion !== undefined) {
              acknowledgeSave(savedVersion);
              return { type: 'rebased' };
            }
          }
        }
        updateSaveIssue(null);
        updateFailedReload({
          type: 'reload_failed',
          stage: 'conflict',
          revision,
          attempt: 1,
          repeated: false,
        });
        return { type: 'conflict_reload_failed', stage: 'conflict' };
      }
      updateSaveIssue(null);
      const outcome = applyLoadedDraft(response.draft, 'autosave');
      if (outcome.type === 'reload_failed') {
        updateFailedReload({
          type: 'reload_failed',
          stage: 'apply',
          revision,
          attempt: 1,
          repeated: false,
        });
        return { type: 'conflict_reload_failed', stage: 'apply' };
      }
      if (outcome.type === 'applied') {
        notifyDraftRecovery(() =>
          toast.info(t('rendering:editor.draftReloaded'))
        );
      }
      return { type: 'settled' };
    })();
    saveInFlight.current = { promise: attempt, conflictProtection };
    try {
      return await attempt;
    } finally {
      if (saveInFlight.current?.promise === attempt)
        saveInFlight.current = null;
    }
  };

  const retryConflictReloadAction = (): Promise<void> => {
    const signal = getReloadSignal();
    const failure = failedReloadRef.current;
    const { version, savedVersion, revision } = store.getState();
    if (!signal || signal.aborted || failure?.revision !== revision)
      return Promise.resolve();
    const inFlight = reloadInFlight.current;
    if (
      inFlight?.attempt.failure === failure &&
      isCurrentReload(inFlight.attempt)
    ) {
      return inFlight.promise;
    }
    const attempt: ConflictReloadAttempt = {
      failure,
      snapshot: { version, savedVersion, revision },
      signal,
      generation: generation.current,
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
    reloadInFlight.current = { attempt, promise };
    return promise;
  };

  const flushAction = async (
    expectedVersion: number
  ): Promise<FlushDraftOutcome> => {
    const saveGeneration = generation.current;
    let outcome: SaveDraftOutcome;
    do {
      // oxlint-disable-next-line no-await-in-loop -- the conflict supplies the next save's revision.
      outcome = await saveNow('explicit', saveGeneration, expectedVersion);
    } while (outcome.type === 'rebased');
    if (generation.current !== saveGeneration) return { type: 'draft_changed' };
    return match(outcome)
      .returnType<FlushDraftOutcome>()
      .with({ type: 'save_failed' }, () => ({ type: 'save_failed' }))
      .with(
        { type: 'conflict_reload_failed' },
        { type: 'offline' },
        { type: 'draft_changed' },
        (outcome) => outcome
      )
      .with({ type: 'settled' }, () => {
        const { version, savedVersion, revision } = store.getState();
        return version === expectedVersion && version === savedVersion
          ? { type: 'ready', snapshot: { version, revision } }
          : { type: 'draft_changed' };
      })
      .exhaustive();
  };

  const runAutomaticSave = (trigger: 'debounce' | 'reconnect') => {
    const saveGeneration = generation.current;
    void saveNow(trigger, saveGeneration).catch(() =>
      reportUnexpectedSave(saveGeneration)
    );
  };
  const runDebouncedSave = useEffectEvent(() => runAutomaticSave('debounce'));
  useEffect(() => {
    if (version === savedVersion || conflictReloadFailure) return;
    const timer = window.setTimeout(
      () => runDebouncedSave(),
      AUTOSAVE_DELAY_MS
    );
    return () => window.clearTimeout(timer);
  }, [version, savedVersion, revision, conflictReloadFailure]);

  const retryAfterReconnect = useEffectEvent(() => {
    const issue = saveIssueRef.current;
    if (
      !issue ||
      (issue.type === 'failed' && !issue.retryOnReconnect) ||
      !matchesDraftSnapshot(store.getState(), issue.snapshot)
    )
      return;
    runAutomaticSave('reconnect');
  });
  const protectOfflineEdits = useEffectEvent((state: DraftSnapshot) => {
    if (state.version !== state.savedVersion && !canReachServer()) {
      conflictRecoveryRevision.current = state.revision;
    }
  });
  useEffect(() => {
    // A draft can be edited offline and reconnect before its debounce fires.
    const unsubscribeStore = store.subscribe((state) => {
      const unconfirmed = unconfirmedSaves.current;
      if (
        unconfirmed &&
        (unconfirmed.revision !== state.revision ||
          unconfirmed.loadVersion !== state.loadVersion)
      ) {
        unconfirmedSaves.current = null;
      }
      protectOfflineEdits(state);
    });
    const unsubscribeOnline = onlineManager.subscribe((online) => {
      if (online) retryAfterReconnect();
      else protectOfflineEdits(store.getState());
    });
    protectOfflineEdits(store.getState());
    return () => {
      unsubscribeStore();
      unsubscribeOnline();
      unconfirmedSaves.current = null;
    };
  }, [store]);

  return {
    flushAction,
    retrySaveAction: async () => {
      const saveGeneration = generation.current;
      const outcome = await flushAction(store.getState().version).catch(() =>
        reportUnexpectedSave(saveGeneration)
      );
      if (outcome?.type === 'offline' && generation.current === saveGeneration)
        notifyDraftRecovery(() =>
          toast.info(t('rendering:editor.saveOffline'))
        );
    },
    hasFailedSave:
      saveIssue?.type === 'failed' &&
      matchesDraftSnapshot(
        { version, savedVersion, revision },
        saveIssue.snapshot
      ),
    discardUnsent: () => {
      const { version, revision } = store.getState();
      generation.current += 1;
      discardedVersion.current = version;
      conflictRecoveryRevision.current = revision;
      reload.reset();
    },
    requireReload: (stage: DraftReloadFeedback['stage']) =>
      updateFailedReload({
        type: 'reload_failed',
        stage,
        revision: store.getState().revision,
        attempt: 1,
        repeated: false,
      }),
    conflictReloadFailure,
    conflictReviewLoadVersion,
    isReloadingConflict,
    retryConflictReloadAction,
    version,
    isSaving,
    isDirty: version !== savedVersion,
  };
};
