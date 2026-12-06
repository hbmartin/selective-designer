import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ArrowLeftIcon } from 'lucide-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { isMatching } from 'ts-pattern';

import { useHydrated } from '@/platform/hooks/use-hydrated';

import {
  AppPageLayout as PageLayout,
  AppPageLayoutContent as PageLayoutContent,
  AppPageLayoutTopBar as PageLayoutTopBar,
  AppPageLayoutTopBarTitle as PageLayoutTopBarTitle,
} from '@/platform/components/page-layout';
import { Button } from '@/platform/components/ui/button';
import { Skeleton } from '@/platform/components/ui/skeleton';
import { uploadFileToRoute } from '@/platform/components/upload/upload-file';

import { useCurrentScopeKey } from '@/modules/auth/client';
import { designQueries } from '@/modules/design/client';
import type { DesignId, ImageId } from '@/modules/kernel/domain/ids';
import { moodboardQueries } from '@/modules/moodboard/client';
import {
  type EditorItem,
  type EditorRegion,
  RenderingEditor,
} from '@/modules/rendering/presentation';
import { segmentationQueries } from '@/modules/segmentation/client';

/**
 * The design editor screen: composes the rendering editor with the mood
 * board (items) and segmentation (regions, click and drawn selections).
 */
export const DesignEditor = (props: {
  designId: DesignId;
  sourceImageId: ImageId;
  baseImageId: ImageId;
  allowOfflineLoopback?: boolean;
}) => {
  const { t } = useTranslation(['rendering', 'segmentation']);
  const scopeKey = useCurrentScopeKey();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const design = useQuery(
    designQueries.getById({ scopeKey, id: props.designId })
  );
  const itemsOptions = moodboardQueries.byDesign({
    scopeKey,
    designId: props.designId,
  });
  const items = useQuery(itemsOptions);
  const regionsOptions = segmentationQueries.regions(
    { scopeKey, imageId: props.sourceImageId },
    { refreshIdleOnMount: false }
  );
  const regions = useQuery(regionsOptions);
  // Secondary prefetches can settle between the server render and hydration.
  const hydrated = useHydrated();
  const itemData = hydrated ? items.data : undefined;
  const regionData = hydrated ? regions.data : undefined;
  const retryDetection = useMutation({
    ...segmentationQueries.retryDetection(),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: regionsOptions.queryKey,
        exact: true,
      }),
    onSuccess: (outcome) => {
      if (outcome.type === 'detection_queue_rejected')
        toast.error(t('segmentation:errors.retryDetectionFailed'));
    },
    onError: () => toast.error(t('segmentation:errors.retryDetectionFailed')),
  });
  const invalidateRegions = () =>
    queryClient.invalidateQueries({ queryKey: segmentationQueries.all() });
  const segment = useMutation({
    ...segmentationQueries.segment(),
    onSuccess: invalidateRegions,
  });
  const stagedRegion = useRef<{
    mask: Blob;
    key: string;
    imageId: ImageId;
  } | null>(null);
  const createManual = useMutation({
    ...segmentationQueries.createManual(),
    onSuccess: invalidateRegions,
  });

  const editorItems: EditorItem[] = (itemData ?? []).map((item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    category: item.category,
    imageUrl: item.cutoutUrl ?? item.photoUrl,
    imageSize: {
      width: item.currentVersion.photo.width,
      height: item.currentVersion.photo.height,
    },
    ready:
      item.kind === 'swatch' || item.currentVersion.cutoutStatus === 'ready',
  }));
  const editorRegions: EditorRegion[] = (regionData?.regions ?? []).map(
    (region) => ({
      id: region.id,
      label: region.label,
      box: region.box,
      isSuggestion: region.isSuggestion,
    })
  );
  const isBaseImage = props.baseImageId === props.sourceImageId;
  const detection = regionData?.detection;

  return (
    <PageLayout>
      <PageLayoutTopBar
        startActions={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('rendering:editor.back')}
            onClick={() =>
              navigate({
                to: '/app/designs/$designId',
                params: { designId: props.designId },
              })
            }
          >
            <ArrowLeftIcon />
          </Button>
        }
      >
        <PageLayoutTopBarTitle>
          {design.data ? (
            t('rendering:editor.title', { name: design.data.name })
          ) : (
            <Skeleton className="h-5 w-40" />
          )}
        </PageLayoutTopBarTitle>
      </PageLayoutTopBar>
      <PageLayoutContent className="pb-20">
        <RenderingEditor
          imageId={props.sourceImageId}
          allowOfflineLoopback={props.allowOfflineLoopback}
          guardNavigation={{ baseImageId: props.baseImageId }}
          items={editorItems}
          itemsQueryKey={hashKey(itemsOptions.queryKey)}
          itemsUnavailable={
            itemData
              ? undefined
              : hydrated && items.errorUpdateCount > 0
                ? {
                    type: 'error',
                    errorUpdateCount: items.errorUpdateCount,
                    retryAction: () => items.refetch(),
                    retrying: items.isFetching,
                  }
                : { type: 'loading' }
          }
          regions={editorRegions}
          header={
            <>
              {design.data && !isBaseImage && (
                <p className="text-xs text-muted-foreground">
                  {t('rendering:editor.fromResult')}
                </p>
              )}
              {detection?.type === 'waiting' && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t('segmentation:list.waitingForDetection')}
                </p>
              )}
              {detection?.type === 'running' && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t('segmentation:list.detectingRegions')}
                </p>
              )}
              {detection && detection.omissions.length > 0 && (
                <ul
                  aria-label={t('segmentation:list.detectionOmissions')}
                  className="min-w-0 text-xs break-words text-muted-foreground"
                >
                  {detection.omissions.map(({ concept, reason }) => (
                    <li key={concept}>
                      {t(`segmentation:list.omissions.${reason}`, { concept })}
                    </li>
                  ))}
                </ul>
              )}
              {(detection?.type === 'retryable' ||
                retryDetection.isPending) && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={retryDetection.isPending}
                  onClick={() =>
                    retryDetection.mutate({ imageId: props.sourceImageId })
                  }
                >
                  {t('segmentation:list.retryDetection')}
                </Button>
              )}
            </>
          }
          onSegmentAt={async (point) => {
            try {
              await segment.mutateAsync({
                imageId: props.sourceImageId,
                label: '',
                prompt: {
                  type: 'click',
                  points: [{ ...point, positive: true }],
                },
              });
            } catch {
              toast.error(t('segmentation:errors.segmentFailed'));
            }
          }}
          createRegionAction={async ({ mask, box, source }) => {
            try {
              let staged = stagedRegion.current;
              if (
                staged?.mask !== mask ||
                staged.imageId !== props.sourceImageId
              ) {
                const key = await uploadFileToRoute({
                  file: new File([mask], 'region.png', { type: 'image/png' }),
                  route: 'region_mask',
                });
                staged = { mask, key, imageId: props.sourceImageId };
                stagedRegion.current = staged;
              }
              await createManual.mutateAsync({
                imageId: staged.imageId,
                source,
                label: '',
                maskKey: staged.key,
                box,
              });
              stagedRegion.current = null;
              return { type: 'region_saved' };
            } catch (error) {
              if (isMatching({ data: { discardRegionUpload: true } }, error)) {
                stagedRegion.current = null;
              }
              toast.error(t('segmentation:errors.segmentFailed'));
              return { type: 'region_save_failed' };
            }
          }}
          onDiscardRegion={() => {
            stagedRegion.current = null;
          }}
          onSubmitted={() =>
            navigate({
              to: '/app/designs/$designId',
              params: { designId: props.designId },
            })
          }
        />
      </PageLayoutContent>
    </PageLayout>
  );
};
