import {
  MutationCache,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import {
  type ReactNode,
  startTransition,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import { toast } from 'sonner';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { render, renderHook } from 'vitest-browser-react';

import i18n from '@/platform/lib/i18n';
import { createAppQueryClient } from '@/platform/lib/tanstack-query/query-client';

import { Sonner } from '@/platform/components/ui/sonner';

import { toDesignId, toImageId, toScopeKey } from '@/modules/kernel';
import { type Draft, modelIds } from '@/modules/rendering';
import { zEditSet } from '@/modules/rendering/domain/edit-set';
import {
  RenderingEditor,
  type RenderingEditorProps,
} from '@/modules/rendering/presentation';
import { createDraftStore } from '@/modules/rendering/presentation/editor/draft-store';
import type { DraftReloadOutcome } from '@/modules/rendering/presentation/editor/editor-types';
import { RenderDialog } from '@/modules/rendering/presentation/editor/render-dialog';
import { useDraftAutosave } from '@/modules/rendering/presentation/editor/use-draft-autosave';
import { renderingQueries } from '@/modules/rendering/presentation/wired-queries';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

const rpc = vi.hoisted(() => ({
  source: vi.fn(),
  draft: vi.fn(),
  save: vi.fn(),
  preview: vi.fn(),
  single: vi.fn(),
  batch: vi.fn(),
}));

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => okValue(toScopeKey('owner')),
}));
vi.mock('@/modules/rendering/presentation/editor/draft-store', { spy: true });
vi.mock('@/modules/rendering/server', () => ({
  renderSourceGet: rpc.source,
  renderDraftGet: rpc.draft,
  renderDraftSave: rpc.save,
  renderPlanPreview: rpc.preview,
  renderSubmit: rpc.single,
  renderSubmitBatch: rpc.batch,
  renderDraftFromOriginal: vi.fn(),
  renderGet: vi.fn(),
  renderResultNameScheme: vi.fn(),
  renderResultPrefer: vi.fn(),
  renderResultRetry: vi.fn(),
  renderScorecardGet: vi.fn(),
  rendersGet: vi.fn(),
}));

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
const placementUnavailable =
  'That placement is no longer available. Choose another placement or render the current draft.';
const draftChanged = 'The draft changed. Review it and render again.';
const reloadFailed = 'Could not load the latest draft.';
const applyReloadFailed = 'Could not update the editor with the latest draft.';
const unexpectedReloadFailed = 'Could not reload the draft.';
const retryReloadFailed = 'Still couldn’t load the latest draft.';
const retryApplyReloadFailed =
  'Still couldn’t update the editor with the latest draft.';
const retryUnexpectedReloadFailed = 'Still couldn’t reload the draft.';
const staleDraftRejection =
  'The render didn’t start because the draft changed.';
const missingPlacementRejection =
  'The batch didn’t start because the placement was unavailable for that submission.';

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
    itemsQueryKey = 'items-for-design'
  ) => (
    <QueryClientProvider client={client}>
      {wrapEditor(
        <RenderingEditor
          imageId={imageId}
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
    changeItems: (
      itemIds: string[],
      itemsUnavailable?: RenderingEditorProps['itemsUnavailable'],
      itemsQueryKey?: string
    ) => view.rerender(editor(itemIds, itemsUnavailable, itemsQueryKey)),
  };
};

it.each([
  { result: 'populated', items: ['chair-a'], nextButton: 'Place chair-a' },
  { result: 'empty', items: [], nextButton: 'Door' },
])(
  'announces an item-load failure and restores panel focus after a $result Retry result',
  async ({ items, nextButton }) => {
    const editor = await mountEditor({
      initialItemsUnavailable: { type: 'loading' },
    });
    const editPanel = page.getByRole('complementary', { name: 'Edits' });
    await expect
      .element(
        editPanel.getByRole('group', { name: 'Loading mood board items' })
      )
      .toBeVisible();
    const status = editPanel.getByRole('status');
    const originalStatus = status.element();
    expect(originalStatus).toBeEmptyDOMElement();

    const move = page.getByRole('button', { name: 'Move', exact: true });
    (move.element() as HTMLButtonElement).focus();
    await editor.changeItems([], {
      type: 'error',
      errorUpdateCount: 1,
      retryAction: () => editor.changeItems(items),
      retrying: false,
    });
    await expect
      .element(status)
      .toHaveTextContent('Mood board items couldn’t be loaded.');
    expect(status.element()).toBe(originalStatus);
    await expect.element(move).toHaveFocus();

    const retry = editPanel.getByRole('button', { name: 'Retry' });
    expect(originalStatus.contains(retry.element())).toBe(false);
    (retry.element() as HTMLButtonElement).focus();
    const user = setupUser();
    await user.keyboard('{Enter}');
    const heading = editPanel.getByRole('heading', { name: 'Mood board' });
    await expect.element(heading).toHaveFocus();
    const recoveredContent = items.length
      ? editPanel.getByRole('button', { name: nextButton })
      : editPanel.getByText('Add items to the mood board first.');
    await expect.element(recoveredContent).toBeVisible();
    await user.tab();
    await expect
      .element(editPanel.getByRole('button', { name: nextButton }))
      .toHaveFocus();
    expect(status.element()).toBe(originalStatus);
    expect(originalStatus).toBeEmptyDOMElement();
  }
);

it.each(['focus moved', 'query changed'] as const)(
  'puts focus in the right place when an editor Retry completes after %s',
  async (action) => {
    const failure = {
      type: 'error',
      errorUpdateCount: 1,
      retryAction: vi.fn(async () => {}),
      retrying: false,
    } as const;
    const editor = await mountEditor({ initialItemsUnavailable: failure });
    const panel = page.getByRole('complementary', { name: 'Edits' });
    const retry = panel.getByRole('button', { name: 'Retry' });
    await expect.element(retry).toBeEnabled();
    (retry.element() as HTMLButtonElement).focus();
    await setupUser().keyboard('{Enter}');
    expect(failure.retryAction).toHaveBeenCalledOnce();
    await editor.changeItems([], { ...failure, retrying: true });
    await expect.element(retry).toHaveFocus();
    const move = page.getByRole('button', { name: 'Move', exact: true });
    if (action === 'focus moved') (move.element() as HTMLButtonElement).focus();
    await editor.changeItems(
      ['chair-a'],
      undefined,
      action === 'query changed' ? 'items-for-another-design' : undefined
    );

    await expect
      .element(panel.getByRole('button', { name: 'Place chair-a' }))
      .toBeVisible();
    const expectedFocus =
      action === 'focus moved'
        ? move
        : panel.getByRole('heading', { name: 'Mood board' });
    await expect.element(expectedFocus).toHaveFocus();
  }
);

it('moves focus to the heading while an uncached item query loads', async () => {
  const failure = {
    type: 'error',
    errorUpdateCount: 1,
    retryAction: vi.fn(async () => {}),
    retrying: false,
  } as const;
  const editor = await mountEditor({ initialItemsUnavailable: failure });
  const panel = page.getByRole('complementary', { name: 'Edits' });
  const retry = panel.getByRole('button', { name: 'Retry' });
  const heading = panel.getByRole('heading', { name: 'Mood board' });
  await expect.element(retry).toBeEnabled();
  (retry.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  expect(failure.retryAction).toHaveBeenCalledOnce();
  await editor.changeItems([], { ...failure, retrying: true });
  await expect.element(retry).toHaveFocus();

  const nextQueryKey = 'items-for-another-design';
  await editor.changeItems([], { type: 'loading' }, nextQueryKey);
  await expect
    .element(panel.getByRole('group', { name: 'Loading mood board items' }))
    .toBeVisible();
  await expect.element(heading).toHaveFocus();

  await editor.changeItems(['chair-a'], undefined, nextQueryKey);
  await expect
    .element(panel.getByRole('button', { name: 'Place chair-a' }))
    .toBeVisible();
  await expect.element(heading).toHaveFocus();
});

it.each([
  {
    change: 'drops the focused item',
    next: [['chair-a']] as const,
    focus: { role: 'button', name: 'Place chair-a' } as const,
  },
  {
    change: 'switches to an uncached item query',
    next: [[], { type: 'loading' }, 'items-for-another-design'] as const,
    focus: { role: 'heading', name: 'Mood board' } as const,
  },
])(
  'recovers focus from a Place button when the editor $change',
  async ({ next, focus }) => {
    const editor = await mountEditor();
    const panel = page.getByRole('complementary', { name: 'Edits' });
    const place = panel.getByRole('button', { name: 'Place chair-b' });
    await expect.element(place).toBeVisible();
    (place.element() as HTMLButtonElement).focus();

    const [itemIds, itemsUnavailable, itemsQueryKey] = next;
    await editor.changeItems([...itemIds], itemsUnavailable, itemsQueryKey);

    await expect.element(place).not.toBeInTheDocument();
    await expect
      .element(panel.getByRole(focus.role, { name: focus.name }))
      .toHaveFocus();
  }
);

it('reannounces cached item failures and keeps the same focused Retry while fetching', async () => {
  const retryAction = vi.fn(async () => {});
  const failure = {
    type: 'error',
    errorUpdateCount: 1,
    retryAction,
    retrying: false,
  } as const;
  const observations: string[] = [];
  const observer = new MutationObserver(() => {
    const status = document.querySelector(
      'aside[aria-label="Edits"] [role="status"]'
    );
    const value = status?.textContent;
    if (value !== undefined && value !== null && value !== observations.at(-1))
      observations.push(value);
  });
  observer.observe(document.body, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  onTestFinished(() => observer.disconnect());
  const editor = await mountEditor({ initialItemsUnavailable: failure });
  const panel = page.getByRole('complementary', { name: 'Edits' });
  const status = panel.getByRole('status');
  const message = 'Mood board items couldn’t be loaded.';
  await expect.poll(() => observations).toEqual(['', message]);
  const originalStatus = status.element();

  const retry = panel.getByRole('button', { name: 'Retry' });
  const button = retry.element() as HTMLButtonElement;
  button.focus();
  await editor.changeItems([], { ...failure, retrying: true });
  await expect.element(retry).toHaveAttribute('aria-busy', 'true');
  await expect.element(retry).toHaveFocus();
  await setupUser().keyboard('{Enter}');
  expect(retryAction).not.toHaveBeenCalled();

  await editor.changeItems([], { ...failure, errorUpdateCount: 2 });
  await expect.poll(() => observations).toEqual(['', message, '', message]);
  await expect.element(retry).toHaveFocus();
  await editor.changeItems([], { ...failure, errorUpdateCount: 3 });
  await expect
    .poll(() => observations)
    .toEqual(['', message, '', message, '', message]);
  expect(retry.element()).toBe(button);
  await expect.element(retry).toHaveFocus();

  await editor.changeItems(['chair-a']);
  await expect
    .element(panel.getByRole('button', { name: 'Place chair-a' }))
    .toBeVisible();
  expect(status.element()).toBe(originalStatus);
  expect(originalStatus).toBeEmptyDOMElement();
});

const drawBrushDot = async () => {
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  const canvas = page.getByRole('application', { name: 'Image editor' });
  await expect
    .poll(() => canvas.query()?.querySelector('.konvajs-content'))
    .toBeInstanceOf(HTMLElement);
  await page
    .elementLocator(canvas.element().querySelector('.konvajs-content')!)
    .click();
};

it('keeps brush recovery available after switching tools and retries the same mask', async () => {
  const first = Promise.withResolvers<{ type: 'region_save_failed' }>();
  const reply = Promise.withResolvers<{ type: 'region_saved' }>();
  onTestFinished(() => first.resolve({ type: 'region_save_failed' }));
  onTestFinished(() => reply.resolve({ type: 'region_saved' }));
  const createRegionAction = vi
    .fn<RenderingEditorProps['createRegionAction']>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(reply.promise);
  await mountEditor({ createRegionAction });
  await drawBrushDot();
  const selectionStatus = page.getByTestId('region-save-status');
  const status = selectionStatus.element();
  const save = page.getByRole('button', { name: 'Save brushed region' });
  const retry = page.getByRole('button', { name: 'Retry saving selection' });
  const discard = page.getByRole('button', { name: 'Discard selection' });
  const lasso = page.getByRole('button', { name: 'Lasso', exact: true });
  (save.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(page.getByText('Saving selection…')).toBeVisible();
  expect(selectionStatus.element()).toBe(status);
  await expect.element(save).toHaveFocus();
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(discard).not.toBeInTheDocument();
  first.resolve({ type: 'region_save_failed' });
  await expect.element(retry).toBeEnabled();
  await expect.element(retry).toHaveFocus();
  await lasso.click();
  await expect
    .element(
      page.getByText('Retry or discard this selection before drawing another.')
    )
    .toBeVisible();
  (retry.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(retry).toBeDisabled();
  await expect.element(discard).toBeDisabled();
  await expect.element(retry).toHaveFocus();
  await expect.poll(() => createRegionAction.mock.calls.length).toBe(2);
  expect(createRegionAction.mock.calls[1]?.[0].mask).toBe(
    createRegionAction.mock.calls[0]?.[0].mask
  );

  reply.resolve({ type: 'region_saved' });
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(lasso).toHaveFocus();
  await expect.element(selectionStatus).toHaveTextContent('Selection saved.');
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: 'Save brushed region' }))
    .toBeDisabled();
});

it('discards a failed selection and releases its staged upload', async () => {
  const createRegionAction = vi
    .fn<RenderingEditorProps['createRegionAction']>()
    .mockResolvedValue({ type: 'region_save_failed' });
  const onDiscardRegion = vi.fn();
  await mountEditor({ createRegionAction, onDiscardRegion });
  await drawBrushDot();
  await page.getByRole('button', { name: 'Save brushed region' }).click();
  const move = page.getByRole('button', { name: 'Move', exact: true });
  await move.click();
  const discard = page.getByRole('button', { name: 'Discard selection' });
  (discard.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(move).toHaveFocus();

  expect(onDiscardRegion).toHaveBeenCalledOnce();
  await expect
    .element(page.getByRole('button', { name: 'Retry saving selection' }))
    .not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: 'Save brushed region' }))
    .toBeDisabled();
});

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

it.each([
  { viewport: 'desktop', width: 1200, height: 800 },
  { viewport: 'mobile', width: 390, height: 640 },
])(
  'clears a deleted placement before reopening the dialog on $viewport',
  async ({ width, height }) => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => page.viewport(original.width, original.height));
    await page.viewport(width, height);
    const { onSubmitted } = await mountEditor();
    await openRender.click();
    await chooseBatch();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page
      .getByTestId('editor-edit')
      .first()
      .getByRole('button', { name: 'Delete edit' })
      .click();

    await openRender.click();
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent(placementUnavailable);
    await expect.element(placementSelect).not.toBeInTheDocument();
    await expect.element(confirm).toHaveTextContent('Render');
    const bounds = dialog.element().getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(height);
    expect(bounds.width).toBeLessThanOrEqual(width);
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();

    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledExactlyOnceWith({
      data: { imageId, revision: 2 },
    });
    expect(rpc.batch).not.toHaveBeenCalled();
  }
);

it.each(['single', 'batch'] as const)(
  'requires a fresh %s confirmation when an in-flight autosave replaces the draft',
  async (mode) => {
    const { onSubmitted } = await mountEditor();
    const saved = Promise.withResolvers<{ type: 'conflict'; draft: Draft }>();
    rpc.save.mockReturnValueOnce(saved.promise);
    await page
      .getByRole('textbox', { name: 'Notes for every model' })
      .fill('Local note');
    await openReview(mode);
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce(), {
      timeout: 2500,
    });

    await confirm.click();
    await expect.element(confirm).toHaveAttribute('aria-busy', 'true');
    (confirm.element() as HTMLButtonElement).click();
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    saved.resolve({
      type: 'conflict',
      draft: draft(2, { ...initial.editSet, prompt: 'Other tab' }),
    });
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent(draftChanged);
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    expect(rpc.save).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(rpc.preview).toHaveBeenCalledWith({
        data: { imageId, editSet: { ...initial.editSet, prompt: 'Other tab' } },
      })
    );

    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expectSubmission(mode, 2);
  }
);

it('blocks submission until a failed latest-draft refresh is retried', async () => {
  const { onSubmitted } = await mountEditor({ showNotifications: true });
  const info = watchInfoToasts();
  const latest = draft(2, { edits: [removal], prompt: 'Latest draft' });
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft
    .mockRejectedValueOnce(new Error('Draft unavailable'))
    .mockResolvedValue(latest);

  await openRender.click();
  await confirm.click();
  await expect
    .element(dialog.getByRole('alert'))
    .toHaveTextContent(reloadFailed);
  await expect.element(page.getByText(staleDraftRejection)).toBeVisible();
  await expect.element(dialog.getByText(draftChanged)).not.toBeInTheDocument();
  await expect.element(confirm).toBeDisabled();

  await dialog.getByRole('button', { name: 'Reload draft' }).click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(draftChanged);
  await expect.element(dialog.getByRole('alert')).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByRole('heading', {
        name: i18n.t('rendering:render.title'),
      })
    )
    .toHaveFocus();
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
  expect(rpc.single).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(rpc.preview).toHaveBeenCalledWith({
      data: { imageId, editSet: latest.editSet },
    })
  );
  await confirm.click();
  await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(['render']));
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 2 },
  });
});

it.each(['submission recovery', 'manual retry'] as const)(
  'reads a fresh draft for %s while an older cache read is pending',
  async (action) => {
    const { client, onSubmitted } = await mountEditor();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await expect.element(notes).toBeVisible();
    const canonical = renderingQueries.draft({
      scopeKey: okValue(toScopeKey('owner')),
      imageId,
    });
    const olderRead = Promise.withResolvers<Draft>();
    onTestFinished(() => olderRead.resolve(initial));
    const latest = draft(2, { ...initial.editSet, prompt: 'Latest draft' });
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    await openRender.click();
    const retry = dialog.getByRole('button', { name: 'Reload draft' });
    if (action === 'manual retry') {
      rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
      await confirm.click();
      await expect.element(retry).toBeEnabled();
    }

    const earlierReadCount = rpc.draft.mock.calls.length;
    rpc.draft
      .mockReturnValueOnce(olderRead.promise)
      .mockResolvedValueOnce(latest);
    const earlier = client.fetchQuery({ ...canonical, staleTime: 0 });
    await vi.waitFor(() =>
      expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount + 1)
    );
    await (action === 'manual retry' ? retry : confirm).click();
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent(draftChanged);
    expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount + 2);
    expect(client.getQueryData(canonical.queryKey)).toEqual(latest);

    olderRead.resolve(initial);
    await earlier;
    expect(client.getQueryData(canonical.queryKey)).toEqual(latest);
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenLastCalledWith({
      data: { imageId, revision: 2 },
    });
  }
);

it.each(['open', 'dismissed'] as const)(
  'reports a rejected render when the draft reload throws with the dialog %s',
  async (state) => {
    const { client, onSubmitted } = await mountEditor({
      showNotifications: true,
    });
    const info = watchInfoToasts();
    const logError = watchReloadErrors();
    const submitting = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
    rpc.single.mockReturnValueOnce(submitting.promise);
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
    const failure = new Error('Draft request could not start');
    const fetchQuery = vi
      .spyOn(client, 'fetchQuery')
      .mockImplementationOnce(() => {
        throw failure;
      });
    onTestFinished(() => {
      fetchQuery.mockRestore();
    });

    const close = dialog.getByRole('button', { name: 'Close' });
    if (state === 'dismissed') await close.click();
    expect(info).not.toHaveBeenCalled();
    submitting.resolve({ type: 'draft_out_of_date' });
    await expect.element(page.getByText(staleDraftRejection)).toBeVisible();
    if (state === 'dismissed') await openRender.click();
    const alert = dialog.getByRole('alert');
    await expect.element(alert).toHaveTextContent(unexpectedReloadFailed);
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      'rendering.draft.reload.error',
      {
        error: failure,
        details: { outcome: 'reload_failed', source: 'editor' },
      }
    );
    await expect
      .element(dialog.getByText(draftChanged))
      .not.toBeInTheDocument();
    await expect.element(confirm).toBeDisabled();
    await close.click();
    await openRender.click();
    await expect.element(alert).toBeVisible();
    await expect.element(confirm).toBeDisabled();
    expect(onSubmitted).not.toHaveBeenCalled();

    rpc.draft.mockResolvedValueOnce(draft(2, initial.editSet));
    await dialog.getByRole('button', { name: 'Reload draft' }).click();
    await expect.element(confirm).toBeEnabled();
    await expect.element(alert).not.toBeInTheDocument();
    expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenLastCalledWith({
      data: { imageId, revision: 2 },
    });
  }
);

it.each(['submission', 'dismissed submission', 'retry'] as const)(
  'blocks rendering after an apply failure during %s until the next reload succeeds',
  async (action) => {
    const { client, onSubmitted } = await mountEditor({
      showNotifications: true,
    });
    const info = watchInfoToasts();
    const failure = new Error('Unexpected draft comparison failure');
    const errorToast = vi.spyOn(toast, 'error');
    const logError = watchReloadErrors();
    const fetchQuery = vi.spyOn(client, 'fetchQuery');
    onTestFinished(() => {
      fetchQuery.mockRestore();
      errorToast.mockRestore();
    });
    const retry = dialog.getByRole('button', { name: 'Reload draft' });
    const alert = dialog.getByRole('alert');
    const close = dialog.getByRole('button', { name: 'Close' });
    const loading = Promise.withResolvers<Draft>();
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    await openRender.click();

    if (action === 'retry') {
      rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
      await confirm.click();
      await expect.element(retry).toBeEnabled();
      await expect.element(alert).toHaveTextContent(reloadFailed);
    }
    fetchQuery.mockClear().mockReturnValueOnce(loading.promise);
    const trigger = action === 'retry' ? retry : confirm;
    await trigger.click();
    await vi.waitFor(() => expect(fetchQuery).toHaveBeenCalledOnce());
    if (action === 'dismissed submission') await close.click();
    loading.resolve({
      ...draft(2, initial.editSet),
      get editSet(): Draft['editSet'] {
        throw failure;
      },
    });
    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        'rendering.draft.reload.error',
        {
          error: failure,
          details: { outcome: 'reload_failed', source: 'editor' },
        }
      )
    );
    if (action !== 'dismissed submission') {
      await expect.element(alert).toHaveTextContent(applyReloadFailed);
      await expect.element(confirm).toBeDisabled();
      await close.click();
    }
    await openRender.click();
    await expect.element(alert).toHaveTextContent(applyReloadFailed);
    await expect.element(confirm).toBeDisabled();
    await expect.element(retry).toBeEnabled();
    expect(rpc.single).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
    expect(errorToast).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();

    rpc.draft.mockResolvedValueOnce(draft(2, initial.editSet));
    await retry.click();
    await expect.element(alert).not.toBeInTheDocument();
    await expect.element(confirm).toBeEnabled();
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledTimes(2);
    expect(rpc.single).toHaveBeenLastCalledWith({
      data: { imageId, revision: 2 },
    });
  }
);

it('uses the applied draft when a store listener throws before React is notified', async () => {
  const info = watchInfoToasts();
  const failure = new Error('Reload listener failed');
  const logError = watchReloadErrors();
  await throwOnNextDraftLoad(failure);

  const { client, onSubmitted } = await mountEditor();
  const latest = draft(2, { ...initial.editSet, prompt: 'Other tab notes' });
  // Return the fetched draft without notifying the editor's query observer.
  const fetchQuery = vi
    .spyOn(client, 'fetchQuery')
    .mockResolvedValueOnce(latest);
  onTestFinished(() => {
    fetchQuery.mockRestore();
  });
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await expect.element(notes).toHaveValue('');
  const noteInput = notes.element() as HTMLTextAreaElement;
  await openRender.click();
  await confirm.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(draftChanged);
  await expect.element(dialog.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(confirm).toBeEnabled();
  expect(logError).toHaveBeenCalledExactlyOnceWith(
    'rendering.draft.reload.error',
    { error: failure, details: { outcome: 'applied', source: 'editor' } }
  );
  expect(noteInput.value).toBe(latest.editSet.prompt);
  expect(info).not.toHaveBeenCalled();
  expect(rpc.preview).toHaveBeenLastCalledWith({
    data: { imageId, editSet: latest.editSet },
  });
  await confirm.click();
  await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(['render']));
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 2 },
  });
});

it.each([
  'current',
  'superseded',
  'new revision',
  'revision changes during fetch',
] as const)('reports the correct failure for a %s retry', async (scenario) => {
  const client = new QueryClient();
  const onSubmitted = vi.fn();
  const failure = new Error('Reload callback rejected');
  const logError = watchReloadErrors();
  const errorToast = vi.spyOn(toast, 'error');
  onTestFinished(() => {
    errorToast.mockRestore();
  });
  let current = { version: 0, revision: 1 };
  const flushAction = vi.fn(async () => ({
    type: 'ready' as const,
    snapshot: current,
  }));
  const reloading = Promise.withResolvers<DraftReloadOutcome>();
  const signal = new AbortController().signal;
  const reloadDraftAction = vi
    .fn<
      (
        snapshot: typeof current,
        signal: AbortSignal | null,
        trigger: 'submission' | 'retry'
      ) => Promise<DraftReloadOutcome>
    >()
    .mockResolvedValueOnce({
      type: 'reload_failed',
      stage: 'fetch',
      revision: 1,
    })
    .mockReturnValueOnce(reloading.promise);
  const editor = () => (
    <QueryClientProvider client={client}>
      <RenderDialog
        open
        onOpenChange={vi.fn()}
        imageId={imageId}
        editSet={initial.editSet}
        draftRevision={current.revision}
        draftVersion={current.version}
        draftLoadVersion={current.version}
        items={new Map()}
        flushAction={flushAction}
        isCurrentDraftSnapshot={(snapshot) =>
          snapshot.version === current.version &&
          snapshot.revision === current.revision
        }
        getReloadSignal={() => signal}
        reloadDraftAction={reloadDraftAction}
        onSubmitted={onSubmitted}
      />
    </QueryClientProvider>
  );
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  const view = await render(editor());
  await confirm.click();
  const alert = dialog.getByRole('alert');
  const retry = dialog.getByRole('button', { name: 'Reload draft' });
  await expect.element(alert).toHaveTextContent(reloadFailed);
  const originalAlert = alert.element();
  const flushing =
    Promise.withResolvers<Awaited<ReturnType<typeof flushAction>>>();
  if (scenario === 'new revision')
    flushAction.mockReturnValueOnce(flushing.promise);
  await retry.click();
  await expect.element(retry).toHaveAttribute('aria-busy', 'true');
  await expect.element(retry).toHaveFocus();

  if (scenario === 'revision changes during fetch') {
    await vi.waitFor(() => expect(reloadDraftAction).toHaveBeenCalledTimes(2));
    current = { version: 1, revision: 2 };
    await view.rerender(editor());
    await expect.element(retry).not.toBeInTheDocument();
    const title = dialog.getByRole('heading', {
      name: i18n.t('rendering:render.title'),
    });
    await expect.element(title).toHaveFocus();
    reloading.resolve({ type: 'superseded' });
    await expect.element(confirm).toBeEnabled();
    await expect.element(title).toHaveFocus();
    return;
  }

  if (scenario === 'new revision') {
    current = { version: 1, revision: 2 };
    await view.rerender(editor());
    flushing.resolve({ type: 'ready', snapshot: current });
    reloading.resolve({ type: 'reload_failed', stage: 'fetch', revision: 2 });
    await expect.element(originalAlert).not.toBeInTheDocument();
    await expect.element(alert).toHaveTextContent(reloadFailed);
    await expect.element(confirm).toBeDisabled();
    expect(reloadDraftAction).toHaveBeenLastCalledWith(
      current,
      signal,
      'retry'
    );
    expect(logError).not.toHaveBeenCalled();
    expect(errorToast).not.toHaveBeenCalled();
    return;
  }

  if (scenario === 'superseded') {
    current = { version: 1, revision: 1 };
    await view.rerender(editor());
  }
  if (scenario === 'current') {
    logError.mockImplementation(() => {
      throw new Error('Diagnostic logging failed');
    });
  }
  reloading.reject(failure);
  const outcome = scenario === 'current' ? 'reload_failed' : 'superseded';
  await vi.waitFor(() =>
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      'rendering.draft.reload.error',
      {
        error: failure,
        details: { outcome, source: 'dialog' },
      }
    )
  );

  if (scenario === 'superseded') {
    await expect.element(retry).toBeEnabled();
    await expect.element(alert).toHaveTextContent(reloadFailed);
    expect(alert.element()).toBe(originalAlert);
    await expect.element(confirm).toBeDisabled();
    current = { version: 2, revision: 2 };
    await view.rerender(editor());
    await expect.element(alert).not.toBeInTheDocument();
    await expect.element(confirm).toBeEnabled();
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenLastCalledWith({
      data: { imageId, revision: 2 },
    });
  } else {
    await expect.element(alert).toHaveTextContent(unexpectedReloadFailed);
    await expect.element(confirm).toBeDisabled();
    await expect.element(retry).toHaveFocus();
    const previousAlert = alert.element();
    const user = setupUser();
    reloadDraftAction.mockImplementationOnce(() => {
      throw failure;
    });
    await user.keyboard('{Enter}');
    await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(2));
    await expect.element(previousAlert).not.toBeInTheDocument();
    await expect.element(alert).toHaveTextContent(retryUnexpectedReloadFailed);
    await expect.element(retry).toHaveFocus();
    await expect.element(confirm).toBeDisabled();
    expect(rpc.single).toHaveBeenCalledOnce();
  }
  expect(errorToast).not.toHaveBeenCalled();
});

it.each([
  {
    stage: 'fetch',
    initialMessage: reloadFailed,
    repeatedMessage: retryReloadFailed,
  },
  {
    stage: 'apply',
    initialMessage: applyReloadFailed,
    repeatedMessage: retryApplyReloadFailed,
  },
] as const)(
  'announces a repeated $stage failure for the same revision',
  async ({ stage, initialMessage, repeatedMessage }) => {
    const failure = new Error('Reload failed');
    watchReloadErrors();
    if (stage === 'apply') await throwBeforeDraftLoads(failure, 2);
    await mountEditor();
    if (stage === 'fetch') {
      rpc.draft.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    } else {
      rpc.draft.mockResolvedValue(draft(2, initial.editSet));
    }
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    await openRender.click();
    await confirm.click();
    const alert = dialog.getByRole('alert');
    const retry = dialog.getByRole('button', { name: 'Reload draft' });
    await expect.element(alert).toHaveTextContent(initialMessage);
    const firstAlert = alert.element();
    await retry.click();
    await expect.element(firstAlert).not.toBeInTheDocument();
    await expect.element(alert).toHaveTextContent(repeatedMessage);
    await expect.element(retry).toHaveFocus();
    await expect.element(confirm).toBeDisabled();
    expect(rpc.single).toHaveBeenCalledOnce();
  }
);

it('clears the selection after the server rejects the placement', async () => {
  await mountEditor();
  rpc.batch.mockResolvedValueOnce({ type: 'batch_placement_missing' });

  await openRender.click();
  await chooseBatch();
  await confirm.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(placementUnavailable);
  await expect.element(placementSelect).toHaveValue('');
  await expect.element(confirm).toHaveTextContent('Render');
  expect(rpc.batch).toHaveBeenCalledOnce();
  expect(rpc.single).not.toHaveBeenCalled();
});

it('does not repeat a visible placement notice when dismissed during reload', async () => {
  await mountEditor({ showNotifications: true });
  const info = watchInfoToasts();
  const loading = Promise.withResolvers<Draft>();
  rpc.batch.mockResolvedValueOnce({ type: 'batch_placement_missing' });
  rpc.draft.mockReturnValueOnce(loading.promise);

  await openRender.click();
  await chooseBatch();
  await confirm.click();
  const notice = dialog.getByRole('status').getByText(placementUnavailable);
  await expect.element(notice).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Close' }).click();
  expect(info).not.toHaveBeenCalled();

  loading.resolve(draft(2, initial.editSet));
  await openRender.click();
  await expect.element(confirm).toBeEnabled();
  await expect.element(notice).toBeVisible();
  expect(info).not.toHaveBeenCalled();
});

it.each(['dismissal', 'the next render'] as const)(
  'clears an already visible placement rejection before %s',
  async (nextAction) => {
    const { onSubmitted } = await mountEditor({ showNotifications: true });
    const info = watchInfoToasts();
    const submitting = Promise.withResolvers<{
      type: 'batch_placement_missing';
    }>();
    rpc.batch.mockReturnValueOnce(submitting.promise);
    const deletePlacement = page
      .getByTestId('editor-edit')
      .first()
      .getByRole('button', { name: 'Delete edit' });
    await expect.element(deletePlacement).toBeEnabled();
    const deleteButton = deletePlacement.element();
    await openRender.click();
    await chooseBatch();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.batch).toHaveBeenCalledOnce());

    // Apply a concurrent editor change while the modal prevents background interaction.
    deleteButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect.element(dialog.getByText(placementUnavailable)).toBeVisible();
    rpc.draft.mockResolvedValueOnce(draft(2, { edits: [removal], prompt: '' }));
    submitting.resolve({ type: 'batch_placement_missing' });
    await expect.element(confirm).toBeEnabled();

    if (nextAction === 'dismissal') {
      await dialog.getByRole('button', { name: 'Close' }).click();
      await openRender.click();
    }
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledOnce();
    expect(info).not.toHaveBeenCalled();
  }
);

it('keeps valid selections until the user switches to a single render', async () => {
  const { changeItems } = await mountEditor();
  await openRender.click();
  await chooseBatch();
  await changeItems(['chair-a', 'chair-c']);
  await expect.element(placementSelect).toHaveValue('placement');
  await expect
    .element(dialog.getByRole('checkbox', { name: 'chair-a' }))
    .toBeChecked();
  await expect.element(confirm).toBeDisabled();

  await dialog.getByRole('checkbox', { name: 'chair-c' }).click();
  await expect.element(confirm).toHaveTextContent('Render 2 variants');
  await changeItems(['chair-a']);
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Single render' }).click();
  await expect.element(placementSelect).not.toBeInTheDocument();
  await expect.element(confirm).toHaveTextContent('Render');
  await expect.element(confirm).toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();
  expect(rpc.batch).not.toHaveBeenCalled();
});

it('keeps the placement notice when a stale batch reload deletes the placement', async () => {
  await mountEditor();
  rpc.batch.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(draft(2, { edits: [removal], prompt: '' }));
  await openRender.click();
  const status = dialog.getByRole('status');
  await expect.element(status).toBeEmptyDOMElement();
  const liveRegion = status.element();
  await chooseBatch();
  await confirm.click();

  await expect.element(status.getByText(placementUnavailable)).toBeVisible();
  await expect.element(status.getByText(draftChanged)).toBeVisible();
  expect(status.element()).toBe(liveRegion);
  await expect.element(confirm).toHaveTextContent('Render');
  await expect.element(confirm).toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();
});

it('checks the plan again after reloading an identical edit set', async () => {
  await mountEditor();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(draft(2, initial.editSet));
  await openRender.click();
  await expect.element(confirm).toBeEnabled();
  const checking = Promise.withResolvers<typeof plan>();
  rpc.preview.mockReturnValueOnce(checking.promise);
  await confirm.click();
  await vi.waitFor(() => expect(rpc.preview).toHaveBeenCalledTimes(2));
  expect(rpc.preview).toHaveBeenLastCalledWith({
    data: { imageId, editSet: initial.editSet },
  });
  await expect.element(confirm).toBeDisabled();
  checking.resolve(plan);
  await expect.element(confirm).toBeEnabled();
});

it.each(['saved', 'conflict', 'conflict apply failure'] as const)(
  'reopens on the committed draft after an autosave outcome of %s',
  async (type) => {
    if (type === 'conflict apply failure') {
      watchReloadErrors();
      await throwBeforeDraftLoads(
        new Error('Could not apply the conflict draft')
      );
    }
    const { client, unmount } = await mountEditor();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await expect.element(notes).toBeVisible();
    const draftQuery = renderingQueries.draft({
      scopeKey: okValue(toScopeKey('owner')),
      imageId,
    });
    const reading = Promise.withResolvers<Draft>();
    onTestFinished(() => reading.resolve(initial));
    rpc.draft.mockReturnValueOnce(reading.promise);
    const earlierRead = client.fetchQuery({ ...draftQuery, staleTime: 0 });
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));

    const committed = draft(2, {
      ...initial.editSet,
      prompt: type === 'saved' ? 'First local note' : 'Other tab note',
    });
    rpc.save.mockResolvedValueOnce({
      type: type === 'saved' ? 'saved' : 'conflict',
      draft: committed,
    });
    await notes.fill('First local note');
    await vi.waitFor(() =>
      expect(client.getQueryData(draftQuery.queryKey)).toEqual(committed)
    );
    reading.resolve(initial);
    await earlierRead;
    expect(client.getQueryData(draftQuery.queryKey)).toEqual(committed);

    if (type === 'conflict apply failure') {
      await expect
        .element(
          page.getByRole('alert').getByText(applyReloadFailed, { exact: true })
        )
        .toBeVisible();
      await expect.element(notes).toHaveValue('First local note');
    }
    await unmount();
    await mountEditor({ client });
    await expect.element(notes).toHaveValue(committed.editSet.prompt);
    await notes.fill('Edit made after reopening');
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
    expect(rpc.save).toHaveBeenLastCalledWith({
      data: {
        imageId,
        revision: committed.revision,
        editSet: { ...committed.editSet, prompt: 'Edit made after reopening' },
      },
    });
    const current = draft(3, {
      ...committed.editSet,
      prompt: 'Edit made after reopening',
    });
    await vi.waitFor(() =>
      expect(client.getQueryData(draftQuery.queryKey)).toEqual(current)
    );
    await expect.element(notes).toHaveValue(current.editSet.prompt);
  }
);

it.each(['normal', 'interrupted notifications'] as const)(
  'clears failed recovery after an autosave conflict with %s',
  async (scenario) => {
    const failure = new Error('Autosave conflict listener failed');
    const logError = watchReloadErrors();
    const info = watchInfoToasts();
    const errorToast = vi.spyOn(toast, 'error');
    onTestFinished(() => {
      errorToast.mockRestore();
    });
    if (scenario === 'interrupted notifications')
      await throwOnNextDraftLoad(failure);
    await mountEditor();
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
    await openRender.click();
    await confirm.click();
    await expect.element(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    const latest = draft(2, { ...initial.editSet, prompt: 'Other tab notes' });
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Local note');
    await expect.element(notes).toHaveValue(latest.editSet.prompt);
    await vi.waitFor(() =>
      expect(info).toHaveBeenLastCalledWith(
        i18n.t('rendering:editor.draftReloaded')
      )
    );
    if (scenario === 'interrupted notifications') {
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        'rendering.draft.reload.error',
        {
          error: failure,
          details: { outcome: 'applied', source: 'autosave' },
        }
      );
    } else expect(logError).not.toHaveBeenCalled();
    expect(errorToast).not.toHaveBeenCalled();

    await notes.fill('Follow-up note');
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2), {
      timeout: 2500,
    });
    expect(rpc.save).toHaveBeenLastCalledWith({
      data: {
        imageId,
        revision: 2,
        editSet: { ...latest.editSet, prompt: 'Follow-up note' },
      },
    });
    await openRender.click();
    await expect.element(dialog.getByRole('alert')).not.toBeInTheDocument();
    await expect.element(confirm).toBeEnabled();
  }
);

it.each(['background', 'render flush'] as const)(
  'recovers from a conflict apply failure during %s',
  async (scenario) => {
    watchReloadErrors();
    const info = watchInfoToasts();
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    const { onSubmitted } = await mountEditor({ showNotifications: true });
    const saving = Promise.withResolvers<{ type: 'conflict'; draft: Draft }>();
    rpc.save.mockReturnValueOnce(saving.promise);
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Unsaved note');
    const noteInput = notes.element() as HTMLTextAreaElement;
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce(), {
      timeout: 2500,
    });
    if (scenario === 'render flush') {
      await openRender.click();
      await confirm.click();
      await expect.element(confirm).toHaveAttribute('aria-busy', 'true');
    }
    saving.resolve({
      type: 'conflict',
      draft: draft(2, { ...initial.editSet, prompt: 'Conflict note' }),
    });
    const replacementWarning = i18n.t(
      'rendering:editor.reloadReplacesUnsavedChanges'
    );
    if (scenario === 'background') {
      const editorAlert = page.getByRole('alert');
      await expect
        .element(editorAlert.getByText(applyReloadFailed, { exact: true }))
        .toBeVisible();
      await expect
        .element(editorAlert.getByText(replacementWarning, { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole('button', { name: 'Reload draft' }))
        .toBeEnabled();
      await openRender.click();
    }

    const alert = dialog.getByRole('alert');
    const retry = dialog.getByRole('button', { name: 'Reload draft' });
    await expect
      .element(alert.getByText(applyReloadFailed, { exact: true }))
      .toBeVisible();
    await expect
      .element(alert.getByText(replacementWarning, { exact: true }))
      .toBeVisible();
    await expect.element(confirm).toBeDisabled();
    expect(noteInput.value).toBe('Unsaved note');
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.single).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();

    const latest = draft(3, { ...initial.editSet, prompt: 'Latest note' });
    const failedRetry = Promise.withResolvers<Draft>();
    onTestFinished(() => failedRetry.resolve(latest));
    rpc.draft
      .mockReturnValueOnce(failedRetry.promise)
      .mockResolvedValue(latest);
    await expect.element(retry).toBeEnabled();
    await chooseBatch();
    await retry.click();
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
    await expect.element(placementSelect).toBeDisabled();
    await expect
      .element(dialog.getByRole('checkbox', { name: 'chair-b' }))
      .toBeDisabled();
    const single = dialog.getByRole('button', { name: 'Single render' });
    await expect.element(single).toBeDisabled();
    await expect.element(confirm).toBeDisabled();
    failedRetry.reject(new Error('Draft unavailable'));
    await expect
      .element(alert.getByText(reloadFailed, { exact: true }))
      .toBeVisible();
    await expect
      .element(alert.getByText(replacementWarning, { exact: true }))
      .toBeVisible();
    await expect.element(retry).toHaveFocus();
    expect(noteInput.value).toBe('Unsaved note');
    await single.click();
    await retry.click();
    await expect.element(alert).not.toBeInTheDocument();
    await expect
      .element(
        dialog.getByRole('heading', { name: i18n.t('rendering:render.title') })
      )
      .toHaveFocus();
    await expect.element(confirm).toBeEnabled();
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent(draftChanged);
    expect(noteInput.value).toBe('Latest note');
    expect(info).toHaveBeenCalledExactlyOnceWith(
      i18n.t('rendering:editor.draftReloaded')
    );
    expect(rpc.draft).toHaveBeenCalledTimes(3);
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await openRender.click();
    await expect
      .element(dialog.getByRole('status'))
      .not.toHaveTextContent(draftChanged);
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledExactlyOnceWith({
      data: { imageId, revision: 3 },
    });
  }
);

it.each(['resolves', 'rejects'] as const)(
  'reports that edits superseded the autosave retry when the fetch %s',
  async (settlement) => {
    watchReloadErrors();
    const info = watchInfoToasts();
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    const { onSubmitted } = await mountEditor();
    let serverDraft = draft(2, initial.editSet);
    rpc.save.mockImplementation(async ({ data }) => {
      if (data.revision !== serverDraft.revision) {
        return { type: 'conflict', draft: serverDraft };
      }
      serverDraft = draft(serverDraft.revision + 1, data.editSet);
      return { type: 'saved', draft: serverDraft };
    });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Unsaved note');
    const retry = page.getByRole('button', { name: 'Reload draft' });
    await expect.element(retry).toBeEnabled();
    await notes.fill('Edited before retry');
    await expect.element(retry).toBeEnabled();

    const reloading = Promise.withResolvers<Draft>();
    onTestFinished(() => reloading.resolve(serverDraft));
    rpc.draft.mockReturnValueOnce(reloading.promise);
    await retry.click();
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
    await openRender.click();
    await expect
      .element(dialog.getByRole('button', { name: 'Reload draft' }))
      .toHaveAttribute('aria-busy', 'true');
    await expect.element(confirm).toBeDisabled();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(retry).toHaveAttribute('aria-busy', 'true');

    await notes.fill('Newer local note');
    serverDraft = draft(3, {
      ...initial.editSet,
      prompt: 'Latest server note',
    });
    if (settlement === 'resolves') reloading.resolve(serverDraft);
    else reloading.reject(new Error('Draft unavailable'));
    const superseded = i18n.t('rendering:editor.reloadSuperseded');
    await expect
      .element(page.getByRole('alert').getByText(superseded))
      .toBeVisible();
    await expect
      .element(
        page
          .getByRole('alert')
          .getByText(i18n.t('rendering:editor.reloadReplacesUnsavedChanges'))
      )
      .toBeVisible();
    await expect.element(retry).toBeEnabled();
    await expect.element(notes).toHaveValue('Newer local note');
    await expect.element(notes).toHaveFocus();
    await openRender.click();
    await expect
      .element(dialog.getByRole('alert').getByText(superseded))
      .toBeVisible();
    await expect.element(confirm).toBeDisabled();
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    const applying = Promise.withResolvers<Draft>();
    onTestFinished(() => applying.resolve(serverDraft));
    rpc.draft.mockReturnValueOnce(applying.promise);
    await retry.click();
    await expect.element(retry).toHaveAttribute('aria-busy', 'true');
    const moveTool = page.getByRole('button', { name: 'Move' });
    const selectRegion = page.getByRole('button', { name: 'Select region' });
    if (settlement === 'rejects') await selectRegion.click();
    applying.resolve(serverDraft);
    await expect.element(notes).toHaveValue('Latest server note');
    await expect.element(retry).not.toBeInTheDocument();
    await expect
      .element(settlement === 'resolves' ? moveTool : selectRegion)
      .toHaveFocus();
    await openRender.click();
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent(draftChanged);
    await expect.element(confirm).toBeEnabled();
    expect(rpc.single).not.toHaveBeenCalled();
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledExactlyOnceWith({
      data: { imageId, revision: 3 },
    });
  }
);

it.each([503, 401])(
  'uses the app query retry policy for a reload GET that returns %i',
  async (status) => {
    watchReloadErrors();
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    const client = createAppQueryClient();
    const defaults = client.getDefaultOptions();
    client.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, retryDelay: 0 },
    });
    await mountEditor({ client });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    const latest = draft(2, { ...initial.editSet, prompt: 'Server note' });
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
    await notes.fill('Local note');
    const retry = page.getByRole('button', { name: 'Reload draft' });
    await expect.element(retry).toBeEnabled();

    rpc.draft.mockRejectedValueOnce({ status });
    if (status === 503) rpc.draft.mockRejectedValueOnce({ status });
    rpc.draft.mockResolvedValueOnce(latest);
    await retry.click();
    if (status === 503) {
      await expect.element(notes).toHaveValue('Server note');
      await expect.element(retry).not.toBeInTheDocument();
      expect(rpc.draft).toHaveBeenCalledTimes(4);
    } else {
      await expect
        .element(page.getByRole('alert').getByText(reloadFailed))
        .toBeVisible();
      await expect.element(notes).toHaveValue('Local note');
      await expect.element(retry).toBeEnabled();
      expect(rpc.draft).toHaveBeenCalledTimes(2);
    }
  }
);

it.each(['onMutate', 'onSuccess'] as const)(
  'keeps one recovery outcome when the mutation lifecycle throws in %s',
  async (lifecycle) => {
    const logError = watchReloadErrors();
    const logOutcome = vi
      .spyOn(frontendLogger, 'info')
      .mockImplementation(() => {
        if (lifecycle === 'onSuccess') throw new Error('Telemetry unavailable');
      });
    onTestFinished(() => {
      logOutcome.mockRestore();
    });
    if (lifecycle === 'onSuccess') {
      watchInfoToasts().mockImplementation(() => {
        throw new Error('Toast unavailable');
      });
    }
    const unexpected = new Error('Mutation lifecycle failed');
    const client = new QueryClient({
      mutationCache: new MutationCache({
        onMutate: (_variables, mutation) => {
          if (
            lifecycle === 'onMutate' &&
            mutation.options.mutationKey?.at(-1) === 'reloadConflictDraft'
          ) {
            throw unexpected;
          }
        },
        onSuccess: (_data, _variables, _context, mutation) => {
          if (
            lifecycle === 'onSuccess' &&
            mutation.options.mutationKey?.at(-1) === 'reloadConflictDraft'
          ) {
            throw unexpected;
          }
        },
      }),
    });
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    await mountEditor({ client });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    const retry = page.getByRole('button', { name: 'Reload draft' });
    const latest = draft(2, { ...initial.editSet, prompt: 'Server note' });
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
    await notes.fill('Local note');
    await expect.element(retry).toBeEnabled();
    rpc.draft.mockResolvedValueOnce(latest);
    logError.mockClear();

    await retry.click();
    if (lifecycle === 'onMutate') {
      await expect
        .element(page.getByRole('alert').getByText(unexpectedReloadFailed))
        .toBeVisible();
      await expect.element(notes).toHaveValue('Local note');
      await expect.element(retry).toBeEnabled();
      expect(rpc.draft).toHaveBeenCalledOnce();
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        'rendering.draft.reload.error',
        {
          error: unexpected,
          details: { outcome: 'reload_failed', source: 'autosave' },
        }
      );
    } else {
      await expect.element(notes).toHaveValue('Server note');
      await expect.element(retry).not.toBeInTheDocument();
      await openRender.click();
      await expect.element(confirm).toBeEnabled();
      await expect
        .element(dialog.getByRole('status'))
        .toHaveTextContent(draftChanged);
      expect(logError).not.toHaveBeenCalled();
    }
    expect(logOutcome).toHaveBeenCalledExactlyOnceWith(
      'rendering.draft.conflict_reload.outcome',
      {
        details:
          lifecycle === 'onMutate'
            ? { outcome: 'reload_failed', stage: 'unexpected' }
            : { outcome: 'applied' },
      }
    );
  }
);

it('reports an offline dialog retry while a dirty draft is waiting to save', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { networkMode: 'online' },
    },
  });
  await mountEditor({ client });
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
  await openRender.click();
  await confirm.click();
  const retry = dialog.getByRole('button', { name: 'Reload draft' });
  await expect.element(retry).toBeEnabled();
  await dialog.getByRole('button', { name: 'Close' }).click();

  onlineManager.setOnline(false);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Unsent note');
  const notesField = notes.element() as HTMLTextAreaElement;
  await openRender.click();
  await retry.click();
  await expect
    .element(
      dialog.getByRole('alert').getByText(retryReloadFailed, { exact: true })
    )
    .toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(notesField.value).toBe('Unsent note');
  expect(rpc.save).not.toHaveBeenCalled();
  expect(rpc.draft).toHaveBeenCalledTimes(2);

  const reconnect = vi.spyOn(client.getQueryCache(), 'onOnline');
  onTestFinished(() => reconnect.mockRestore());
  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
      data: {
        imageId,
        revision: 1,
        editSet: { ...initial.editSet, prompt: 'Unsent note' },
      },
    })
  );
  expect(rpc.draft).toHaveBeenCalledTimes(2);
});

it('ends a manual reload when the connection drops during its save and waits for a new click', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const saving = Promise.withResolvers<void>();
  const allowSave = Promise.withResolvers<void>();
  onTestFinished(() => allowSave.resolve());
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { networkMode: 'online' },
    },
    mutationCache: new MutationCache({
      onMutate: (_variables, mutation) => {
        if (mutation.options.mutationKey?.at(-1) !== 'saveDraft') return;
        saving.resolve();
        return allowSave.promise;
      },
    }),
  });
  const errorToast = vi.spyOn(toast, 'error');
  onTestFinished(() => errorToast.mockRestore());
  await mountEditor({ client });
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
  await openRender.click();
  await confirm.click();
  const retry = dialog.getByRole('button', { name: 'Reload draft' });
  await expect.element(retry).toBeEnabled();
  await dialog.getByRole('button', { name: 'Close' }).click();

  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Unsent note');
  const notesField = notes.element() as HTMLTextAreaElement;
  await saving.promise;
  rpc.save.mockRejectedValueOnce(new Error('Save unavailable'));
  await openRender.click();
  await retry.click();
  await expect.element(retry).toHaveAttribute('aria-busy', 'true');
  onlineManager.setOnline(false);
  allowSave.resolve();

  await expect.element(retry).toBeEnabled();
  await expect.element(retry).toHaveFocus();
  await expect
    .element(dialog.getByRole('alert'))
    .toHaveTextContent(retryReloadFailed);
  await vi.waitFor(() =>
    expect(
      client.getMutationCache().find({
        mutationKey: renderingQueries.saveDraft().mutationKey,
      })?.state
    ).toMatchObject({ status: 'success', data: { type: 'offline' } })
  );
  expect(rpc.save).not.toHaveBeenCalled();

  const reconnect = vi.spyOn(client.getQueryCache(), 'onOnline');
  onTestFinished(() => reconnect.mockRestore());
  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  expect(rpc.draft).toHaveBeenCalledTimes(2);
  expect(errorToast).toHaveBeenCalledExactlyOnceWith(
    i18n.t('rendering:editor.saveFailed')
  );
  expect(notesField.value).toBe('Unsent note');

  rpc.draft.mockResolvedValueOnce(
    draft(2, { ...initial.editSet, prompt: 'Unsent note' })
  );
  await retry.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(3));
  await expect.element(retry).not.toBeInTheDocument();
});

it.each(['clean', 'dirty'] as const)(
  'blocks offline confirmation with a cached plan and a %s draft',
  async (draftState) => {
    const wasOnline = onlineManager.isOnline();
    onTestFinished(() => onlineManager.setOnline(wasOnline));
    const client = new QueryClient({
      defaultOptions: { mutations: { networkMode: 'online' } },
    });
    const { onSubmitted } = await mountEditor({ client });
    await openRender.click();
    await expect.element(confirm).toBeEnabled();
    await dialog.getByRole('button', { name: 'Close' }).click();

    onlineManager.setOnline(false);
    if (draftState === 'dirty') {
      const notes = page.getByRole('textbox', {
        name: 'Notes for every model',
      });
      await notes.fill('Unsent note');
      await page.getByRole('button', { name: 'Undo' }).click();
      await expect.element(notes).toHaveValue('');
      expect(rpc.save).not.toHaveBeenCalled();
    }
    await openRender.click();
    await expect
      .element(dialog.getByTestId('plan-model').first())
      .toBeVisible();
    await expect
      .element(dialog.getByRole('status'))
      .toHaveTextContent('Reconnect to render.');
    await expect.element(confirm).toBeDisabled();
    await expect.element(confirm).not.toHaveAttribute('aria-busy');

    onlineManager.setOnline(true);
    await expect.element(confirm).toBeEnabled();
    expect(rpc.single).not.toHaveBeenCalled();
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(['render'])
    );
    expect(rpc.single).toHaveBeenCalledOnce();
  }
);

it('ends confirmation when the connection drops during the save and requires a new click', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const info = watchInfoToasts();
  const { onSubmitted } = await mountEditor();
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  const saved = draft(2, { ...initial.editSet, prompt: 'Unsent note' });
  onTestFinished(() => saving.resolve({ type: 'saved', draft: saved }));
  rpc.save.mockReturnValueOnce(saving.promise);
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill(saved.editSet.prompt);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  await expect.element(confirm).toHaveAttribute('aria-busy', 'true');

  onlineManager.setOnline(false);
  await expect.element(confirm).not.toHaveAttribute('aria-busy');
  await expect.element(confirm).toBeDisabled();
  expect(info).toHaveBeenCalledExactlyOnceWith(
    i18n.t('rendering:render.connectionLost')
  );
  expect(rpc.single).not.toHaveBeenCalled();

  onlineManager.setOnline(true);
  saving.resolve({ type: 'saved', draft: saved });
  await expect
    .element(page.getByText('Saved', { exact: true }))
    .toBeInTheDocument();
  await expect.element(confirm).toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();

  await confirm.click();
  await vi.waitFor(() =>
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(['render'])
  );
  expect(rpc.single).toHaveBeenCalledExactlyOnceWith({
    data: { imageId, revision: 2 },
  });
});

it('reports a failed save once when confirmation already ended for a disconnect', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const errorToast = vi.spyOn(toast, 'error');
  onTestFinished(() => errorToast.mockRestore());
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  onTestFinished(() => saving.resolve({ type: 'saved', draft: initial }));
  rpc.save
    .mockReturnValueOnce(saving.promise)
    .mockRejectedValueOnce(new TypeError('Still unavailable on reconnect'));
  const { client, onSubmitted } = await mountEditor();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Keep this unsaved edit');
  // Start the shared save from the debounce so confirmation becomes a second waiter.
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  await openRender.click();
  await confirm.click();
  await expect.element(confirm).toHaveAttribute('aria-busy', 'true');

  onlineManager.setOnline(false);
  await expect.element(confirm).not.toHaveAttribute('aria-busy');
  saving.reject(new Error('Save failed after disconnect'));
  await vi.waitFor(() =>
    expect(errorToast).toHaveBeenCalledExactlyOnceWith(
      i18n.t('rendering:editor.saveFailed')
    )
  );
  const reconnect = vi.spyOn(client.getQueryCache(), 'onOnline');
  onTestFinished(() => reconnect.mockRestore());

  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(errorToast).toHaveBeenCalledTimes(2));
  await expect.element(confirm).toBeEnabled();
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledTimes(2));
  expect(rpc.save).toHaveBeenCalledTimes(2);
  expect(rpc.single).not.toHaveBeenCalled();
  expect(onSubmitted).not.toHaveBeenCalled();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.element(notes).toHaveValue('Keep this unsaved edit');
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect
    .element(page.getByTestId('draft-status'))
    .toHaveTextContent('Saved');
  expect(rpc.save).toHaveBeenCalledTimes(3);
});

it('reports a dispatched save that rejects after the editor unmounts', async () => {
  const errorToast = vi.spyOn(toast, 'error');
  onTestFinished(() => errorToast.mockRestore());
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  onTestFinished(() => saving.resolve({ type: 'saved', draft: initial }));
  rpc.save.mockReturnValueOnce(saving.promise);
  const { unmount } = await mountEditor();
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('Unsent note');
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  await unmount();
  saving.reject(new Error('Save failed after navigation'));
  await vi.waitFor(() =>
    expect(errorToast).toHaveBeenCalledExactlyOnceWith(
      i18n.t('rendering:editor.saveFailed')
    )
  );
  expect(rpc.save).toHaveBeenCalledOnce();
});

it.each([
  {
    localPrompt: 'Local edit ',
    committedPrompt: 'Local edit',
    status: 'Saved',
    conflict: false,
  },
  {
    localPrompt: 'Local edit',
    committedPrompt: 'Other tab edit',
    status: 'Unsaved changes',
    conflict: true,
  },
])(
  'reconciles a reconnect conflict with server content "$committedPrompt"',
  async ({ localPrompt, committedPrompt, status, conflict }) => {
    const wasOnline = onlineManager.isOnline();
    onTestFinished(() => onlineManager.setOnline(wasOnline));
    rpc.save
      .mockRejectedValueOnce(
        Object.assign(new Error('Temporary gateway failure'), { status: 503 })
      )
      .mockResolvedValueOnce({
        type: 'conflict',
        draft: draft(2, { ...initial.editSet, prompt: committedPrompt }),
      });
    await mountEditor();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill(localPrompt);
    await expect
      .element(page.getByRole('button', { name: 'Retry save' }))
      .toBeEnabled();
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
    await expect
      .element(page.getByRole('button', { name: 'Retry save' }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByTestId('draft-status'))
      .toHaveTextContent(status);
    await expect.element(notes).toHaveValue(localPrompt);
    expect(
      page.getByRole('button', { name: 'Reload draft' }).query() !== null
    ).toBe(conflict);
  }
);

it.each([
  { action: 'autosave', mode: null },
  { action: 'Retry save', mode: null },
  { action: 'Render', mode: 'single' },
  { action: 'Batch render', mode: 'batch' },
  { action: 'Save and leave', mode: null },
] as const)(
  'saves newer edits over a recovered revision through $action',
  async ({ action, mode }) => {
    let committed = initial;
    let lostConflict = action === 'Retry save';
    const finishing = Promise.withResolvers<void>();
    onTestFinished(() => finishing.resolve());
    rpc.save.mockImplementation(
      async ({
        data,
      }: {
        data: { revision: number; editSet: Draft['editSet'] };
      }) => {
        if (data.revision !== committed.revision) {
          if (lostConflict) {
            lostConflict = false;
            throw new TypeError('Lost conflict response');
          }
          return { type: 'conflict', draft: committed };
        }
        if (committed === initial) {
          committed = draft(2, zEditSet().parse(data.editSet));
          throw new TypeError('Lost save response');
        }
        await finishing.promise;
        committed = draft(data.revision + 1, zEditSet().parse(data.editSet));
        return { type: 'saved', draft: committed };
      }
    );
    const { history } = await mountEditor({
      guardNavigation: action === 'Save and leave',
    });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    const retry = page.getByRole('button', { name: 'Retry save' });
    const status = page.getByTestId('draft-status');
    await notes.fill('Earlier edit ');
    await expect.element(retry).toBeEnabled();
    expect(committed.editSet.prompt).toBe('Earlier edit');
    await notes.fill('Newer edit');

    if (action === 'Retry save') {
      await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
      await retry.click();
    } else if (mode) {
      await openReview(mode);
      await confirm.click();
    } else if (action === 'Save and leave') {
      if (!history) throw new Error('Expected a routed editor');
      history.push('/outside');
      await page.getByRole('button', { name: action }).click();
    }

    const attempts = action === 'Retry save' ? 4 : 3;
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(attempts), {
      timeout: 4000,
    });
    expect(rpc.save).toHaveBeenLastCalledWith({
      data: {
        imageId,
        revision: 2,
        editSet: { ...initial.editSet, prompt: 'Newer edit' },
      },
    });
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    if (history) expect(history.location.pathname).toBe('/edit');
    else if (!mode) await expect.element(notes).toHaveValue('Newer edit');

    finishing.resolve();
    if (action === 'Save and leave') {
      await expect
        .element(page.getByRole('heading', { name: 'Outside the editor' }))
        .toBeVisible();
    } else if (mode) {
      await vi.waitFor(() => expectSubmission(mode, 3));
    } else {
      await expect.element(status).toHaveTextContent('Saved');
    }
    expect(committed.revision).toBe(3);
    expect(committed.editSet.prompt).toBe('Newer edit');
    expect(rpc.save).toHaveBeenCalledTimes(attempts);
  }
);

it('explains an offline retry without dispatching a save', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const info = watchInfoToasts();
  rpc.save.mockRejectedValueOnce(new TypeError('Lost connection'));
  await mountEditor();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  const retry = page.getByRole('button', { name: 'Retry save' });
  await notes.fill('Unsaved note');
  await expect.element(retry).toBeEnabled();
  onlineManager.setOnline(false);
  await retry.click();
  await vi.waitFor(() =>
    expect(info).toHaveBeenCalledExactlyOnceWith(
      i18n.t('rendering:editor.saveOffline')
    )
  );
  expect(rpc.save).toHaveBeenCalledOnce();
  await expect.element(notes).toHaveValue('Unsaved note');
});

it('keeps autosave active when adding and removing the base image search parameter', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  onlineManager.setOnline(false);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Keep editing the same image');
  const baseSearch = `?sourceImageId=${imageId}`;
  history.push(`/edit${baseSearch}`);
  await vi.waitFor(() => expect(history.location.search).toBe(baseSearch));
  history.back();
  await vi.waitFor(() => expect(history.location.search).toBe(''));
  await expect.element(notes).toHaveValue('Keep editing the same image');
  onlineManager.setOnline(true);
  await expect
    .element(page.getByTestId('draft-status'))
    .toHaveTextContent('Saved');
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: 'Keep editing the same image' },
    },
  });
});

it('keeps dirty edits on navigation and a source switch until the user chooses to leave', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const leave = page.getByRole('dialog', { name: 'You have unsaved changes' });
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await expect.element(notes).toHaveValue('');
  onlineManager.setOnline(false);
  await notes.fill('Do not save this');
  history.push('/outside');
  await expect
    .element(leave.getByRole('button', { name: 'Keep editing' }))
    .toHaveFocus();
  await leave.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(notes).toHaveValue('Do not save this');
  expect(history.location.pathname).toBe('/edit');

  history.push('/edit?sourceImageId=null');
  await expect.element(leave).toBeVisible();
  expect(history.location.search).toBe('');
  await leave.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(leave).not.toBeInTheDocument();

  history.push('/edit?sourceImageId=another');
  await expect.element(leave).toBeVisible();
  expect(history.location.search).toBe('');
  await leave.getByRole('button', { name: 'Save and leave' }).click();
  await expect
    .element(leave.getByRole('alert'))
    .toHaveTextContent('Reconnect to save your changes.');
  await leave.getByRole('button', { name: 'Leave without saving' }).click();
  await vi.waitFor(() =>
    expect(history.location.search).toBe('?sourceImageId=another')
  );
  onlineManager.setOnline(true);
  expect(rpc.save).not.toHaveBeenCalled();
});

it('suppresses a late save error after explicitly discarding the draft', async () => {
  const errorToast = vi.spyOn(toast, 'error');
  onTestFinished(() => errorToast.mockRestore());
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  onTestFinished(() => saving.resolve({ type: 'saved', draft: initial }));
  rpc.save.mockReturnValueOnce(saving.promise);
  const { history, client } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('Discard this edit');
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  history.push('/outside');
  await page.getByRole('button', { name: 'Leave without saving' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Outside the editor' }))
    .toBeVisible();
  const error = new Error('Dispatched save failed');
  saving.reject(error);
  await vi.waitFor(() =>
    expect(client.getMutationCache().getAll()[0]?.state.error).toBe(error)
  );
  expect(errorToast).not.toHaveBeenCalled();
});

const interruptDiscard = async (
  history: ReturnType<typeof createMemoryHistory>
) => {
  const blockDeparture = vi.fn(() => true);
  const unblock = history.block({
    blockerFn: blockDeparture,
    enableBeforeUnload: false,
  });
  onTestFinished(unblock);
  history.push('/outside');
  await page.getByRole('button', { name: 'Leave without saving' }).click();
  await vi.waitFor(() => expect(blockDeparture).toHaveBeenCalledOnce());
  unblock();
  expect(history.location.pathname).toBe('/edit');
};

const retainedNote = 'Keep this note if the editor stays open';

const discardOffline = async (elapsedOffline: number) => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  const status = page.getByTestId('draft-status');
  await expect.element(notes).toBeVisible();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    onlineManager.setOnline(false);
    await notes.fill(retainedNote);
    await expect.element(status).toHaveTextContent('Unsaved changes');
    await vi.advanceTimersByTimeAsync(elapsedOffline);
    await interruptDiscard(history);
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(rpc.save).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
  await expect.element(notes).toHaveValue(retainedNote);
  await expect.element(status).toHaveTextContent('Unsaved changes');
  return { history, notes, status };
};

it('resumes a paused debounce by editing after an interrupted discard', async () => {
  const { notes, status } = await discardOffline(0);
  await notes.fill('Keep the newer note');
  await expect
    .element(status.and(page.getByText('Saved', { exact: true })))
    .toBeVisible();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: 'Keep the newer note' },
    },
  });
});

it('saves and leaves after an interrupted discard of an offline draft', async () => {
  const { history } = await discardOffline(800);
  history.push('/outside');
  await page.getByRole('button', { name: 'Save and leave' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Outside the editor' }))
    .toBeVisible();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: retainedNote },
    },
  });
});

it('only dispatches the new edit when a save was queued before an interrupted discard', async () => {
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const onMutate = vi.fn().mockImplementationOnce(() => {
    queued.resolve();
    return release.promise;
  });
  const client = new QueryClient({
    mutationCache: new MutationCache({ onMutate }),
  });
  const { history } = await mountEditor({ client, guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Queued edit');
  await queued.promise;
  await interruptDiscard(history);
  await notes.fill('New edit');
  release.resolve();
  await expect
    .element(
      page
        .getByTestId('draft-status')
        .and(page.getByText('Saved', { exact: true }))
    )
    .toBeVisible();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: 'New edit' },
    },
  });
});

it('marks a late successful retry as saved after an interrupted discard', async () => {
  const prompt = 'Saved despite the interrupted departure';
  const committed = draft(2, { ...initial.editSet, prompt });
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  onTestFinished(() => saving.resolve({ type: 'saved', draft: committed }));
  rpc.save
    .mockRejectedValueOnce(new Error('The first save failed'))
    .mockReturnValueOnce(saving.promise);
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  const status = page.getByTestId('draft-status');
  const retry = page.getByRole('button', { name: 'Retry save' });
  await notes.fill(prompt);
  await retry.click();
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
  await interruptDiscard(history);
  saving.resolve({ type: 'saved', draft: committed });
  await expect
    .element(status.and(page.getByText('Saved', { exact: true })))
    .toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(notes).toHaveValue(prompt);

  history.push('/outside');
  await expect
    .element(page.getByRole('heading', { name: 'Outside the editor' }))
    .toBeVisible();
  expect(rpc.save).toHaveBeenCalledTimes(2);
});

it('keeps the newer discarded edit paused after acknowledging an earlier save', async () => {
  const earlier = draft(2, { ...initial.editSet, prompt: 'Earlier edit' });
  const laterPrompt = 'Newer edit that was discarded';
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  onTestFinished(() => saving.resolve({ type: 'saved', draft: earlier }));
  rpc.save.mockReturnValueOnce(saving.promise);
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill(earlier.editSet.prompt);
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce(), {
    timeout: 2000,
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await notes.fill(laterPrompt);
    await interruptDiscard(history);
    saving.resolve({ type: 'saved', draft: earlier });
    await vi.advanceTimersByTimeAsync(800);
    await expect
      .element(page.getByTestId('draft-status'))
      .toHaveTextContent('Unsaved changes');
    await vi.advanceTimersByTimeAsync(800);
    expect(rpc.save).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
  await expect.element(notes).toHaveValue(laterPrompt);

  history.push('/outside');
  await page.getByRole('button', { name: 'Save and leave' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Outside the editor' }))
    .toBeVisible();
  expect(rpc.save).toHaveBeenCalledTimes(2);
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: earlier.revision,
      editSet: { ...initial.editSet, prompt: laterPrompt },
    },
  });
});

it.each(['received', 'lost'] as const)(
  'preserves newer edits after an interrupted discard with a %s save response',
  async (response) => {
    const errorToast = vi.spyOn(toast, 'error');
    onTestFinished(() => errorToast.mockRestore());
    const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
    const committed = draft(2, { ...initial.editSet, prompt: 'Earlier edit' });
    onTestFinished(() => saving.resolve({ type: 'saved', draft: committed }));
    rpc.save
      .mockReturnValueOnce(saving.promise)
      .mockImplementation(async ({ data }) =>
        data.revision === committed.revision
          ? { type: 'saved', draft: draft(3, data.editSet) }
          : { type: 'conflict', draft: committed }
      );
    const { history } = await mountEditor({ guardNavigation: true });
    if (!history) throw new Error('Expected a routed editor');
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Earlier edit');
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce(), {
      timeout: 2000,
    });
    await interruptDiscard(history);
    await notes.fill('Newer edit after the interrupted departure');
    if (response === 'lost') saving.reject(new TypeError('Response lost'));
    else saving.resolve({ type: 'saved', draft: committed });

    const expectedRevisions = response === 'lost' ? [1, 1, 2] : [1, 2];
    await vi.waitFor(
      () => expect(rpc.save).toHaveBeenCalledTimes(expectedRevisions.length),
      { timeout: 4000 }
    );
    await expect
      .element(
        page
          .getByTestId('draft-status')
          .and(page.getByText('Saved', { exact: true }))
      )
      .toBeVisible();
    const calls = rpc.save.mock.calls.map(([{ data }]) => [
      data.revision,
      data.editSet.prompt,
    ]);
    expect(calls).toEqual(
      expectedRevisions.map((revision, index) => [
        revision,
        index === 0
          ? 'Earlier edit'
          : 'Newer edit after the interrupted departure',
      ])
    );
    await expect
      .element(notes)
      .toHaveValue('Newer edit after the interrupted departure');
    expect(errorToast).not.toHaveBeenCalled();
  }
);

it('caches a conflict reload after an interrupted discard without replacing the retained edit', async () => {
  await throwBeforeDraftLoads(
    new Error('First attempt could not apply the newer draft')
  );
  const serverDraft = draft(2, {
    ...initial.editSet,
    prompt: 'Other tab edit',
  });
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: serverDraft });
  const { client, history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Retained edit');
  const reload = page.getByRole('button', { name: 'Reload draft' });
  await expect.element(reload).toBeEnabled();

  const reloading = Promise.withResolvers<Draft>();
  onTestFinished(() => reloading.resolve(serverDraft));
  const latestDraft = draft(3, {
    ...initial.editSet,
    prompt: 'Even newer other tab edit',
  });
  rpc.draft.mockReturnValueOnce(reloading.promise);
  await reload.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  await interruptDiscard(history);
  reloading.resolve(latestDraft);
  const draftKey = renderingQueries.draft({
    scopeKey: okValue(toScopeKey('owner')),
    imageId,
  }).queryKey;
  await vi.waitFor(() =>
    expect(client.getQueryData(draftKey)).toEqual(latestDraft)
  );
  await expect.element(reload).toBeEnabled();
  await expect.element(notes).toHaveValue('Retained edit');
});

it('explains a local apply failure when saving and leaving', async () => {
  await throwBeforeDraftLoads(new Error('Failed to apply the saved draft'));
  rpc.save.mockResolvedValueOnce({
    type: 'conflict',
    draft: draft(2, initial.editSet),
  });
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Keep this local edit');
  await expect
    .element(page.getByText(applyReloadFailed, { exact: true }))
    .toBeVisible();
  history.push('/outside');
  const leave = page.getByRole('dialog', { name: 'You have unsaved changes' });
  await leave.getByRole('button', { name: 'Save and leave' }).click();
  await expect
    .element(leave.getByRole('alert'))
    .toHaveTextContent(i18n.t('rendering:editor.leaveReloadFailed'));
  expect(history.location.pathname).toBe('/edit');
  expect(rpc.save).toHaveBeenCalledOnce();
});

it.each([
  { when: 'before the debounce', elapsedOffline: 0 },
  { when: 'after the save was deferred', elapsedOffline: 800 },
])(
  'preserves offline edits on a conflict after reconnecting $when',
  async ({ elapsedOffline }) => {
    const wasOnline = onlineManager.isOnline();
    onTestFinished(() => onlineManager.setOnline(wasOnline));
    await mountEditor();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await expect.element(notes).toBeVisible();
    rpc.save.mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, {
        ...initial.editSet,
        prompt: 'The other tab saved first',
      }),
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      onlineManager.setOnline(false);
      await notes.fill('Edited offline');
      await expect
        .element(page.getByTestId('draft-status'))
        .toHaveTextContent('Unsaved changes');
      await vi.advanceTimersByTimeAsync(elapsedOffline);
      expect(rpc.save).not.toHaveBeenCalled();
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(800 - elapsedOffline);
    } finally {
      vi.useRealTimers();
    }

    await expect
      .element(page.getByRole('button', { name: 'Reload draft' }))
      .toBeEnabled();
    await expect.element(notes).toHaveValue('Edited offline');
    expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
      data: {
        imageId,
        revision: 1,
        editSet: { ...initial.editSet, prompt: 'Edited offline' },
      },
    });
  }
);

it('protects newer offline edits when an earlier save advances the revision', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  const earlierSave = draft(2, { ...initial.editSet, prompt: 'Earlier edit' });
  onTestFinished(() => saving.resolve({ type: 'saved', draft: earlierSave }));
  rpc.save.mockReturnValueOnce(saving.promise).mockResolvedValueOnce({
    type: 'conflict',
    draft: draft(3, { ...initial.editSet, prompt: 'Edited in another tab' }),
  });
  await mountEditor();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Earlier edit');
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  onlineManager.setOnline(false);
  await notes.fill('Newer offline edit');
  onlineManager.setOnline(true);
  saving.resolve({ type: 'saved', draft: earlierSave });

  await expect
    .element(page.getByRole('button', { name: 'Reload draft' }))
    .toBeEnabled();
  await expect.element(notes).toHaveValue('Newer offline edit');
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: 2,
      editSet: { ...initial.editSet, prompt: 'Newer offline edit' },
    },
  });
});

it.each(['saved', 'conflict', 'failed'] as const)(
  'handles %s when saving and leaving',
  async (outcome) => {
    const { history } = await mountEditor({ guardNavigation: true });
    if (!history) throw new Error('Expected a routed editor');
    const saving = Promise.withResolvers<{
      type: 'saved' | 'conflict';
      draft: Draft;
    }>();
    const committed = draft(2, { ...initial.editSet, prompt: 'Keep my edit' });
    onTestFinished(() => saving.resolve({ type: 'saved', draft: committed }));
    rpc.save.mockReturnValueOnce(saving.promise);
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Keep my edit');
    history.push('/outside');
    const leave = page.getByRole('dialog', {
      name: 'You have unsaved changes',
    });
    await leave.getByRole('button', { name: 'Save and leave' }).click();
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
    expect(history.location.pathname).toBe('/edit');

    if (outcome === 'saved') {
      saving.resolve({ type: 'saved', draft: committed });
      await expect
        .element(page.getByRole('heading', { name: 'Outside the editor' }))
        .toBeVisible();
      history.back();
      await expect.element(notes).toHaveValue('Keep my edit');
      return;
    }
    if (outcome === 'conflict')
      saving.resolve({
        type: 'conflict',
        draft: draft(2, { ...initial.editSet, prompt: 'Other tab' }),
      });
    else saving.reject(new Error('Save unavailable'));
    await expect.element(leave.getByRole('alert')).toBeVisible();
    await leave.getByRole('button', { name: 'Keep editing' }).click();
    await expect.element(notes).toHaveValue('Keep my edit');
    expect(history.location.pathname).toBe('/edit');
  }
);

const leaveAttempts = [
  { attempt: 'starts its own request', savesBeforeLeave: 0 },
  { attempt: 'joins an autosave', savesBeforeLeave: 1 },
] as const;

const cancelSaveAndLeave = async (savesBeforeLeave: 0 | 1) => {
  const { history } = await mountEditor({ guardNavigation: true });
  if (!history) throw new Error('Expected a routed editor');
  const editSet = { ...initial.editSet, prompt: 'Keep my edit' };
  const saving = Promise.withResolvers<{
    type: 'saved' | 'conflict';
    draft: Draft;
  }>();
  onTestFinished(() =>
    saving.resolve({ type: 'saved', draft: draft(2, editSet) })
  );
  rpc.save.mockReturnValueOnce(saving.promise);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill(editSet.prompt);
  if (savesBeforeLeave === 1)
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());

  history.push('/outside');
  const leave = page.getByRole('dialog', { name: 'You have unsaved changes' });
  const saveAndLeave = leave.getByRole('button', { name: 'Save and leave' });
  await expect.element(saveAndLeave).toBeEnabled();
  expect(rpc.save).toHaveBeenCalledTimes(savesBeforeLeave);
  await saveAndLeave.click();
  await expect.element(saveAndLeave).toHaveAttribute('aria-busy', 'true');
  await vi.waitFor(() =>
    expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
      data: { imageId, editSet, revision: initial.revision },
    })
  );

  await leave.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(leave).not.toBeInTheDocument();
  expect(history.location.pathname).toBe('/edit');
  expect(rpc.save).toHaveBeenCalledOnce();
  return { history, notes, editSet, saving };
};

it.each(leaveAttempts)(
  'protects edits after canceling Save and leave that $attempt',
  async ({ savesBeforeLeave }) => {
    const { history, notes, editSet, saving } =
      await cancelSaveAndLeave(savesBeforeLeave);
    saving.resolve({
      type: 'conflict',
      draft: draft(2, { ...editSet, prompt: 'Other tab' }),
    });
    await expect
      .element(page.getByRole('button', { name: 'Reload draft' }))
      .toBeEnabled();
    await expect.element(notes).toHaveValue(editSet.prompt);
    expect(history.location.pathname).toBe('/edit');
    expect(rpc.save).toHaveBeenCalledOnce();
  }
);

it.each(leaveAttempts)(
  'acknowledges a late success without navigating after canceling Save and leave that $attempt',
  async ({ savesBeforeLeave }) => {
    const { history, notes, editSet, saving } =
      await cancelSaveAndLeave(savesBeforeLeave);
    saving.resolve({ type: 'saved', draft: draft(2, editSet) });
    await expect
      .element(page.getByTestId('draft-status'))
      .toHaveTextContent('Saved');
    await expect.element(notes).toHaveValue(editSet.prompt);
    expect(history.location.pathname).toBe('/edit');
    expect(rpc.save).toHaveBeenCalledOnce();
  }
);

it('uses reachable loopback for rendering and reloading with the development opt-in', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: 'always' },
      mutations: { networkMode: 'online' },
    },
  });
  const { onSubmitted } = await mountEditor({
    client,
    allowOfflineLoopback: true,
  });
  await expect.element(openRender).toBeEnabled();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockRejectedValueOnce(new Error('Draft unavailable'));
  onlineManager.setOnline(false);
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('Offline loopback edit');
  await openRender.click();
  await expect.element(confirm).toBeEnabled();
  await expect
    .element(dialog.getByText('Reconnect to render.'))
    .not.toBeInTheDocument();

  await confirm.click();
  const retry = dialog.getByRole('button', { name: 'Reload draft' });
  await expect.element(retry).toBeEnabled();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: 'Offline loopback edit' },
    },
  });
  rpc.draft.mockResolvedValueOnce(draft(3, initial.editSet));
  await retry.click();
  await expect.element(retry).not.toBeInTheDocument();
  await confirm.click();
  await vi.waitFor(() =>
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(['render'])
  );
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 3 },
  });
});

it.each(['editor', 'dialog'] as const)(
  'reports an offline conflict reload from the %s and retries explicitly after reconnecting',
  async (surface) => {
    watchReloadErrors();
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    const wasOnline = onlineManager.isOnline();
    onTestFinished(() => onlineManager.setOnline(wasOnline));
    const client = createAppQueryClient();
    const defaults = client.getDefaultOptions();
    client.setDefaultOptions({
      queries: { ...defaults.queries, networkMode: 'online' },
      mutations: { ...defaults.mutations, networkMode: 'online' },
    });
    await mountEditor({ client });

    const latest = draft(2, { ...initial.editSet, prompt: 'Server note' });
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Local note');
    const notesField = notes.element() as HTMLTextAreaElement;
    await expect
      .element(page.getByRole('button', { name: 'Reload draft' }))
      .toBeEnabled();
    if (surface === 'dialog') await openRender.click();
    const container = surface === 'dialog' ? dialog : page;
    const retry = container.getByRole('button', { name: 'Reload draft' });
    const earlierReadCount = rpc.draft.mock.calls.length;
    onlineManager.setOnline(false);
    await retry.click();
    await expect
      .element(
        container.getByRole('alert').getByText(reloadFailed, { exact: true })
      )
      .toBeVisible();
    await expect.element(retry).toBeEnabled();
    if (surface === 'dialog') await expect.element(confirm).toBeDisabled();
    expect(notesField.value).toBe('Local note');
    expect(rpc.save).toHaveBeenCalledOnce();
    expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount);

    rpc.draft.mockResolvedValueOnce(latest);
    const reconnect = vi.spyOn(client.getQueryCache(), 'onOnline');
    onTestFinished(() => reconnect.mockRestore());
    onlineManager.setOnline(true);
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
    await expect
      .element(
        container.getByRole('alert').getByText(reloadFailed, { exact: true })
      )
      .toBeVisible();
    expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount);
    await retry.click();
    await expect.element(retry).not.toBeInTheDocument();
    expect(notesField.value).toBe('Server note');
    expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount + 1);
  }
);

it.each([
  'keeps the response',
  'keeps a newer cache revision',
  'keeps the cache cleared',
] as const)(
  'can view an accepted render while a pending recovery %s',
  async (scenario) => {
    watchReloadErrors();
    const info = watchInfoToasts();
    await throwBeforeDraftLoads(
      new Error('Could not apply the conflict draft')
    );
    const { client, onSubmitted, unmount } = await mountEditor();
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() =>
      expect(onSubmitted).toHaveBeenCalledWith(['render'])
    );
    await expect.element(dialog).not.toBeInTheDocument();

    const latest = draft(2, { ...initial.editSet, prompt: 'Server note' });
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await notes.fill('Local note');
    await expect
      .element(page.getByRole('button', { name: 'Reload draft' }))
      .toBeEnabled();
    await openRender.click();
    const retry = dialog.getByRole('button', { name: 'Reload draft' });
    await expect.element(retry).toBeEnabled();
    const earlierReadCount = rpc.draft.mock.calls.length;
    const reading = Promise.withResolvers<Draft>();
    onTestFinished(() => reading.resolve(latest));
    rpc.draft.mockReturnValueOnce(reading.promise);
    await retry.click();
    await vi.waitFor(() =>
      expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount + 1)
    );
    await expect.element(retry).toHaveAttribute('aria-busy', 'true');
    await expect.element(confirm).toBeDisabled();

    await dialog.getByRole('button', { name: 'View renders' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await unmount();
    const canonical = renderingQueries.draft({
      scopeKey: okValue(toScopeKey('owner')),
      imageId,
    });
    const returned = draft(3, {
      ...latest.editSet,
      prompt: 'Newer server note',
    });
    const alreadyCached = draft(4, {
      ...latest.editSet,
      prompt: 'Newest server note',
    });
    if (scenario === 'keeps a newer cache revision')
      client.setQueryData(canonical.queryKey, alreadyCached);
    if (scenario === 'keeps the cache cleared')
      client.removeQueries({ queryKey: canonical.queryKey, exact: true });
    reading.resolve(returned);
    await vi.waitFor(() => {
      const [attempt] = client.getMutationCache().findAll({
        mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
      });
      expect(attempt?.state.data).toEqual({ type: 'superseded' });
    });
    const created = vi.mocked(createDraftStore).mock.results[0];
    if (created?.type !== 'return')
      throw new Error('Expected an editor draft store');
    expect(created.value.getState()).toMatchObject({
      revision: 1,
      editSet: { prompt: 'Local note' },
    });
    expect(info).not.toHaveBeenCalled();
    expect(onSubmitted.mock.calls).toEqual([[['render']], [['render']]]);
    expect(rpc.single).toHaveBeenCalledOnce();
    expect(rpc.batch).not.toHaveBeenCalled();
    if (scenario === 'keeps the cache cleared') {
      expect(client.getQueryData(canonical.queryKey)).toBeUndefined();
      return;
    }
    const committed =
      scenario === 'keeps the response' ? returned : alreadyCached;
    expect(client.getQueryData(canonical.queryKey)).toEqual(committed);
    await mountEditor({ client });
    await expect.element(notes).toHaveValue(committed.editSet.prompt);
    await notes.fill('First edit after reopening');
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
    expect(rpc.save).toHaveBeenLastCalledWith({
      data: {
        imageId,
        revision: committed.revision,
        editSet: { ...committed.editSet, prompt: 'First edit after reopening' },
      },
    });
  }
);

it('caches dialog recovery after unmount and keeps the render rejection notification', async () => {
  const info = watchInfoToasts();
  const { client, unmount } = await mountEditor();
  const latest = draft(2, {
    ...initial.editSet,
    prompt: 'Saved after navigation',
  });
  const reading = Promise.withResolvers<Draft>();
  onTestFinished(() => reading.resolve(latest));
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockReturnValueOnce(reading.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  const created = vi.mocked(createDraftStore).mock.results[0];
  if (created?.type !== 'return')
    throw new Error('Expected an editor draft store');

  await unmount();
  reading.resolve(latest);
  const { queryKey } = renderingQueries.draft({
    scopeKey: okValue(toScopeKey('owner')),
    imageId,
  });
  await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual(latest));
  expect(created.value.getState()).toMatchObject({
    revision: initial.revision,
    editSet: initial.editSet,
  });
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);

  await mountEditor({ client });
  await expect
    .element(page.getByRole('textbox', { name: 'Notes for every model' }))
    .toHaveValue('Saved after navigation');
});

it.each([
  ['draft_out_of_date', staleDraftRejection],
  ['batch_placement_missing', missingPlacementRejection],
] as const)(
  'refreshes the cached draft when %s arrives after navigation',
  async (type, rejection) => {
    const info = watchInfoToasts();
    const { client, onSubmitted, unmount } = await mountEditor();
    const latest = draft(2, {
      ...initial.editSet,
      prompt: 'Saved in another tab',
    });
    const submitting = Promise.withResolvers<{ type: typeof type }>();
    onTestFinished(() => submitting.resolve({ type }));
    const submit = type === 'draft_out_of_date' ? rpc.single : rpc.batch;
    submit.mockReturnValueOnce(submitting.promise);
    rpc.draft.mockResolvedValueOnce(latest);
    await openRender.click();
    if (type === 'batch_placement_missing') await chooseBatch();
    await confirm.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const created = vi.mocked(createDraftStore).mock.results[0];
    if (created?.type !== 'return')
      throw new Error('Expected an editor draft store');

    await dialog.getByRole('button', { name: 'Close' }).click();
    await unmount();
    submitting.resolve({ type });

    const { queryKey } = renderingQueries.draft({
      scopeKey: okValue(toScopeKey('owner')),
      imageId,
    });
    await vi.waitFor(() =>
      expect(client.getQueryData(queryKey)).toEqual(latest)
    );
    expect(created.value.getState().revision).toBe(1);
    expect(info).toHaveBeenCalledExactlyOnceWith(rejection);
    expect(onSubmitted).not.toHaveBeenCalled();

    await mountEditor({ client });
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    await expect.element(notes).toHaveValue(latest.editSet.prompt);
    await notes.fill('New local edit');
    await vi.waitFor(() =>
      expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
        data: {
          imageId,
          revision: 2,
          editSet: { ...initial.editSet, prompt: 'New local edit' },
        },
      })
    );
  }
);

it('reports a stale render rejection without waiting for a cache refresh when the mounted draft changed', async () => {
  const info = watchInfoToasts();
  const { client, onSubmitted, unmount } = await mountEditor();
  const submitting = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  const reading = Promise.withResolvers<Draft>();
  const latest = draft(2, { ...initial.editSet, prompt: 'New server edit' });
  onTestFinished(() => {
    submitting.resolve({ type: 'draft_out_of_date' });
    reading.resolve(initial);
  });
  rpc.single.mockReturnValueOnce(submitting.promise);
  rpc.draft.mockReturnValueOnce(reading.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('A newer local edit');
  await openRender.click();
  await expect.element(confirm).toHaveAttribute('aria-busy', 'true');

  submitting.resolve({ type: 'draft_out_of_date' });

  await expect.element(confirm).toBeEnabled();
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
  expect(rpc.draft).toHaveBeenCalledTimes(2);
  expect(onSubmitted).not.toHaveBeenCalled();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.element(notes).toHaveValue('A newer local edit');
  reading.resolve(latest);
  const { queryKey } = renderingQueries.draft({
    scopeKey: okValue(toScopeKey('owner')),
    imageId,
  });
  await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual(latest));
  await expect.element(notes).toHaveValue('A newer local edit');
  await unmount();
  await mountEditor({ client });
  await expect.element(notes).toHaveValue('New server edit');
});

it('logs a failure constructing a draft refresh after navigation', async () => {
  const info = watchInfoToasts();
  const log = watchReloadErrors();
  const { unmount } = await mountEditor();
  const submitting = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  onTestFinished(() => submitting.resolve({ type: 'draft_out_of_date' }));
  rpc.single.mockReturnValueOnce(submitting.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await unmount();

  const error = new Error('Could not construct the refresh query');
  const draftReload = vi
    .spyOn(renderingQueries, 'draftReload')
    .mockImplementationOnce(() => {
      throw error;
    });
  onTestFinished(() => draftReload.mockRestore());
  submitting.resolve({ type: 'draft_out_of_date' });

  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'rendering.draft.reload.error',
      { error, details: { outcome: 'superseded', source: 'editor' } }
    )
  );
  expect(rpc.draft).toHaveBeenCalledOnce();
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
});

it('caches an autosave reload that settles after removal and before passive cleanup', async () => {
  watchReloadErrors();
  const info = watchInfoToasts();
  await throwBeforeDraftLoads(new Error('Could not apply the conflict draft'));
  const conflict = draft(2, { ...initial.editSet, prompt: 'Conflict draft' });
  const latest = draft(3, { ...initial.editSet, prompt: 'Latest draft' });
  const reading = Promise.withResolvers<Draft>();
  onTestFinished(() => reading.resolve(latest));
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: conflict });
  rpc.draft.mockResolvedValueOnce(initial).mockReturnValueOnce(reading.promise);
  const phases: string[] = [];

  function EditorRoute({ editor }: { editor: ReactNode }) {
    const [left, setLeft] = useState(false);
    useLayoutEffect(() => {
      if (left) reading.resolve(latest);
    }, [left]);
    useEffect(() => {
      if (left) phases.push('passive');
    }, [left]);
    return left ? (
      <p>Renders page</p>
    ) : (
      <>
        <button onClick={() => startTransition(() => setLeft(true))}>
          Leave editor
        </button>
        {editor}
      </>
    );
  }

  const { client } = await mountEditor({
    wrapEditor: (editor) => <EditorRoute editor={editor} />,
  });
  const { queryKey } = renderingQueries.draft({
    scopeKey: okValue(toScopeKey('owner')),
    imageId,
  });
  const unsubscribe = client.getQueryCache().subscribe(() => {
    if (
      !phases.includes('cache') &&
      client.getQueryData(queryKey)?.revision === 3
    )
      phases.push('cache');
  });
  onTestFinished(unsubscribe);
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('Unsaved local edit');
  await page.getByRole('button', { name: 'Reload draft' }).click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  const created = vi.mocked(createDraftStore).mock.results[0];
  if (created?.type !== 'return')
    throw new Error('Expected an editor draft store');

  await page.getByRole('button', { name: 'Leave editor' }).click();

  await vi.waitFor(() => expect(phases).toEqual(['cache', 'passive']));
  await vi.waitFor(() => {
    const [attempt] = client.getMutationCache().findAll({
      mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
    });
    expect(attempt?.state.data).toEqual({ type: 'superseded' });
  });
  expect(created.value.getState()).toMatchObject({
    revision: 1,
    editSet: { ...initial.editSet, prompt: 'Unsaved local edit' },
  });
  expect(info).not.toHaveBeenCalled();
});

function SuspendEditor({ until }: { until: Promise<void> | null }) {
  if (until) use(until);
  return null;
}

it('starts draft recovery after the editor is first revealed by Suspense', async () => {
  const reveal = Promise.withResolvers<void>();
  onTestFinished(() => reveal.resolve());
  await mountEditor({
    wrapEditor: (editor) => (
      <Suspense fallback={<p>Waiting for the editor</p>}>
        {editor}
        <SuspendEditor until={reveal.promise} />
      </Suspense>
    ),
  });
  await expect.element(page.getByText('Waiting for the editor')).toBeVisible();
  reveal.resolve();
  await expect.element(openRender).toBeEnabled();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(
    draft(2, { ...initial.editSet, prompt: 'Server draft after reveal' })
  );

  await openRender.click();
  await confirm.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(draftChanged);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect
    .element(page.getByRole('textbox', { name: 'Notes for every model' }))
    .toHaveValue('Server draft after reveal');
});

it('finishes a pending recovery while an ancestor Suspense fallback hides the editor', async () => {
  watchReloadErrors();
  await throwBeforeDraftLoads(new Error('Could not apply the conflict draft'));
  const dismissal = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<Draft>();
  const latest = draft(2, { ...initial.editSet, prompt: 'Server note' });
  onTestFinished(() => {
    dismissal.resolve();
    reading.resolve(latest);
  });
  let hidden = false;
  const { client, changeItems } = await mountEditor({
    wrapEditor: (editor) => (
      <Suspense fallback={<p>Editor temporarily hidden</p>}>
        {editor}
        <SuspendEditor until={hidden ? dismissal.promise : null} />
      </Suspense>
    ),
  });
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
  rpc.draft.mockReturnValueOnce(reading.promise);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Unsaved in this tab');
  await page.getByRole('button', { name: 'Reload draft' }).click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));

  hidden = true;
  await changeItems(['chair-a', 'chair-b']);
  await expect
    .element(page.getByText('Editor temporarily hidden'))
    .toBeVisible();
  reading.resolve(latest);
  await vi.waitFor(() => {
    const [attempt] = client.getMutationCache().findAll({
      mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
    });
    expect(attempt?.state.data).toMatchObject({
      type: 'applied',
      changed: true,
    });
  });

  dismissal.resolve();
  await expect.element(notes).toHaveValue('Server note');
  await expect
    .element(page.getByRole('button', { name: 'Reload draft' }))
    .not.toBeInTheDocument();
});

it('starts a fresh retry for a newer conflict while the earlier fetch is pending', async () => {
  watchReloadErrors();
  const info = watchInfoToasts();
  await throwBeforeDraftLoads(
    new Error('Could not apply the conflict draft'),
    2
  );
  const { client } = await mountEditor();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await expect.element(notes).toBeVisible();
  const created = vi.mocked(createDraftStore).mock.results[0];
  if (created?.type !== 'return')
    throw new Error('Expected an editor draft store');
  const store = created.value;
  const olderDraft = draft(2, {
    ...initial.editSet,
    prompt: 'Older server note',
  });
  const latestDraft = draft(3, {
    ...initial.editSet,
    prompt: 'Latest server note',
  });
  rpc.save
    .mockResolvedValueOnce({ type: 'conflict', draft: olderDraft })
    .mockResolvedValueOnce({ type: 'conflict', draft: latestDraft });
  const earlier = Promise.withResolvers<Draft>();
  const later = Promise.withResolvers<Draft>();
  onTestFinished(() => {
    earlier.resolve(olderDraft);
    later.resolve(latestDraft);
  });
  rpc.draft
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(later.promise);

  await notes.fill('First conflict');
  const editorRetry = page.getByRole('button', { name: 'Reload draft' });
  await expect.element(editorRetry).toBeEnabled();
  await openRender.click();
  const dialogRetry = dialog.getByRole('button', { name: 'Reload draft' });
  await dialogRetry.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.element(dialog).not.toBeInTheDocument();

  // A newer revision becomes current independently of the old retry.
  const base = store.getState();
  base.markSaved({
    base,
    revision: olderDraft.revision,
    version: base.version,
  });
  await notes.fill('Second conflict');
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledTimes(2));
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: olderDraft.revision,
      editSet: { ...initial.editSet, prompt: 'Second conflict' },
    },
  });
  await expect.element(editorRetry).toBeEnabled();
  await openRender.click();
  await dialogRetry.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(3));
  later.resolve(latestDraft);
  await expect.element(dialogRetry).not.toBeInTheDocument();
  await expect.element(confirm).toBeEnabled();
  expect(store.getState()).toMatchObject({
    revision: latestDraft.revision,
    editSet: latestDraft.editSet,
  });

  earlier.resolve(olderDraft);
  await vi.waitFor(() => {
    const retries = client.getMutationCache().findAll({
      mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
    });
    expect(retries.map(({ state }) => state.data)).toEqual([
      { type: 'superseded' },
      { type: 'applied', changed: true, loadVersion: 1 },
    ]);
  });
  expect(info).toHaveBeenCalledExactlyOnceWith(
    i18n.t('rendering:editor.draftReloaded')
  );
  expect(
    client.getQueryData(
      renderingQueries.draft({
        scopeKey: okValue(toScopeKey('owner')),
        imageId,
      }).queryKey
    )
  ).toEqual(latestDraft);
  await expect.element(dialogRetry).not.toBeInTheDocument();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.element(notes).toHaveValue('Latest server note');
});

it('keeps the autosave debounce blocked after a superseded retry and records tagged recovery outcomes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const logError = watchReloadErrors();
  const logOutcome = vi
    .spyOn(frontendLogger, 'info')
    .mockImplementation(() => {});
  onTestFinished(() => {
    logOutcome.mockRestore();
  });
  const onQueryError = vi.fn();
  const client = createAppQueryClient({ onError: onQueryError });
  const latest = draft(2, initial.editSet);
  const store = createDraftStore(initial);
  const editPrompt = (prompt: string) =>
    store.getState().apply((editSet) => ({ ...editSet, prompt }));
  editPrompt('First local edit');
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
  const reloading = Promise.withResolvers<DraftReloadOutcome>();
  onTestFinished(() => reloading.resolve({ type: 'superseded' }));
  const unexpected = new Error('Unexpected reload failure');
  const signal = new AbortController().signal;
  const reloadAction = vi
    .fn<() => Promise<DraftReloadOutcome>>()
    .mockImplementationOnce(() => reloading.promise)
    .mockRejectedValueOnce(unexpected);
  const { result, rerender } = await renderHook(
    () =>
      useDraftAutosave(
        store,
        imageId,
        () => ({ type: 'reload_failed' }),
        () => {},
        () => signal,
        reloadAction
      ),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  const flush = () => result.current.flushAction(store.getState().version);
  await expect(flush()).resolves.toEqual({
    type: 'conflict_reload_failed',
    stage: 'apply',
  });
  await rerender();

  // Return a fetch failure for the old snapshot while local edits use the same revision.
  const attempt = result.current.retryConflictReloadAction();
  editPrompt('Edited during reload');
  await rerender();
  reloading.resolve({ type: 'reload_failed', stage: 'fetch', revision: 1 });
  await attempt;
  await rerender();
  expect(result.current.conflictReloadFailure).toMatchObject({
    revision: 1,
    retrySuperseded: true,
  });
  await vi.advanceTimersByTimeAsync(800);
  expect(rpc.save).toHaveBeenCalledOnce();
  expect(store.getState().editSet.prompt).toBe('Edited during reload');
  await expect(flush()).resolves.toEqual({
    type: 'conflict_reload_failed',
    stage: 'apply',
  });

  await result.current.retryConflictReloadAction();
  await rerender();
  expect(result.current.conflictReloadFailure).toMatchObject({
    revision: 1,
    stage: 'unexpected',
  });
  expect(logError).toHaveBeenCalledExactlyOnceWith(
    'rendering.draft.reload.error',
    {
      error: unexpected,
      details: { outcome: 'reload_failed', source: 'autosave' },
    }
  );
  expect(onQueryError).not.toHaveBeenCalled();
  const outcomes = logOutcome.mock.calls.filter(
    ([event]) => event === 'rendering.draft.conflict_reload.outcome'
  );
  expect(outcomes.map(([, input]) => input?.details)).toEqual([
    { outcome: 'superseded' },
    { outcome: 'reload_failed', stage: 'unexpected' },
  ]);

  // Confirm the controlled clock still runs autosave for a fresh revision.
  store.getState().load(latest);
  editPrompt('Edit on a current revision');
  await rerender();
  await vi.advanceTimersByTimeAsync(800);
  expect(rpc.save).toHaveBeenCalledTimes(2);
  expect(store.getState().revision).toBe(3);
});

it('flushes an autosave conflict immediately and saves a newer revision while a reload is pending', async () => {
  const latest = draft(2, initial.editSet);
  const store = createDraftStore(initial);
  store.getState().apply((editSet) => ({ ...editSet, prompt: 'Dirty draft' }));
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: latest });
  const client = new QueryClient();
  const reloading = Promise.withResolvers<DraftReloadOutcome>();
  onTestFinished(() => reloading.resolve({ type: 'superseded' }));
  const reloadAction = vi.fn(() => reloading.promise);
  const signal = new AbortController().signal;
  const { result } = await renderHook(
    () =>
      useDraftAutosave(
        store,
        imageId,
        () => ({ type: 'reload_failed' }),
        () => {},
        () => signal,
        reloadAction
      ),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  const readVersion = () => store.getState().version;
  await expect(result.current.flushAction(readVersion())).resolves.toEqual({
    type: 'conflict_reload_failed',
    stage: 'apply',
  });
  const retry = result.current.retryConflictReloadAction();
  await vi.waitFor(() => expect(reloadAction).toHaveBeenCalledOnce());
  expect(result.current.retryConflictReloadAction()).toBe(retry);

  const flushedWhileStale = vi.fn();
  void result.current.flushAction(readVersion()).then(flushedWhileStale);
  await vi.waitFor(() =>
    expect(flushedWhileStale).toHaveBeenCalledExactlyOnceWith({
      type: 'conflict_reload_failed',
      stage: 'apply',
    })
  );
  expect(rpc.save).toHaveBeenCalledOnce();

  store.getState().load(latest);
  store
    .getState()
    .apply((editSet) => ({ ...editSet, prompt: 'New revision edit' }));
  const version = readVersion();
  const flushedWhileCurrent = vi.fn();
  void result.current.flushAction(version).then(flushedWhileCurrent);
  await vi.waitFor(() =>
    expect(flushedWhileCurrent).toHaveBeenCalledExactlyOnceWith({
      type: 'ready',
      snapshot: { version, revision: 3 },
    })
  );
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: 2,
      editSet: { ...initial.editSet, prompt: 'New revision edit' },
    },
  });
  reloading.resolve({ type: 'superseded' });
  await retry;
});

it('reports a superseded reload while the original dialog stays open', async () => {
  const { onSubmitted } = await mountEditor({ showNotifications: true });
  const info = watchInfoToasts();
  const loading = Promise.withResolvers<Draft>();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockReturnValueOnce(loading.promise);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await notes.fill('Local note');
  const noteInput = notes.element() as HTMLTextAreaElement;
  const undo = page.getByRole('button', { name: 'Undo' }).element();

  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  expect(info).not.toHaveBeenCalled();
  // Trigger a newer editor change while the modal prevents background interaction.
  undo.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  loading.resolve(draft(3, { ...initial.editSet, prompt: 'Server note' }));

  await expect.element(page.getByText(staleDraftRejection)).toBeVisible();
  await expect.element(confirm).toBeEnabled();
  expect(noteInput.value).toBe('');
  expect(rpc.single).toHaveBeenCalledOnce();
  expect(onSubmitted).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
});

it.each(['succeeds', 'fails'] as const)(
  'preserves newer unsaved edits and reports the rejected render when a superseded reload %s',
  async (outcome) => {
    const { onSubmitted } = await mountEditor({ showNotifications: true });
    const rejection = page.getByText(staleDraftRejection, { exact: true });
    const info = watchInfoToasts();
    const loading = Promise.withResolvers<Draft>();
    const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    rpc.draft.mockReturnValueOnce(loading.promise);
    rpc.save.mockReturnValueOnce(saving.promise);
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
    expect(info).not.toHaveBeenCalled();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.element(rejection).toBeVisible();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    const prompt = 'Keep my new note';
    await notes.fill(prompt);
    if (outcome === 'succeeds')
      loading.resolve(draft(2, { ...initial.editSet, prompt: 'Server draft' }));
    else loading.reject(new Error('Draft unavailable'));

    await expect.element(notes).toHaveValue(prompt);
    expect(onSubmitted).not.toHaveBeenCalled();
    await openRender.click();
    await expect.element(confirm).toBeEnabled();
    await expect.element(dialog.getByRole('status')).toBeEmptyDOMElement();
    await expect.element(dialog.getByRole('alert')).not.toBeInTheDocument();
    expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);

    await confirm.click();
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
    expect(rpc.save).toHaveBeenCalledWith({
      data: { imageId, revision: 1, editSet: { ...initial.editSet, prompt } },
    });
    saving.resolve({
      type: 'saved',
      draft: draft(2, { ...initial.editSet, prompt }),
    });
    await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledOnce());
    expect(rpc.single).toHaveBeenLastCalledWith({
      data: { imageId, revision: 2 },
    });
  }
);

it('shows the changed draft notice across reopens after a detached recovery applies it', async () => {
  const { onSubmitted } = await mountEditor();
  const submitting = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  const latest = draft(2, { ...initial.editSet, prompt: 'Other tab notes' });
  rpc.single.mockReturnValueOnce(submitting.promise);
  rpc.draft.mockResolvedValueOnce(latest);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  submitting.resolve({ type: 'draft_out_of_date' });
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await expect.element(notes).toHaveValue('Other tab notes');

  await openRender.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(draftChanged);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await openRender.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(draftChanged);
  await expect.element(confirm).toBeEnabled();
  await confirm.click();
  await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(['render']));
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 2 },
  });
});

it('withdraws a confirmation dismissed while the draft is saving', async () => {
  const { onSubmitted } = await mountEditor({ showNotifications: true });
  const saving = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  rpc.save.mockReturnValueOnce(saving.promise);
  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('Save this note');
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  await openRender.click();
  saving.resolve({
    type: 'saved',
    draft: draft(2, { ...initial.editSet, prompt: 'Save this note' }),
  });
  await expect.element(confirm).toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();
  expect(onSubmitted).not.toHaveBeenCalled();
  expect(toast.getToasts()).toHaveLength(0);
});

it('requires separate confirmation to repeat a render accepted after dismissal', async () => {
  const user = setupUser();
  const { onSubmitted } = await mountEditor();
  const submitting = Promise.withResolvers<typeof success>();
  const repeating = Promise.withResolvers<typeof success>();
  rpc.single.mockReturnValueOnce(submitting.promise);
  rpc.single.mockReturnValueOnce(repeating.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  await openRender.click();
  await expect.element(confirm).toBeDisabled();
  submitting.resolve(success);
  await expect.element(confirm).toHaveTextContent('Render again');
  await expect.element(confirm).toBeEnabled();
  await expect
    .element(
      dialog
        .getByRole('status')
        .filter({ hasText: 'A previous render started.' })
    )
    .toBeVisible();
  expect(onSubmitted).not.toHaveBeenCalled();

  await confirm.click();
  const confirmRepeat = dialog.getByRole('button', {
    name: 'Confirm repeat render',
  });
  await expect.element(confirmRepeat).toBeEnabled();
  await expect.element(confirm).toBeDisabled();
  await expect
    .element(
      dialog.getByText('Repeating this submission can incur another charge.')
    )
    .toBeVisible();
  expect(rpc.single).toHaveBeenCalledOnce();
  await dialog.getByRole('button', { name: 'Cancel repeat' }).click();
  await expect.element(confirmRepeat).not.toBeInTheDocument();

  await confirm.click();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await openRender.click();
  await expect.element(confirm).toHaveTextContent('Render again');
  await expect.element(confirm).toBeEnabled();
  await expect.element(confirmRepeat).not.toBeInTheDocument();
  await confirm.click();
  await user.tab();
  await user.tab();
  await expect.element(confirmRepeat).toHaveFocus();
  await user.keyboard('{Enter}');
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledTimes(2));
  await expect
    .element(dialog.getByRole('heading', { name: 'Render with every model' }))
    .toHaveFocus();
  await expect
    .element(dialog.getByRole('button', { name: 'Close' }))
    .toBeEnabled();
  repeating.resolve(success);
  await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledWith(['render']));
  expect(rpc.single).toHaveBeenCalledTimes(2);
});

it('shows the accepted batch and lets the user view it after reopening', async () => {
  const { onSubmitted } = await mountEditor();
  const submitting = Promise.withResolvers<typeof success>();
  const renderIds = ['first-render', 'second-render'];
  rpc.batch.mockReturnValueOnce(submitting.promise);
  await openRender.click();
  await chooseBatch();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.batch).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  submitting.resolve({ ...success, renderIds });
  await openRender.click();
  await expect
    .element(
      dialog
        .getByRole('status')
        .filter({ hasText: 'A previous batch started with 2 variants.' })
    )
    .toBeVisible();
  await expect.element(confirm).toHaveTextContent('Render again');

  await dialog.getByText('Batch: try several items in one placement').click();
  const first = dialog.getByRole('checkbox', { name: 'chair-a' });
  await expect.element(first).toBeEnabled();
  await first.click();
  await expect.element(confirm).toHaveTextContent('Select at least two items');
  await first.click();
  await expect.element(confirm).toHaveTextContent('Render again');
  expect(onSubmitted).not.toHaveBeenCalled();

  await dialog.getByRole('button', { name: 'View renders' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(renderIds);
  expect(rpc.batch).toHaveBeenCalledOnce();
});

it('uses normal submission for changed inputs and recognizes an undo back to accepted inputs', async () => {
  const { onSubmitted } = await mountEditor();
  const submitting = Promise.withResolvers<typeof success>();
  rpc.single.mockReturnValueOnce(submitting.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  submitting.resolve(success);

  await page
    .getByRole('textbox', { name: 'Notes for every model' })
    .fill('New notes');
  await openRender.click();
  await expect.element(confirm).toBeEnabled();
  await expect
    .element(dialog.getByRole('button', { name: 'Render', exact: true }))
    .toBeEnabled();
  await confirm.click();
  await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledOnce());
  expect(rpc.single).toHaveBeenCalledTimes(2);
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 2 },
  });
  await page.getByRole('button', { name: 'Undo' }).click();
  await openRender.click();
  await expect.element(confirm).toHaveTextContent('Render again');
  await confirm.click();
  await expect
    .element(dialog.getByRole('button', { name: 'Confirm repeat render' }))
    .toBeVisible();
  expect(rpc.single).toHaveBeenCalledTimes(2);
});

it.each([
  ['draft_out_of_date', 'success'],
  ['draft_out_of_date', 'failure'],
  ['batch_placement_missing', 'success'],
  ['batch_placement_missing', 'failure'],
  ['batch_placement_missing', 'supersession'],
] as const)(
  'reports a dismissed %s response before recovery and preserves the selection after reload %s',
  async (type, reloadOutcome) => {
    const { onSubmitted } = await mountEditor({ showNotifications: true });
    const message =
      type === 'draft_out_of_date'
        ? staleDraftRejection
        : missingPlacementRejection;
    const rejection = page.getByText(message, { exact: true });
    const info = watchInfoToasts();
    const submitting = Promise.withResolvers<{ type: typeof type }>();
    const reload = Promise.withResolvers<Draft>();
    rpc.batch.mockReturnValueOnce(submitting.promise);
    rpc.draft.mockReturnValueOnce(reload.promise);
    await openRender.click();
    await chooseBatch();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.batch).toHaveBeenCalledOnce());
    await dialog.getByRole('button', { name: 'Close' }).click();
    expect(info).not.toHaveBeenCalled();
    submitting.resolve({ type });
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
    await expect.element(rejection).toBeVisible();
    const notes = page.getByRole('textbox', { name: 'Notes for every model' });
    if (reloadOutcome === 'supersession') await notes.fill('Newer note');
    await openRender.click();
    await expect.element(confirm).toBeDisabled();
    if (reloadOutcome === 'failure') {
      reload.reject(new Error('Draft unavailable'));
      await expect
        .element(dialog.getByRole('alert'))
        .toHaveTextContent('Could not load the latest draft.');
      await expect.element(confirm).toBeDisabled();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await openRender.click();
      await expect.element(confirm).toBeDisabled();
      await expect.element(dialog.getByRole('alert')).toBeVisible();
      rpc.draft.mockResolvedValueOnce(draft(2, initial.editSet));
      await dialog.getByRole('button', { name: 'Reload draft' }).click();
      await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(3));
    } else {
      reload.resolve(draft(2, initial.editSet));
    }

    await expect.element(confirm).toBeEnabled();
    await expect.element(confirm).toHaveTextContent('Render 2 variants');
    await dialog.getByText('Batch: try several items in one placement').click();
    await expect.element(placementSelect).toHaveValue('placement');
    await expect.element(dialog.getByRole('status')).toBeEmptyDOMElement();
    await expect.element(dialog.getByRole('alert')).not.toBeInTheDocument();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledExactlyOnceWith(message);
    if (reloadOutcome === 'supersession') {
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect.element(notes).toHaveValue('Newer note');
    }
  }
);
