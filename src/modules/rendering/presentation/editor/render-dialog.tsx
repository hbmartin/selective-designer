import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangleIcon, CheckIcon, MinusCircleIcon } from 'lucide-react';
import { useLayoutEffect, useRef, useState, useTransition } from 'react';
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

import type { EditorItem } from './editor-types';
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

export const RenderDialog = (props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  imageId: ImageId;
  editSet: EditSet;
  draftVersion: number;
  draftLoadVersion: number;
  items: ReadonlyMap<string, EditorItem>;
  flushAction: (expectedVersion: number) => Promise<FlushDraftOutcome>;
  reloadDraftAction: (snapshot: DraftSubmissionSnapshot) => Promise<void>;
  onSubmitted: (renderIds: string[]) => void;
}) => {
  const { t } = useTranslation(['rendering']);
  const scopeKey = useCurrentScopeKey();
  const queryClient = useQueryClient();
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
  const submit = useMutation(renderingQueries.submit());
  const submitBatch = useMutation(renderingQueries.submitBatch());
  const [batch, setBatch] = useState<BatchSelection | null>(null);
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null);
  const [draftChanged, setDraftChanged] = useState(false);
  const [failedLoadVersion, setFailedLoadVersion] = useState<number | null>(
    null
  );
  const [isPending, startAction] = useTransition();
  const actionInFlight = useRef(false);
  const dialogSession = useRef(0);
  const currentBatch = useRef(batch);
  useLayoutEffect(() => {
    currentBatch.current = batch;
  }, [batch]);
  useLayoutEffect(
    () => () => {
      dialogSession.current += 1;
    },
    []
  );
  const reloadFailed = failedLoadVersion === props.draftLoadVersion;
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
  const notice =
    batchNotice ?? (draftChanged || reloadFailed ? 'outOfDate' : null);

  const describeProblem = (response: RecipeProblemResponse) => {
    const { problem } = response;
    return t(`rendering:render.problem.${problem.type}`, {
      item: problem.type === 'item_not_ready' ? problem.itemName : '',
    });
  };

  const refreshDraft = async (snapshot: DraftSubmissionSnapshot) => {
    try {
      await props.reloadDraftAction(snapshot);
    } catch {
      setFailedLoadVersion(props.draftLoadVersion);
    }
  };

  const runAction = (action: () => Promise<void>) => {
    if (actionInFlight.current || isPending) return;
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
    runAction(async () => {
      try {
        const flushed = await props.flushAction(props.draftVersion);
        if (flushed.type === 'ready') await refreshDraft(flushed.snapshot);
      } catch {
        setFailedLoadVersion(props.draftLoadVersion);
      }
    });
  };

  const changeOpen = (open: boolean) => {
    if (!open) {
      dialogSession.current += 1;
      setDraftChanged(false);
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
    canRender &&
    plan.isSuccess &&
    !plan.isFetching &&
    !reloadFailed &&
    (!batch || (placement && batch.optionItemIds.length >= 2));

  const confirm = () => {
    if (!canSubmit || isPending || actionInFlight.current) return;
    const session = dialogSession.current;
    setDraftChanged(false);
    setBatchNotice(null);
    runAction(async () => {
      try {
        const flushed = await props.flushAction(props.draftVersion);
        if (session !== dialogSession.current || batch !== currentBatch.current)
          return;
        if (flushed.type === 'draft_changed') {
          setDraftChanged(true);
          return;
        }
        const { snapshot } = flushed;
        const input = { imageId: props.imageId, revision: snapshot.revision };
        const outcome = batch
          ? await submitBatch.mutateAsync({ ...input, ...batch })
          : await submit.mutateAsync(input);
        await match(outcome)
          .with({ type: 'submitted' }, async ({ renderIds }) => {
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
          .with({ type: 'batch_placement_missing' }, async () => {
            setBatch(null);
            setBatchNotice('batchPlacementUnavailable');
            await refreshDraft(snapshot);
          })
          .with({ type: 'draft_out_of_date' }, async () => {
            setDraftChanged(true);
            await refreshDraft(snapshot);
          })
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
        className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg"
        data-testid="render-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('rendering:render.title')}</DialogTitle>
          <DialogDescription className="sr-only">
            {t('rendering:render.title')}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4 overflow-y-auto">
          {notice && (
            <div className="flex flex-col items-start gap-2 text-sm">
              <p role="status">{t(`rendering:render.${notice}`)}</p>
              {reloadFailed && (
                <>
                  <p className="text-destructive-text" role="alert">
                    {t('rendering:render.reloadFailed')}
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isPending}
                    onClick={retryReload}
                  >
                    {t('rendering:render.reloadDraft')}
                  </Button>
                </>
              )}
            </div>
          )}
          {plan.isError ? (
            <div className="flex flex-col items-start gap-2 text-sm">
              <p className="text-destructive-text" role="alert">
                {t('rendering:render.planFailed')}
              </p>
              <Button
                size="sm"
                variant="secondary"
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
                    disabled={isPending}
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
                  <fieldset
                    className="flex flex-col gap-1"
                    disabled={isPending}
                  >
                    <legend className="text-xs text-muted-foreground">
                      {t('rendering:render.batchOptions')}
                    </legend>
                    {placeable.map((item) => (
                      <Checkbox
                        key={item.id}
                        checked={batch.optionItemIds.includes(item.id)}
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
              disabled={isPending}
              onClick={() => {
                setBatch(null);
                setBatchNotice(null);
              }}
            >
              {t('rendering:render.single')}
            </Button>
          )}
          <Button
            onClick={confirm}
            disabled={!canSubmit}
            loading={isPending || submit.isPending || submitBatch.isPending}
            data-testid="render-submit"
          >
            {batch && batch.optionItemIds.length < 2
              ? t('rendering:render.chooseBatchOptions')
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
