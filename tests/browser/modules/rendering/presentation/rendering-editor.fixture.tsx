import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { okValue } from '@tests/support/result';
import { page } from '@tests/utils';
import { type ReactNode } from 'react';
import { toast } from 'sonner';
import { beforeEach, expect, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import i18n from '@/platform/lib/i18n';

import { Sonner } from '@/platform/components/ui/sonner';

import { toDesignId, toImageId } from '@/modules/kernel';
import { type Draft, modelIds } from '@/modules/rendering';
import {
  RenderingEditor,
  type RenderingEditorProps,
} from '@/modules/rendering/presentation';
import { createDraftStore } from '@/modules/rendering/presentation/editor/draft-store';
import { renderingQueries } from '@/modules/rendering/presentation/wired-queries';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { rpc } from './rendering-rpc.fixture';

const imageId = okValue(toImageId('base'));
const designId = okValue(toDesignId('design'));
const box = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
const placement = {
  kind: 'placement' as const,
  id: 'placement',
  itemId: 'chair-a',
  box,
  rotationDeg: 0,
  note: '',
};
const removal = {
  kind: 'removal' as const,
  id: 'removal',
  regionId: 'region',
  note: '',
};
const draft = (revision: number, editSet: Draft['editSet']): Draft => ({
  designId,
  renderSourceImageId: imageId,
  revision,
  editSet,
  updatedAt: new Date('2026-11-01T00:00:00Z'),
});
const initial = draft(1, { edits: [placement, removal], prompt: '' });
const success = { type: 'submitted', renderIds: ['render'] };
const plan = {
  type: 'plan',
  plan: {
    models: modelIds.map((modelId) => ({ modelId, decision: 'include' })),
    warnings: [],
  },
};
const pixel = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
const watchInfoToasts = () => {
  const info = vi.spyOn(toast, 'info');
  onTestFinished(() => {
    info.mockRestore();
  });
  return info;
};

const watchReloadErrors = () => {
  const spy = vi.spyOn(frontendLogger, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    spy.mockRestore();
  });
  return spy;
};

const throwOnNextDraftLoad = async (error: Error) => {
  const actual = await vi.importActual<
    typeof import('@/modules/rendering/presentation/editor/draft-store')
  >('@/modules/rendering/presentation/editor/draft-store');
  vi.mocked(createDraftStore).mockImplementationOnce((seed) => {
    const store = actual.createDraftStore(seed);
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.loadVersion === previous.loadVersion) return;
      unsubscribe();
      throw error;
    });
    onTestFinished(unsubscribe);
    return store;
  });
};

const throwBeforeDraftLoads = async (error: Error, attempts = 1) => {
  const actual = await vi.importActual<
    typeof import('@/modules/rendering/presentation/editor/draft-store')
  >('@/modules/rendering/presentation/editor/draft-store');
  vi.mocked(createDraftStore).mockImplementationOnce((seed) => {
    const store = actual.createDraftStore(seed);
    const { load } = store.getState();
    const loadDraft = vi.fn(load);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      loadDraft.mockImplementationOnce(() => {
        throw error;
      });
    }
    store.setState({ load: loadDraft });
    return store;
  });
};

beforeEach(async () => {
  vi.resetAllMocks();
  toast.dismiss();
  await i18n.changeLanguage('en');
  rpc.source.mockResolvedValue({
    imageId,
    designId,
    url: pixel,
    width: 800,
    height: 600,
  });
  rpc.draft.mockResolvedValue(initial);
  rpc.save.mockImplementation(async ({ data }) => ({
    type: 'saved',
    draft: draft(data.revision + 1, data.editSet),
  }));
  rpc.preview.mockResolvedValue(plan);
  rpc.single.mockResolvedValue(success);
  rpc.batch.mockResolvedValue(success);
});

const mountEditor = async ({
  showNotifications = false,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  wrapEditor = (editor: ReactNode) => editor,
  allowOfflineLoopback = false,
  guardNavigation = false,
  createRegionAction = async () => ({ type: 'region_saved' }),
  onDiscardRegion,
  initialItemsUnavailable,
}: {
  showNotifications?: boolean;
  client?: QueryClient;
  wrapEditor?: (editor: ReactNode) => ReactNode;
  allowOfflineLoopback?: boolean;
  guardNavigation?: boolean;
  createRegionAction?: RenderingEditorProps['createRegionAction'];
  onDiscardRegion?: RenderingEditorProps['onDiscardRegion'];
  initialItemsUnavailable?: RenderingEditorProps['itemsUnavailable'];
} = {}) => {
  const onSubmitted = vi.fn();
  const editor = (
    itemIds: string[],
    itemsUnavailable?: RenderingEditorProps['itemsUnavailable'],
    itemsQueryKey = 'items-for-design',
    sourceId = imageId
  ) => (
    <QueryClientProvider client={client}>
      {wrapEditor(
        <RenderingEditor
          imageId={sourceId}
          allowOfflineLoopback={allowOfflineLoopback}
          guardNavigation={
            guardNavigation ? { baseImageId: imageId } : undefined
          }
          items={itemIds.map((id) => ({
            id,
            name: id,
            kind: 'product',
            category: '',
            imageUrl: pixel,
            imageSize: null,
            ready: true,
          }))}
          itemsUnavailable={itemsUnavailable}
          itemsQueryKey={itemsQueryKey}
          regions={[{ id: 'region', label: 'Door', box, isSuggestion: false }]}
          onSegmentAt={vi.fn()}
          createRegionAction={createRegionAction}
          onDiscardRegion={onDiscardRegion}
          onSubmitted={onSubmitted}
        />
      )}
      {showNotifications && <Sonner />}
    </QueryClientProvider>
  );
  const initialEditor = editor(
    initialItemsUnavailable ? [] : ['chair-a', 'chair-b'],
    initialItemsUnavailable
  );
  const root = createRootRoute();
  const router = guardNavigation
    ? createRouter({
        routeTree: root.addChildren([
          createRoute({
            getParentRoute: () => root,
            path: '/edit',
            component: () => initialEditor,
            validateSearch: (search: Record<string, unknown>) => ({
              sourceImageId: search.sourceImageId,
            }),
          }),
          createRoute({
            getParentRoute: () => root,
            path: '/outside',
            component: () => <h1>Outside the editor</h1>,
          }),
        ]),
        history: createMemoryHistory({ initialEntries: ['/outside', '/edit'] }),
      })
    : undefined;
  const view = await render(
    router ? <RouterProvider router={router} /> : initialEditor
  );
  return {
    client,
    history: router?.history,
    onSubmitted,
    unmount: view.unmount,
    changeSource: (sourceId: typeof imageId) =>
      view.rerender(
        editor(['chair-a', 'chair-b'], undefined, undefined, sourceId)
      ),
    changeItems: (
      itemIds: string[],
      itemsUnavailable?: RenderingEditorProps['itemsUnavailable'],
      itemsQueryKey?: string
    ) => view.rerender(editor(itemIds, itemsUnavailable, itemsQueryKey)),
  };
};

export const compare = page.getByRole('button', { name: 'Review changes' });
const openRender = page.getByTestId('open-render');
const dialog = page.getByTestId('render-dialog');
const confirm = page.getByTestId('render-submit');
const placementSelect = dialog.getByRole('combobox', {
  name: 'Placement to vary',
});

const chooseBatch = async () => {
  await dialog.getByText('Batch: try several items in one placement').click();
  await placementSelect.selectOptions('placement');
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole('checkbox', { name: 'chair-b' }).click();
  await expect.element(confirm).toHaveTextContent('Render 2 variants');
};

const openReview = async (mode: 'single' | 'batch') => {
  await openRender.click();
  if (mode === 'batch') await chooseBatch();
};

const expectSubmission = (mode: 'single' | 'batch', revision: number) => {
  const data =
    mode === 'batch'
      ? {
          imageId,
          revision,
          placementEditId: placement.id,
          optionItemIds: ['chair-a', 'chair-b'],
        }
      : { imageId, revision };
  expect(rpc[mode]).toHaveBeenCalledExactlyOnceWith({ data });
  expect(mode === 'batch' ? rpc.single : rpc.batch).not.toHaveBeenCalled();
};

const promptField = page.getByRole('textbox', {
  name: 'Notes for every model',
});
const retryRead = page.getByRole('button', { name: 'Reload draft' });

export {
  chooseBatch,
  confirm,
  createDraftStore,
  dialog,
  draft,
  expectSubmission,
  imageId,
  initial,
  mountEditor,
  openRender,
  openReview,
  placement,
  placementSelect,
  promptField,
  removal,
  renderingQueries,
  retryRead,
  rpc,
  success,
  throwBeforeDraftLoads,
  throwOnNextDraftLoad,
  watchInfoToasts,
  watchReloadErrors,
};
