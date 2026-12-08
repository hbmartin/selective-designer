import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  AlertTriangleIcon,
  PackageIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
  ScissorsIcon,
  Trash2Icon,
} from 'lucide-react';
import { type RefCallback, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useMergeRefs } from 'react-merge-refs';
import { toast } from 'sonner';

import {
  neighboursInFocusOrder,
  trackFocusThroughPortals,
  useFocusAfterRemoval,
} from '@/platform/hooks/use-focus-after-removal';
import { useHydrated } from '@/platform/hooks/use-hydrated';

import { Badge } from '@/platform/components/ui/badge';
import { Button } from '@/platform/components/ui/button';
import { EmptyState } from '@/platform/components/ui/empty-state';
import { LiveStatus } from '@/platform/components/ui/live-status';
import { Skeleton } from '@/platform/components/ui/skeleton';
import { Spinner } from '@/platform/components/ui/spinner';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { DesignId } from '@/modules/kernel/domain/ids';

import {
  CutoutEditorDialog,
  CutoutEditorTrigger,
} from './cutout-editor-dialog';
import { groupByCategory } from './group-items';
import { ItemFormDialog } from './item-form-dialog';
import { SourcePhotos } from './source-photos';
import { type CutoutEditor, useCutoutEditor } from './use-cutout-editor';
import { moodboardQueries } from './wired-queries';
import type { ItemView } from '../application/use-cases/item-view';

const POLL_MS = 1500;
const EXPIRED_ATTEMPT_POLL_MS = 15_000;

const CARD_SELECTOR = '[data-moodboard-card]';
const CUTOUT_TRIGGER_SELECTOR = '[data-moodboard-cutout]';
const EDIT_SELECTOR = '[data-moodboard-edit]';

const ItemCard = ({
  item,
  designId,
  cardRemovalRef,
  cutoutEditor,
}: {
  item: ItemView;
  designId: DesignId;
  cardRemovalRef: RefCallback<HTMLLIElement>;
  cutoutEditor: CutoutEditor;
}) => {
  const { t } = useTranslation(['moodboard']);
  const card = useRef<HTMLLIElement>(null);
  const cardRef = useMergeRefs([cardRemovalRef, card]);
  const retryCutoutRef = useFocusAfterRemoval<HTMLButtonElement>(card);
  // The trigger goes away when the cut-out is no longer ready, while the card
  // stays: focus moves to the card's Edit button, as after the editor closes.
  const cutoutTriggerRef = useFocusAfterRemoval<HTMLButtonElement>(card, {
    findReplacement: () =>
      card.current?.querySelector<HTMLButtonElement>(EDIT_SELECTOR),
  });
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: moodboardQueries.all() });
  const remove = useMutation({
    ...moodboardQueries.removeItem(),
    onSuccess: async () => {
      toast.success(t('moodboard:panel.removed'));
      await invalidate();
    },
  });
  const retry = useMutation({
    ...moodboardQueries.retryCutout(),
    onSettled: invalidate,
  });
  const status = item.currentVersion.cutoutStatus;
  const imageUrl = item.cutoutUrl ?? item.photoUrl;

  return (
    // The Edit dialog portals out of the card. Tracking focus in it lets the
    // panel recover focus when a refresh removes or moves the card while the
    // dialog is open or closing. The cut-out editor belongs to the panel.
    <li
      ref={cardRef}
      {...trackFocusThroughPortals}
      tabIndex={-1}
      className="flex flex-col gap-1.5 rounded-lg border bg-card p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      data-moodboard-card
      data-item-id={item.id}
      data-testid="moodboard-item"
      data-cutout-status={status}
    >
      <div className="relative aspect-square overflow-hidden rounded-md bg-transparency-grid">
        <img
          src={imageUrl}
          alt={item.name}
          draggable={false}
          className="size-full object-contain"
        />
        {status === 'pending' && !item.cutoutRetryable && (
          <div className="absolute inset-0 flex items-center justify-center gap-1 bg-background/70 text-xs">
            <Spinner />
            {t('moodboard:panel.removingBackground')}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1">
        <span className="truncate text-xs font-medium" title={item.name}>
          {item.name}
        </span>
        <Badge variant="secondary" className="ml-auto shrink-0 text-2xs">
          {t(`moodboard:kinds.${item.kind}`)}
        </Badge>
      </div>
      {item.vendor && (
        <span className="truncate text-xs text-muted-foreground">
          {item.vendor}
        </span>
      )}
      {item.cutoutRetryable && (
        <div className="flex items-center gap-1 text-xs text-destructive-text">
          <AlertTriangleIcon className="size-3" />
          {status === 'pending'
            ? t('moodboard:panel.cutoutDelayed')
            : t('moodboard:panel.cutoutFailed')}
          <Button
            size="xs"
            variant="ghost"
            focusableWhenDisabled
            loading={retry.isPending}
            ref={retryCutoutRef}
            onClick={() => retry.mutate({ itemId: item.id })}
          >
            <RotateCwIcon />
            {t('moodboard:panel.retry')}
          </Button>
        </div>
      )}
      <div className="flex gap-1">
        <ItemFormDialog designId={designId} item={item}>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t('moodboard:panel.edit')}
            data-moodboard-edit
          >
            <PencilIcon />
          </Button>
        </ItemFormDialog>
        {item.kind !== 'swatch' && status === 'ready' && (
          <CutoutEditorTrigger editor={cutoutEditor} itemId={item.id}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t('moodboard:panel.correctCutout')}
              ref={cutoutTriggerRef}
            >
              <ScissorsIcon />
            </Button>
          </CutoutEditorTrigger>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          aria-label={t('moodboard:panel.remove')}
          focusableWhenDisabled
          loading={remove.isPending}
          onClick={() => remove.mutate({ itemId: item.id })}
        >
          <Trash2Icon />
        </Button>
      </div>
    </li>
  );
};

/** A design's mood board: items by category, plus source photos to extract from. */
export const MoodboardPanel = (props: { designId: DesignId }) => {
  const { t } = useTranslation(['moodboard']);
  const scopeKey = useCurrentScopeKey();
  const itemsOptions = moodboardQueries.byDesign({
    scopeKey,
    designId: props.designId,
  });
  const itemsQuery = useQuery({
    ...itemsOptions,
    refetchInterval: (query) => {
      const pending = query.state.data?.filter(
        (item) => item.currentVersion.cutoutStatus === 'pending'
      );
      if (!pending?.length) return false;
      return pending.every((item) => item.cutoutRetryable)
        ? EXPIRED_ATTEMPT_POLL_MS
        : POLL_MS;
    },
  });
  // The secondary prefetch can reach the browser after the server rendered
  // the panel. Keep that data out of the initial hydration render.
  const hydrated = useHydrated();
  const items = hydrated ? itemsQuery.data : undefined;
  const loadFailed = hydrated && !items && itemsQuery.errorUpdateCount > 0;
  const loadFailureMessage = t('moodboard:panel.loadFailed');
  const itemsQueryKey = hashKey(itemsOptions.queryKey);
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const cutoutFocusedCard = useRef<HTMLLIElement>(null);
  const retryItemsRef = useFocusAfterRemoval<HTMLButtonElement>(heading);
  const cardsInPanel = useCallback(
    () => [
      ...(panel.current?.querySelectorAll<HTMLLIElement>(CARD_SELECTOR) ?? []),
    ],
    []
  );
  const findCardTargets = useCallback(
    (removedCard: HTMLLIElement) => {
      const focused = removedCard.ownerDocument.activeElement;
      cutoutFocusedCard.current =
        focused?.matches(CUTOUT_TRIGGER_SELECTOR) &&
        removedCard.contains(focused)
          ? removedCard
          : null;
      return neighboursInFocusOrder(cardsInPanel(), removedCard);
    },
    [cardsInPanel]
  );
  const cardFor = (itemId: string | undefined) =>
    cardsInPanel().find((card) => card.dataset.itemId === itemId);
  // A card whose category changed is rendered again in its new group: focus
  // follows the item there rather than moving to a neighbour.
  const findCardReplacement = (removedCard: HTMLLIElement) => {
    const wasCutoutFocused = cutoutFocusedCard.current === removedCard;
    cutoutFocusedCard.current = null;
    const replacement = cardFor(removedCard.dataset.itemId);
    if (!replacement || !wasCutoutFocused) return replacement;
    return (
      replacement.querySelector<HTMLButtonElement>(CUTOUT_TRIGGER_SELECTOR) ??
      replacement.querySelector<HTMLButtonElement>(EDIT_SELECTOR) ??
      replacement
    );
  };
  const cardRemovalRef = useFocusAfterRemoval(heading, {
    findTargets: findCardTargets,
    findReplacement: findCardReplacement,
  });
  const cutoutEditor = useCutoutEditor(itemsOptions.queryKey, items);
  const groups = groupByCategory(items ?? []);

  return (
    <aside
      ref={panel}
      className="flex flex-col gap-4 self-start rounded-xl border bg-card p-4 shadow-soft"
      aria-label={t('moodboard:panel.title')}
    >
      <div className="flex items-center justify-between gap-2">
        <h2
          ref={heading}
          tabIndex={-1}
          className="rounded-sm font-display text-lg font-medium tracking-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {t('moodboard:panel.title')}
        </h2>
        <ItemFormDialog designId={props.designId}>
          <Button size="sm" variant="secondary">
            <PlusIcon />
            {t('moodboard:panel.addButton')}
          </Button>
        </ItemFormDialog>
      </div>
      {!items && !loadFailed && (
        <div
          role="group"
          aria-busy="true"
          aria-label={t('moodboard:panel.loading')}
          className="flex flex-col gap-2"
        >
          <Skeleton className="h-4 w-20" />
          <div className="grid grid-cols-2 gap-2" aria-hidden>
            {[0, 1].map((column) => (
              <div
                key={column}
                className="flex flex-col gap-1.5 rounded-lg border p-2"
              >
                <Skeleton className="aspect-square w-full rounded-md" />
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-6 w-12" />
              </div>
            ))}
          </div>
        </div>
      )}
      <LiveStatus
        key={itemsQueryKey}
        message={loadFailureMessage}
        revision={loadFailed ? itemsQuery.errorUpdateCount : undefined}
      />
      {loadFailed && (
        <div className="flex flex-wrap items-center gap-2">
          <p aria-hidden="true" className="text-sm text-muted-foreground">
            {loadFailureMessage}
          </p>
          <Button
            size="sm"
            variant="secondary"
            focusableWhenDisabled
            loading={itemsQuery.isFetching}
            ref={retryItemsRef}
            onClick={() => void itemsQuery.refetch()}
          >
            {t('moodboard:panel.retry')}
          </Button>
        </div>
      )}
      {items && groups.length === 0 && (
        <EmptyState
          size="sm"
          icon={<PackageIcon />}
          title={t('moodboard:panel.emptyTitle')}
          description={t('moodboard:panel.empty')}
        />
      )}
      {groups.map((group) => (
        <section key={group.category} className="flex flex-col gap-2">
          <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {group.category}
          </h3>
          <ul className="grid grid-cols-2 gap-2">
            {group.items.map((item) => (
              <ItemCard
                key={item.id}
                item={item}
                designId={props.designId}
                cardRemovalRef={cardRemovalRef}
                cutoutEditor={cutoutEditor}
              />
            ))}
          </ul>
        </section>
      ))}
      <SourcePhotos designId={props.designId} />
      <CutoutEditorDialog
        editor={cutoutEditor}
        fallbackFocus={(itemId) =>
          cardFor(itemId)?.querySelector<HTMLButtonElement>(EDIT_SELECTOR) ??
          heading.current
        }
      />
    </aside>
  );
};
