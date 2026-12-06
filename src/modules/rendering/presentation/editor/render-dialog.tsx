import {
  hashKey,
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { AlertTriangleIcon, CheckIcon, MinusCircleIcon } from 'lucide-react';
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { match } from 'ts-pattern';

import { useFocusAfterButtonRemoval } from '@/platform/hooks/use-focus-after-button-removal';

import { Button } from '@/platform/components/ui/button';
import { Checkbox } from '@/platform/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/platform/components/ui/dialog';
import { Spinner } from '@/platform/components/ui/spinner';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { notifyDraftRecovery } from './draft-recovery-notifications';
import { DraftReloadNotice } from './draft-reload-notice';
import type {
  DraftReloadFailure,
  DraftReloadFeedback,
  DraftReloadOutcome,
  EditorItem,
} from './editor-types';
import {
  canReachRenderingServer,
  whileRenderingServerReachable,
} from './rendering-connectivity';
import type {
  DraftSubmissionSnapshot,
  FlushDraftOutcome,
} from './use-draft-autosave';
import { renderingQueries } from '../wired-queries';
import {
  type EditSet,
  findBatchPlacement,
  MAX_BATCH_OPTIONS,
} from '../../domain/edit-set';
import { MODEL_CATALOG } from '../../domain/model-catalog';
import type { RecipeProblemResponse } from '../../transport/http/rendering-handlers';

const nativeSelectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';

type BatchSelection = { placementEditId: string; optionItemIds: string[] };
type BatchNotice = 'batchPlacementUnavailable' | 'batchOptionsUnavailable';
type AcceptedRender = { renderIds: string[]; batch: boolean };
type SubmissionRejection = 'draft_out_of_date' | 'batch_placement_missing';
type ReloadTrigger = 'submission' | 'retry';

export const RenderDialog = (props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  imageId: ImageId;
  editSet: EditSet;
  draftVersion: number;
  draftRevision: number;
  draftLoadVersion: number;
  items: ReadonlyMap<string, EditorItem>;
  canReachServer?: () => boolean;
  flushAction: (expectedVersion: number) => Promise<FlushDraftOutcome>;
  isCurrentDraftSnapshot: (snapshot: DraftSubmissionSnapshot) => boolean;
  getReloadSignal: () => AbortSignal | null;
  reloadDraftAction: (
    snapshot: DraftSubmissionSnapshot,
    signal: AbortSignal | null,
    trigger: ReloadTrigger
  ) => Promise<DraftReloadOutcome>;
  autosaveRecovery?: {
    failure: DraftReloadFeedback | null;
    isReloading: boolean;
    reloadAction: () => Promise<void>;
    reviewLoadVersion: number | null;
  };
  onSubmitted: (renderIds: string[]) => void;
}) => {
  const { t } = useTranslation(['rendering']);
  const scopeKey = useCurrentScopeKey();
  const queryClient = useQueryClient();
  const canReachServer = props.canReachServer ?? canReachRenderingServer;
  const isOnline = useSyncExternalStore(
    onlineManager.subscribe,
    canReachServer,
    () => true
  );
  const plan = useQuery({
    ...renderingQueries.plan({
      scopeKey,
      imageId: props.imageId,
      editSet: props.editSet,
      draftLoadVersion: props.draftLoadVersion,
    }),
    enabled: props.open,
    staleTime: 0,
  });
  // A paid confirmation must never be queued for reconnect.
  const submit = useMutation({
    ...renderingQueries.submit(),
    networkMode: 'always',
    retry: false,
  });
  const submitBatch = useMutation({
    ...renderingQueries.submitBatch(),
    networkMode: 'always',
    retry: false,
  });
  const [batch, setBatch] = useState<BatchSelection | null>(null);
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null);
  const [inlineRejectionId, setInlineRejectionId] = useState<symbol | null>(
    null
  );
  const [draftChanged, setDraftChanged] = useState(false);
  const [reviewLoadVersion, setReviewLoadVersion] = useState<number | null>(
    null
  );
  const [reviewedConflictLoadVersion, setReviewedConflictLoadVersion] =
    useState<number | null>(null);
  const [failedReload, setFailedReload] = useState<DraftReloadFeedback | null>(
    null
  );
  const [accepted, setAccepted] = useState<{
    latest: AcceptedRender;
    byInputs: ReadonlyMap<string, AcceptedRender>;
  } | null>(null);
  const [repeatInputs, setRepeatInputs] = useState<string | null>(null);
  const [isPending, startAction] = useTransition();
  const isBusy = isPending || props.autosaveRecovery?.isReloading === true;
  const actionInFlight = useRef(false);
  const dialogSession = useRef(0);
  const seenConflictReviewLoadVersion = useRef<number | null>(null);
  const pendingRejectionToast = useRef<{
    id: symbol;
    type: SubmissionRejection;
    show: () => void;
  } | null>(null);
  const conflictFailure = props.autosaveRecovery?.failure;
  const reloadFailure =
    conflictFailure ??
    (failedReload?.revision === props.draftRevision ? failedReload : null);
  const shouldReviewConflictReload =
    props.autosaveRecovery?.reviewLoadVersion === props.draftLoadVersion &&
    reviewedConflictLoadVersion !== props.draftLoadVersion;
  const showDraftNotice =
    !reloadFailure &&
    (draftChanged ||
      reviewLoadVersion === props.draftLoadVersion ||
      shouldReviewConflictReload);
  useLayoutEffect(() => {
    if (props.open && showDraftNotice && shouldReviewConflictReload) {
      seenConflictReviewLoadVersion.current = props.draftLoadVersion;
    }
  }, [
    props.open,
    props.draftLoadVersion,
    showDraftNotice,
    shouldReviewConflictReload,
  ]);
  const inputs = hashKey([
    props.editSet,
    batch && {
      placementEditId: batch.placementEditId,
      optionItemIds: [...batch.optionItemIds].sort(),
    },
  ]);
  const matchingAccepted = accepted?.byInputs.get(inputs);
  const visibleAccepted = matchingAccepted ?? accepted?.latest;
  if (repeatInputs !== null && repeatInputs !== inputs) setRepeatInputs(null);
  const confirmingRepeat = repeatInputs === inputs;
  const repeatNoticeId = useId();
  const repeatNotice = useRef<HTMLParagraphElement>(null);
  const renderButton = useRef<HTMLButtonElement>(null);
  const dialogTitle = useRef<HTMLHeadingElement>(null);
  const dialogContent = useRef<HTMLDivElement>(null);
  const reloadButtonRef = useFocusAfterButtonRemoval(dialogTitle, {
    enabled: props.open,
    container: dialogContent,
  });
  useLayoutEffect(() => {
    if (confirmingRepeat) repeatNotice.current?.focus();
  }, [confirmingRepeat]);
  const currentInputs = useRef(inputs);
  useLayoutEffect(() => {
    currentInputs.current = inputs;
  }, [inputs]);
  useLayoutEffect(() => {
    const pending = pendingRejectionToast.current;
    if (!props.open || !pending || pending.id !== inlineRejectionId) return;
    const showedNotice =
      pending.type === 'draft_out_of_date'
        ? showDraftNotice
        : batchNotice === 'batchPlacementUnavailable';
    if (showedNotice) pendingRejectionToast.current = null;
  }, [batchNotice, inlineRejectionId, props.open, showDraftNotice]);
  useLayoutEffect(
    () => () => {
      dialogSession.current += 1;
      pendingRejectionToast.current?.show();
    },
    []
  );
  const placements = props.editSet.edits.flatMap((edit) =>
    edit.kind === 'placement' &&
    findBatchPlacement(props.editSet, edit.id) === edit
      ? [edit]
      : []
  );
  const placeable = [...props.items.values()].filter(
    (item) => item.kind !== 'swatch' && item.ready
  );
  const placement =
    batch && findBatchPlacement(props.editSet, batch.placementEditId);
  if (batch && !placement) {
    setBatch(null);
    setBatchNotice('batchPlacementUnavailable');
  } else if (batch) {
    const optionItemIds = batch.optionItemIds.filter((id) =>
      placeable.some((item) => item.id === id)
    );
    if (optionItemIds.length !== batch.optionItemIds.length) {
      setBatch({ ...batch, optionItemIds });
      setBatchNotice('batchOptionsUnavailable');
    }
  }
  const describeProblem = (response: RecipeProblemResponse) => {
    const { problem } = response;
    return t(`rendering:render.problem.${problem.type}`, {
      item: problem.type === 'item_not_ready' ? problem.itemName : '',
    });
  };

  const recordReloadFailure = (
    failure: DraftReloadFailure,
    trigger: ReloadTrigger
  ) => {
    setFailedReload((previous) => ({
      ...failure,
      attempt: (previous?.attempt ?? 0) + 1,
      repeated:
        trigger === 'retry' &&
        previous?.revision === failure.revision &&
        previous.stage === failure.stage,
    }));
  };

  const refreshDraft = async (
    snapshot: DraftSubmissionSnapshot,
    trigger: ReloadTrigger,
    signal: AbortSignal | null
  ): Promise<DraftReloadOutcome> => {
    const isActive = () =>
      signal !== null && props.getReloadSignal() === signal;
    if (trigger === 'retry' && !isActive()) return { type: 'superseded' };
    let outcome: DraftReloadOutcome;
    try {
      outcome = await props.reloadDraftAction(snapshot, signal, trigger);
    } catch (error) {
      outcome =
        isActive() && props.isCurrentDraftSnapshot(snapshot)
          ? {
              type: 'reload_failed',
              stage: 'unexpected',
              revision: snapshot.revision,
            }
          : { type: 'superseded' };
      notifyDraftRecovery(() =>
        frontendLogger.error('rendering.draft.reload.error', {
          error,
          details: { outcome: outcome.type, source: 'dialog' },
        })
      );
    }
    if (!isActive()) return { type: 'superseded' };
    if (outcome.type === 'applied') {
      setFailedReload(null);
      if (outcome.changed) setReviewLoadVersion(outcome.loadVersion);
    }
    if (outcome.type === 'reload_failed') recordReloadFailure(outcome, trigger);
    return outcome;
  };

  const recoverRejectedSubmission = async (
    type: SubmissionRejection,
    snapshot: DraftSubmissionSnapshot,
    session: number
  ) => {
    const signal = props.getReloadSignal();
    const isCurrentSession = () =>
      signal !== null &&
      props.getReloadSignal() === signal &&
      session === dialogSession.current;
    const rejectionId = Symbol();
    pendingRejectionToast.current = {
      id: rejectionId,
      type,
      show: () => {
        pendingRejectionToast.current = null;
        toast.info(
          type === 'draft_out_of_date'
            ? t('rendering:render.submissionDraftOutOfDate')
            : t('rendering:render.submissionPlacementMissing')
        );
      },
    };
    if (!isCurrentSession()) pendingRejectionToast.current.show();
    else if (type === 'batch_placement_missing') {
      setBatch(null);
      setBatchNotice('batchPlacementUnavailable');
      setInlineRejectionId(rejectionId);
    }
    const reloaded = await refreshDraft(snapshot, 'submission', signal);
    if (type !== 'draft_out_of_date' || !isCurrentSession()) return;
    if (reloaded.type === 'applied') {
      setDraftChanged(true);
      setInlineRejectionId(rejectionId);
    } else pendingRejectionToast.current?.show();
  };

  const runAction = (action: () => Promise<void>) => {
    if (actionInFlight.current || isBusy) return;
    actionInFlight.current = true;
    startAction(async () => {
      try {
        await action();
      } finally {
        actionInFlight.current = false;
      }
    });
  };

  const retryReload = () => {
    if (props.autosaveRecovery?.failure) {
      if (!actionInFlight.current && !isBusy)
        void props.autosaveRecovery.reloadAction();
      return;
    }
    runAction(async () => {
      const signal = props.getReloadSignal();
      if (!signal || signal.aborted) return;
      let flushed: FlushDraftOutcome;
      try {
        flushed = await whileRenderingServerReachable(canReachServer, () =>
          props.flushAction(props.draftVersion)
        );
      } catch {
        if (props.getReloadSignal() === signal)
          toast.error(t('rendering:editor.saveFailed'));
        return;
      }
      if (props.getReloadSignal() !== signal) return;
      await match(flushed)
        .with({ type: 'offline' }, () => {
          recordReloadFailure(
            {
              type: 'reload_failed',
              stage: 'fetch',
              revision: props.draftRevision,
            },
            'retry'
          );
        })
        .with({ type: 'ready' }, ({ snapshot }) =>
          refreshDraft(snapshot, 'retry', signal)
        )
        .with(
          { type: 'draft_changed' },
          { type: 'conflict_reload_failed' },
          { type: 'save_failed' },
          () => {}
        )
        .exhaustive();
    });
  };

  const changeOpen = (open: boolean) => {
    if (!open) {
      const seenConflictReview = seenConflictReviewLoadVersion.current;
      if (seenConflictReview !== null) {
        setReviewedConflictLoadVersion(seenConflictReview);
        seenConflictReviewLoadVersion.current = null;
      }
      dialogSession.current += 1;
      pendingRejectionToast.current?.show();
      setDraftChanged(false);
      setRepeatInputs(null);
    }
    props.onOpenChange(open);
  };

  const response = plan.data;
  const itemName = (editId: string) => {
    const edit = props.editSet.edits.find((e) => e.id === editId);
    return edit && 'itemId' in edit
      ? (props.items.get(edit.itemId)?.name ?? '')
      : '';
  };
  const canRender =
    response?.type === 'plan' &&
    response.plan.models.some((model) => model.decision === 'include');
  const canSubmit =
    isOnline &&
    canRender &&
    plan.isSuccess &&
    !plan.isFetching &&
    !reloadFailure &&
    (!batch || (placement && batch.optionItemIds.length >= 2));

  const confirm = (repeat: boolean) => {
    if (!canSubmit || !canReachServer() || isBusy || actionInFlight.current)
      return;
    if (matchingAccepted && !repeat) {
      setRepeatInputs(inputs);
      return;
    }
    if (repeat && (!matchingAccepted || !confirmingRepeat)) return;
    const session = dialogSession.current;
    if (repeat) dialogTitle.current?.focus();
    pendingRejectionToast.current = null;
    setInlineRejectionId(null);
    setRepeatInputs(null);
    setDraftChanged(false);
    setBatchNotice(null);
    runAction(async () => {
      try {
        const flushed = await whileRenderingServerReachable(
          canReachServer,
          () => props.flushAction(props.draftVersion)
        );
        if (session !== dialogSession.current) return;
        const snapshot = match(
          canReachServer() ? flushed : ({ type: 'offline' } as const)
        )
          .with({ type: 'offline' }, () => {
            toast.info(t('rendering:render.connectionLost'));
            return null;
          })
          .with({ type: 'draft_changed' }, () => {
            setDraftChanged(true);
            return null;
          })
          .with(
            { type: 'conflict_reload_failed' },
            { type: 'save_failed' },
            () => null
          )
          .with({ type: 'ready' }, ({ snapshot }) => snapshot)
          .exhaustive();
        if (!snapshot) return;
        if (inputs !== currentInputs.current) return;
        setReviewLoadVersion(null);
        if (shouldReviewConflictReload)
          setReviewedConflictLoadVersion(props.draftLoadVersion);
        const input = { imageId: props.imageId, revision: snapshot.revision };
        const outcome = batch
          ? await submitBatch.mutateAsync({ ...input, ...batch })
          : await submit.mutateAsync(input);
        await match(outcome)
          .with({ type: 'submitted' }, async ({ renderIds }) => {
            const submission = { renderIds, batch: batch !== null };
            setAccepted((previous) => ({
              latest: submission,
              byInputs: new Map(previous?.byInputs).set(inputs, submission),
            }));
            const refresh = queryClient.invalidateQueries({
              queryKey: renderingQueries.all(),
            });
            toast.success(t('rendering:render.submitted'));
            if (session !== dialogSession.current) return;
            await refresh;
            if (session === dialogSession.current) {
              changeOpen(false);
              props.onSubmitted(renderIds);
            }
          })
          .with(
            { type: 'batch_placement_missing' },
            { type: 'draft_out_of_date' },
            ({ type }) => recoverRejectedSubmission(type, snapshot, session)
          )
          .with({ type: 'no_models_can_render' }, () => {
            toast.error(t('rendering:render.noModels'));
          })
          .with({ type: 'problem' }, (problem) => {
            toast.error(describeProblem(problem));
          })
          .exhaustive();
      } catch {
        toast.error(t('rendering:render.failed'));
      }
    });
  };

  return (
    <Dialog open={props.open} onOpenChange={changeOpen}>
      <DialogContent
        ref={dialogContent}
        className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg"
        data-testid="render-dialog"
      >
        <DialogHeader>
          <DialogTitle ref={dialogTitle} tabIndex={-1}>
            {t('rendering:render.title')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t('rendering:render.title')}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4 overflow-y-auto">
          {visibleAccepted && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
              <p role="status">
                {visibleAccepted.batch
                  ? t('rendering:render.previousBatchSubmitted', {
                      count: visibleAccepted.renderIds.length,
                    })
                  : t('rendering:render.previousSubmitted')}
              </p>
              <Button
                size="sm"
                variant="secondary"
                disabled={isPending}
                onClick={() => {
                  changeOpen(false);
                  props.onSubmitted(visibleAccepted.renderIds);
                }}
              >
                {t('rendering:render.viewRenders')}
              </Button>
            </div>
          )}
          {confirmingRepeat && (
            <div className="flex flex-col gap-3 rounded-lg border p-3 text-sm">
              <p id={repeatNoticeId} ref={repeatNotice} tabIndex={-1}>
                {t('rendering:render.repeatCharge')}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setRepeatInputs(null);
                    requestAnimationFrame(() => renderButton.current?.focus());
                  }}
                >
                  {t('rendering:render.cancelRepeat')}
                </Button>
                <Button
                  onClick={() => confirm(true)}
                  aria-describedby={repeatNoticeId}
                  disabled={!canSubmit || isBusy}
                >
                  {t('rendering:render.confirmRepeat')}
                </Button>
              </div>
            </div>
          )}
          <div
            className={
              batchNotice || showDraftNotice || reloadFailure || !isOnline
                ? 'flex flex-col items-start gap-2 text-sm'
                : 'sr-only'
            }
          >
            <div
              role="status"
              aria-atomic="true"
              className={
                batchNotice || showDraftNotice || !isOnline
                  ? undefined
                  : 'sr-only'
              }
            >
              {!isOnline && <p>{t('rendering:render.offline')}</p>}
              {batchNotice && <p>{t(`rendering:render.${batchNotice}`)}</p>}
              {showDraftNotice && <p>{t('rendering:render.outOfDate')}</p>}
            </div>
            {reloadFailure && (
              <DraftReloadNotice
                failure={reloadFailure}
                loading={isBusy}
                onReload={retryReload}
                replacesUnsavedChanges={!!conflictFailure}
                ref={reloadButtonRef}
              />
            )}
          </div>
          {plan.isError ? (
            <div className="flex flex-col items-start gap-2 text-sm">
              <p className="text-destructive-text" role="alert">
                {t('rendering:render.planFailed')}
              </p>
              <Button
                size="sm"
                variant="secondary"
                disabled={isBusy}
                loading={plan.isFetching}
                onClick={() => void plan.refetch()}
              >
                {t('rendering:render.retryPlan')}
              </Button>
            </div>
          ) : !response ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> {t('rendering:render.checking')}
            </p>
          ) : response.type === 'problem' ? (
            <p className="text-sm text-destructive-text">
              {describeProblem(response)}
            </p>
          ) : (
            <>
              <ul
                className="flex flex-col gap-1"
                aria-label={t('rendering:render.title')}
              >
                {response.plan.models.map((model) => (
                  <li
                    key={model.modelId}
                    className="flex items-start gap-2 text-sm"
                    data-testid="plan-model"
                    data-decision={model.decision}
                  >
                    {model.decision === 'include' ? (
                      <CheckIcon className="mt-0.5 size-4 text-status-positive-foreground" />
                    ) : (
                      <MinusCircleIcon className="mt-0.5 size-4 text-muted-foreground" />
                    )}
                    <span className="flex flex-col">
                      <span className="font-medium">
                        {t(`rendering:models.${model.modelId}`)}{' '}
                        <span className="font-normal text-muted-foreground">
                          {model.decision === 'include'
                            ? t('rendering:render.willRender')
                            : t('rendering:render.skipped')}
                        </span>
                      </span>
                      {model.decision === 'skip' && (
                        <span className="text-xs text-muted-foreground">
                          {t('rendering:render.tooManyReferences', {
                            references: model.references,
                            limit: model.limit,
                          })}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {response.plan.warnings.length > 0 && (
                <section className="flex flex-col gap-1 rounded-md bg-status-warning p-2 text-xs text-status-warning-foreground">
                  <h3 className="flex items-center gap-1 font-medium">
                    <AlertTriangleIcon className="size-3.5" />
                    {t('rendering:render.smallItems')}
                  </h3>
                  {response.plan.warnings.map((warning) => (
                    <p key={`${warning.editId}-${warning.modelId}`}>
                      {t('rendering:render.smallItem', {
                        item: itemName(warning.editId),
                        width: warning.sizePx.width,
                        height: warning.sizePx.height,
                        model: MODEL_CATALOG[warning.modelId].displayName,
                        minWidth: warning.minPx.width,
                        minHeight: warning.minPx.height,
                      })}
                    </p>
                  ))}
                </section>
              )}
              {!canRender && (
                <p className="text-sm text-destructive-text">
                  {t('rendering:render.noModels')}
                </p>
              )}
            </>
          )}
          {placements.length > 0 && (placeable.length >= 2 || batch) && (
            <details className="rounded-lg border p-3 text-sm">
              <summary className="cursor-pointer font-medium">
                {t('rendering:render.batch')}
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">
                    {t('rendering:render.batchPlacement')}
                  </span>
                  <select
                    className={nativeSelectClass}
                    value={batch?.placementEditId ?? ''}
                    disabled={isBusy}
                    onChange={(event) => {
                      const edit = placements.find(
                        (p) => p.id === event.target.value
                      );
                      setBatchNotice(null);
                      setBatch(
                        edit
                          ? {
                              placementEditId: edit.id,
                              optionItemIds: placeable.some(
                                (item) => item.id === edit.itemId
                              )
                                ? [edit.itemId]
                                : [],
                            }
                          : null
                      );
                    }}
                  >
                    <option value="">{t('rendering:render.single')}</option>
                    {placements.map((edit) => (
                      <option key={edit.id} value={edit.id}>
                        {props.items.get(edit.itemId)?.name ?? edit.itemId}
                      </option>
                    ))}
                  </select>
                </label>
                {batch && (
                  <fieldset className="flex flex-col gap-1">
                    <legend className="text-xs text-muted-foreground">
                      {t('rendering:render.batchOptions')}
                    </legend>
                    {placeable.map((item) => (
                      <Checkbox
                        key={item.id}
                        checked={batch.optionItemIds.includes(item.id)}
                        disabled={isBusy}
                        onCheckedChange={(checked) => {
                          const optionItemIds = checked
                            ? [...batch.optionItemIds, item.id].slice(
                                0,
                                MAX_BATCH_OPTIONS
                              )
                            : batch.optionItemIds.filter(
                                (id) => id !== item.id
                              );
                          setBatch({ ...batch, optionItemIds });
                        }}
                      >
                        {item.name}
                      </Checkbox>
                    ))}
                  </fieldset>
                )}
              </div>
            </details>
          )}
        </DialogBody>
        <DialogFooter>
          {batch && (
            <Button
              variant="secondary"
              disabled={isBusy}
              onClick={() => {
                setBatch(null);
                setBatchNotice(null);
              }}
            >
              {t('rendering:render.single')}
            </Button>
          )}
          <Button
            ref={renderButton}
            onClick={() => confirm(false)}
            disabled={!canSubmit || confirmingRepeat}
            loading={isBusy || submit.isPending || submitBatch.isPending}
            data-testid="render-submit"
          >
            {batch && batch.optionItemIds.length < 2
              ? t('rendering:render.chooseBatchOptions')
              : matchingAccepted
                ? t('rendering:render.renderAgain')
                : batch
                  ? t('rendering:render.submitBatch', {
                      count: batch.optionItemIds.length,
                    })
                  : t('rendering:render.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
