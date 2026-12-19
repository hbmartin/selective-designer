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

import { notifyDraftRecovery } from './draft-recovery-notifications';
import type { RenderReview, SubmissionRejection } from './draft-session';
import type { EditorItem } from './editor-types';
import { canReachRenderingServer } from './rendering-connectivity';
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
export const RenderDialog = (props: {
  review: RenderReview | null;
  refreshStatus: 'checking' | 'failed' | null;
  onClose: () => void;
  imageId: ImageId;
  editSet: EditSet;
  draftLoadVersion: number;
  items: ReadonlyMap<string, EditorItem>;
  canReachServer?: () => boolean;
  isCurrentReview: (review: RenderReview) => boolean;
  onRejected: (review: RenderReview, reason: SubmissionRejection) => void;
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
  const open = props.review !== null;
  const editSet = props.review?.draft.editSet ?? props.editSet;
  const plan = useQuery({
    ...renderingQueries.plan({
      scopeKey,
      imageId: props.imageId,
      editSet: editSet,
      draftLoadVersion: props.draftLoadVersion,
    }),
    enabled: open,
    staleTime: 0,
  });
  // Query can run asynchronous lifecycle callbacks before the actual dispatch.
  const single = renderingQueries.submit();
  const multiple = renderingQueries.submitBatch();
  type Attempt = {
    review: RenderReview;
    selection: BatchSelection | null;
    isValid: () => boolean;
    reply?: Awaited<
      ReturnType<typeof single.mutationFn | typeof multiple.mutationFn>
    >;
  };
  const submit = useMutation({
    mutationKey: [...renderingQueries.all(), 'confirmReview'],
    networkMode: 'always',
    retry: false,
    mutationFn: async (attempt: Attempt) => {
      const { review, selection, isValid } = attempt;
      if (!isValid()) return { type: 'withdrawn' } as const;
      const input = {
        imageId: props.imageId,
        revision: review.draft.revision,
      };
      // Keep a confirmed reply even if a subsequent Query lifecycle callback throws.
      attempt.reply = await (selection
        ? multiple.mutationFn({ ...input, ...selection })
        : single.mutationFn(input));
      return attempt.reply;
    },
  });
  const [batch, setBatch] = useState<BatchSelection | null>(null);
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null);
  const [accepted, setAccepted] = useState<{
    latest: AcceptedRender;
    byInputs: ReadonlyMap<string, AcceptedRender>;
  } | null>(null);
  const [repeatInputs, setRepeatInputs] = useState<string | null>(null);
  const [isPending, startAction] = useTransition();
  const isBusy = isPending || submit.isPending;
  const actionInFlight = useRef(false);
  const inputs = hashKey([
    editSet,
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
  useLayoutEffect(() => {
    if (confirmingRepeat) repeatNotice.current?.focus();
  }, [confirmingRepeat]);
  const currentInputs = useRef(inputs);
  useLayoutEffect(() => {
    currentInputs.current = inputs;
  }, [inputs]);
  if (!open && repeatInputs !== null) setRepeatInputs(null);
  const placements = editSet.edits.flatMap((edit) =>
    edit.kind === 'placement' && findBatchPlacement(editSet, edit.id) === edit
      ? [edit]
      : []
  );
  const placeable = [...props.items.values()].filter(
    (item) => item.kind !== 'swatch' && item.ready
  );
  const placement = batch && findBatchPlacement(editSet, batch.placementEditId);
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

  const changeOpen = (next: boolean) => {
    if (!next) props.onClose();
  };

  const response = plan.data;
  const itemName = (editId: string) => {
    const edit = editSet.edits.find((e) => e.id === editId);
    return edit && 'itemId' in edit
      ? (props.items.get(edit.itemId)?.name ?? '')
      : '';
  };
  const canRender =
    response?.type === 'plan' &&
    response.plan.models.some((model) => model.decision === 'include');
  const canSubmit =
    isOnline &&
    !props.refreshStatus &&
    canRender &&
    plan.isSuccess &&
    !plan.isFetching &&
    open &&
    (!batch || (placement && batch.optionItemIds.length >= 2));

  const confirm = (repeat: boolean) => {
    if (!canSubmit || !canReachServer() || isBusy || actionInFlight.current)
      return;
    if (matchingAccepted && !repeat) {
      setRepeatInputs(inputs);
      return;
    }
    if (repeat && (!matchingAccepted || !confirmingRepeat)) return;
    const review = props.review;
    if (!review || !props.isCurrentReview(review)) return;
    if (repeat) dialogTitle.current?.focus();
    setRepeatInputs(null);
    setBatchNotice(null);
    actionInFlight.current = true;
    startAction(async () => {
      try {
        const attempt: Attempt = {
          review,
          selection: batch,
          isValid: () =>
            canReachServer() &&
            inputs === currentInputs.current &&
            props.isCurrentReview(review),
        };
        const outcome = await submit
          .mutateAsync(attempt)
          .catch((error: unknown) => {
            if (attempt.reply) return attempt.reply;
            throw error;
          });
        await match(outcome)
          .with({ type: 'withdrawn' }, () => {})
          .with({ type: 'submitted' }, async ({ renderIds }) => {
            const submission = { renderIds, batch: batch !== null };
            setAccepted((previous) => ({
              latest: submission,
              byInputs: new Map(previous?.byInputs).set(inputs, submission),
            }));
            notifyDraftRecovery(() =>
              toast.success(t('rendering:render.submitted'))
            );
            notifyDraftRecovery(() => {
              void queryClient
                .invalidateQueries({ queryKey: renderingQueries.all() })
                .catch(() => {});
            });
            if (props.isCurrentReview(review)) {
              changeOpen(false);
              props.onSubmitted(renderIds);
            }
          })
          .with(
            { type: 'batch_placement_missing' },
            { type: 'draft_out_of_date' },
            ({ type }) => props.onRejected(review, type)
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
      } finally {
        actionInFlight.current = false;
      }
    });
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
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
          {props.refreshStatus && (
            <p role="status" className="text-sm">
              {props.refreshStatus === 'checking'
                ? t('rendering:render.refreshing')
                : t('rendering:render.closeToRecover')}
            </p>
          )}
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
              batchNotice || !isOnline
                ? 'flex flex-col items-start gap-2 text-sm'
                : 'sr-only'
            }
          >
            <div
              role="status"
              aria-atomic="true"
              className={batchNotice || !isOnline ? undefined : 'sr-only'}
            >
              {!isOnline && <p>{t('rendering:render.offline')}</p>}
              {batchNotice && <p>{t(`rendering:render.${batchNotice}`)}</p>}
            </div>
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
            loading={isBusy}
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
