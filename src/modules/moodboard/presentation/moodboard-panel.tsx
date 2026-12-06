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
import { toast } from 'sonner';

import { useFocusAfterButtonRemoval } from '@/platform/hooks/use-focus-after-button-removal';
import { useHydrated } from '@/platform/hooks/use-hydrated';

import { Badge } from '@/platform/components/ui/badge';
import { Button } from '@/platform/components/ui/button';
import { EmptyState } from '@/platform/components/ui/empty-state';
import { LiveStatus } from '@/platform/components/ui/live-status';
import { Skeleton } from '@/platform/components/ui/skeleton';
import { Spinner } from '@/platform/components/ui/spinner';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { DesignId } from '@/modules/kernel/domain/ids';

import { CutoutEditorDialog } from './cutout-editor-dialog';
import { groupByCategory } from './group-items';
import { ItemFormDialog } from './item-form-dialog';
import { SourcePhotos } from './source-photos';
import { moodboardQueries } from './wired-queries';
import type { ItemView } from '../application/use-cases/item-view';

const POLL_MS = 1500;
const EXPIRED_ATTEMPT_POLL_MS = 15_000;

const CARD_SELECTOR = '[data-moodboard-card]';

const ItemCard = ({
  item,
  designId,
  removeButtonRef,
}: {
  item: ItemView;
  designId: DesignId;
  removeButtonRef: RefCallback<HTMLButtonElement>;
}) => {
  const { t } = useTranslation(['moodboard']);
  const card = useRef<HTMLLIElement>(null);
  const retryCutoutRef = useFocusAfterButtonRemoval(card, { enabled: true });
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
    <li
      ref={card}
      tabIndex={-1}
      className="flex flex-col gap-1.5 rounded-lg border bg-card p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      data-moodboard-card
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
          >
            <PencilIcon />
          </Button>
        </ItemFormDialog>
        {item.kind !== 'swatch' && status === 'ready' && (
          <CutoutEditorDialog item={item}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t('moodboard:panel.correctCutout')}
            >
              <ScissorsIcon />
            </Button>
          </CutoutEditorDialog>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          aria-label={t('moodboard:panel.remove')}
          focusableWhenDisabled
          loading={remove.isPending}
          ref={removeButtonRef}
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
  const retryItemsRef = useFocusAfterButtonRemoval(heading, {
    enabled: items !== undefined,
  });
  const findNeighbourCard = useCallback((button: HTMLButtonElement) => {
    const cards = [
      ...(panel.current?.querySelectorAll<HTMLElement>(CARD_SELECTOR) ?? []),
    ];
    const index = cards.findIndex((card) => card.contains(button));
    return index < 0 ? null : (cards[index + 1] ?? cards[index - 1] ?? null);
  }, []);
  const removeItemRef = useFocusAfterButtonRemoval(heading, {
    enabled: items !== undefined,
    findTarget: findNeighbourCard,
  });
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
                removeButtonRef={removeItemRef}
              />
            ))}
          </ul>
        </section>
      ))}
      <SourcePhotos designId={props.designId} />
    </aside>
  );
};
