import {
  MutationCache,
  onlineManager,
  QueryClient,
} from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import {
  type ReactNode,
  startTransition,
  StrictMode,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';

import { createAppQueryClient } from '@/platform/lib/tanstack-query/query-client';

import { toImageId, toScopeKey } from '@/modules/kernel';
import { type Draft } from '@/modules/rendering';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import {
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
} from './rendering-editor.fixture';

// Browser Mode must register these mocks before loading the shared editor fixture.
vi.mock('@/modules/auth/client', () => ({ useCurrentScopeKey: () => 'owner' }));
vi.mock(
  '@/modules/rendering/server',
  async () => (await import('./rendering-rpc.fixture')).server
);
vi.mock('@/modules/rendering/presentation/editor/draft-store', { spy: true });

const placementUnavailable =
  'That placement is no longer available. Choose another placement or render the current draft.';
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
  'saves before opening a %s review and uses the normalized draft only on confirmation',
  async (mode) => {
    await mountEditor();
    const write = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
    const stored = draft(2, { ...initial.editSet, prompt: 'Sunset' });
    onTestFinished(() => write.resolve({ type: 'saved', draft: stored }));
    rpc.save.mockReturnValueOnce(write.promise);
    await promptField.fill('Sunset ');
    await openRender.click();
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
    await expect.element(dialog).not.toBeInTheDocument();
    expect(rpc.preview).not.toHaveBeenCalled();
    write.resolve({ type: 'saved', draft: stored });
    await expect.element(confirm).toBeEnabled();
    expect(rpc.preview).toHaveBeenCalledWith({
      data: { imageId, editSet: stored.editSet },
    });
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    if (mode === 'batch') await chooseBatch();
    await confirm.click();
    await vi.waitFor(() => expectSubmission(mode, 2));
    await expect.element(promptField).toHaveValue('Sunset ');
    expect(rpc.save).toHaveBeenCalledOnce();
  }
);

it.each(['edit', 'cancel', 'offline', 'navigate'] as const)(
  'withdraws review on %s while a save is pending',
  async (cause) => {
    const { history } = await mountEditor({ guardNavigation: true });
    const write = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
    const stored = draft(2, { ...initial.editSet, prompt: 'A' });
    const wasOnline = onlineManager.isOnline();
    onTestFinished(() => {
      onlineManager.setOnline(wasOnline);
      write.resolve({ type: 'saved', draft: stored });
    });
    rpc.save.mockReturnValueOnce(write.promise);
    await promptField.fill('A');
    await openRender.click();
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
    const cancel = page.getByRole('button', { name: 'Cancel review' });
    await expect.element(cancel).toBeEnabled();
    await expect.element(openRender).toHaveFocus();
    if (cause === 'edit') await promptField.fill('B');
    if (cause === 'cancel') await cancel.click();
    if (cause === 'offline') onlineManager.setOnline(false);
    if (cause === 'navigate') {
      history?.push('/outside');
      await page.getByRole('button', { name: 'Keep editing' }).click();
    }
    await expect.element(cancel).not.toBeInTheDocument();
    if (cause === 'cancel') await expect.element(openRender).toHaveFocus();
    onlineManager.setOnline(true);
    write.resolve({ type: 'saved', draft: stored });
    await expect
      .element(page.getByTestId('draft-status'))
      .toHaveTextContent('Saved');
    await expect.element(dialog).not.toBeInTheDocument();
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.batch).not.toHaveBeenCalled();
    await openRender.click();
    await expect.element(confirm).toBeEnabled();
    expect(history?.location.pathname).toBe('/edit');
  }
);

it('stays in the editor on failed save and never opens review from retry', async () => {
  await mountEditor();
  rpc.save.mockRejectedValueOnce(new Error('Unavailable'));
  await promptField.fill('A');
  await openRender.click();
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect.element(openRender).toHaveFocus();
  await expect
    .element(page.getByTestId('draft-status'))
    .toHaveTextContent('Saved');
  expect(rpc.preview).not.toHaveBeenCalled();
  expect(rpc.single).not.toHaveBeenCalled();
});

it.each(['open', 'dismissed'] as const)(
  'keeps a valid rejected batch after a fresh read with review %s',
  async (visibility) => {
    const info = watchInfoToasts();
    await mountEditor();
    const submitted = Promise.withResolvers<{
      type: 'batch_placement_missing';
    }>();
    const reading = Promise.withResolvers<Draft>();
    onTestFinished(() => {
      submitted.resolve({ type: 'batch_placement_missing' });
      reading.resolve(initial);
    });
    rpc.batch.mockReturnValueOnce(submitted.promise);
    rpc.draft.mockReturnValueOnce(reading.promise);
    await openReview('batch');
    await confirm.click();
    await vi.waitFor(() => expect(rpc.batch).toHaveBeenCalledOnce());
    if (visibility === 'dismissed')
      await dialog.getByRole('button', { name: 'Close' }).click();
    submitted.resolve({ type: 'batch_placement_missing' });
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(openRender).toBeDisabled();
    expect(info).toHaveBeenCalledExactlyOnceWith(missingPlacementRejection);
    reading.resolve(draft(2, initial.editSet));
    await openRender.click();
    await expect.element(confirm).toHaveTextContent('Render 2 variants');
    await expect.element(confirm).toBeEnabled();
    expect(rpc.preview).toHaveBeenCalledTimes(2);
    expect(rpc.batch).toHaveBeenCalledOnce();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.batch).toHaveBeenCalledTimes(2));
    expect(rpc.batch).toHaveBeenLastCalledWith({
      data: {
        imageId,
        revision: 2,
        placementEditId: placement.id,
        optionItemIds: ['chair-a', 'chair-b'],
      },
    });
    expect(rpc.single).not.toHaveBeenCalled();
  }
);

it('explains a removed placement after a stale batch without submitting a single render', async () => {
  const info = watchInfoToasts();
  await mountEditor();
  rpc.batch.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(draft(2, { edits: [removal], prompt: '' }));
  await openReview('batch');
  await confirm.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await openRender.click();
  await expect
    .element(dialog.getByRole('status'))
    .toHaveTextContent(placementUnavailable);
  expect(info).toHaveBeenCalledExactlyOnceWith(staleDraftRejection);
  expect(rpc.single).not.toHaveBeenCalled();
  expect(rpc.batch).toHaveBeenCalledOnce();
});

it.each(['read', 'apply', 'unexpected'] as const)(
  'announces repeated %s failure after rejection and requires explicit recovery',
  async (stage) => {
    watchReloadErrors();
    const info = watchInfoToasts();
    if (stage === 'apply') await throwBeforeDraftLoads(new Error('apply'), 2);
    await mountEditor();
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    if (stage === 'read')
      rpc.draft
        .mockRejectedValueOnce(new Error('Read'))
        .mockRejectedValueOnce(new Error('Read'));
    if (stage === 'unexpected') {
      const fail = () => {
        throw new Error('construction');
      };
      const mock = vi
        .spyOn(renderingQueries, 'draftReload')
        .mockImplementationOnce(fail)
        .mockImplementationOnce(fail);
      onTestFinished(() => mock.mockRestore());
    }
    rpc.draft.mockResolvedValue(
      draft(2, { ...initial.editSet, prompt: 'Server' })
    );
    await openRender.click();
    await confirm.click();
    const messages = {
      read: [reloadFailed, retryReloadFailed],
      apply: [applyReloadFailed, retryApplyReloadFailed],
      unexpected: [unexpectedReloadFailed, retryUnexpectedReloadFailed],
    };
    await expect.element(dialog).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(messages[stage][0]);
    await expect.element(openRender).toBeDisabled();
    await expect.element(openRender).toHaveFocus();
    await retryRead.click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(messages[stage][1]);
    await retryRead.click();
    await expect.element(promptField).toHaveValue('Server');
    await expect.element(openRender).toBeEnabled();
    expect(info).toHaveBeenCalledWith(staleDraftRejection);
    expect(rpc.single).toHaveBeenCalledOnce();
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() =>
      expect(rpc.single).toHaveBeenLastCalledWith({
        data: { imageId, revision: 2 },
      })
    );
  }
);

it('does not repeat a reload when a throwing subscriber saw the committed draft', async () => {
  const log = watchReloadErrors();
  await throwOnNextDraftLoad(new Error('subscriber'));
  await mountEditor();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(
    draft(2, { ...initial.editSet, prompt: 'Server' })
  );
  await openRender.click();
  await confirm.click();
  await expect.element(promptField).toHaveValue('Server');
  await expect.element(retryRead).not.toBeInTheDocument();
  expect(log).toHaveBeenCalledOnce();
  expect(rpc.draft).toHaveBeenCalledTimes(2);
});

it('allows a normal manual submission after a lost reply, without retrying automatically', async () => {
  await mountEditor();
  rpc.single.mockRejectedValueOnce(new TypeError('Lost response'));
  await openRender.click();
  await confirm.click();
  await expect.element(confirm).toBeEnabled();
  expectSubmission('single', 1);
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledTimes(2));
});

it('blocks offline review and confirmation and never submits on reconnect', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  await mountEditor();
  await expect.element(openRender).toBeEnabled();
  onlineManager.setOnline(false);
  await openRender.click();
  await expect.element(dialog).not.toBeInTheDocument();
  onlineManager.setOnline(true);
  await openRender.click();
  await expect.element(confirm).toBeEnabled();
  onlineManager.setOnline(false);
  await expect.element(confirm).toBeDisabled();
  onlineManager.setOnline(true);
  await expect.element(confirm).toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();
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
    const retry = retryRead;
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
    await expect.element(notes).toHaveValue('Latest draft');
    expect(rpc.draft).toHaveBeenCalledTimes(earlierReadCount + 2);
    expect(client.getQueryData(canonical.queryKey)).toEqual(latest);

    olderRead.resolve(initial);
    await earlier;
    await openRender.click();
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

it('withdraws confirmation when dismissed during Query preparation', async () => {
  const preparing = Promise.withResolvers<void>();
  const entered = vi.fn();
  onTestFinished(() => preparing.resolve());
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onMutate: () => {
        entered();
        return preparing.promise;
      },
    }),
  });
  await mountEditor({ client });
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  preparing.resolve();
  await vi.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(rpc.single).not.toHaveBeenCalled();
  expect(rpc.batch).not.toHaveBeenCalled();
});

it.each(['newer cache', 'cleared cache'] as const)(
  'respects a %s when recovery finishes after navigation',
  async (scenario) => {
    const { client, unmount } = await mountEditor();
    const query = renderingQueries.draft({
      scopeKey: okValue(toScopeKey('owner')),
      imageId,
    });
    const fresh = draft(3, { ...initial.editSet, prompt: 'Newest' });
    const read = Promise.withResolvers<Draft>();
    onTestFinished(() => read.resolve(initial));
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    rpc.draft.mockReturnValueOnce(read.promise);
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(2));
    await unmount();
    if (scenario === 'newer cache') client.setQueryData(query.queryKey, fresh);
    else client.removeQueries({ queryKey: query.queryKey, exact: true });
    read.resolve(draft(2, initial.editSet));
    await vi.waitFor(() =>
      expect(client.isFetching() + client.isMutating()).toBe(0)
    );
    expect(client.getQueryData(query.queryKey)).toEqual(
      scenario === 'newer cache' ? fresh : undefined
    );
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
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    rpc.draft.mockResolvedValueOnce(latest);
    await openRender.click();
    await confirm.click();
    const retry = page.getByRole('button', { name: 'Reload draft' });
    await expect.element(retry).toBeEnabled();

    rpc.draft.mockRejectedValueOnce({ status });
    if (status === 503) rpc.draft.mockRejectedValueOnce({ status });
    rpc.draft.mockResolvedValueOnce(latest);
    await retry.click();
    if (status === 503) {
      await expect.element(notes).toHaveValue('Server note');
      await expect.element(retry).not.toBeInTheDocument();
      expect(rpc.draft).toHaveBeenCalledTimes(5);
    } else {
      await expect
        .element(page.getByRole('alert').getByText(reloadFailed))
        .toBeVisible();
      await expect.element(notes).toHaveValue('');
      await expect.element(retry).toBeEnabled();
      expect(rpc.draft).toHaveBeenCalledTimes(3);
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
    let retrying = false;
    const client = new QueryClient({
      mutationCache: new MutationCache({
        onMutate: (_variables, mutation) => {
          if (
            retrying &&
            lifecycle === 'onMutate' &&
            mutation.options.mutationKey?.at(-1) === 'reloadConflictDraft'
          ) {
            throw unexpected;
          }
        },
        onSuccess: (_data, _variables, _context, mutation) => {
          if (
            retrying &&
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
    rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
    rpc.draft.mockResolvedValueOnce(latest);
    await openRender.click();
    await confirm.click();
    await expect.element(retry).toBeEnabled();
    rpc.draft.mockResolvedValueOnce(latest);
    logError.mockClear();
    retrying = true;
    await retry.click();
    if (lifecycle === 'onMutate') {
      await expect
        .element(page.getByRole('alert').getByText(unexpectedReloadFailed))
        .toBeVisible();
      await expect.element(notes).toHaveValue('');
      await expect.element(retry).toBeEnabled();
      expect(rpc.draft).toHaveBeenCalledTimes(2);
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
  const retry = retryRead;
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
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() =>
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(['render'])
  );
  expect(rpc.single).toHaveBeenLastCalledWith({
    data: { imageId, revision: 3 },
  });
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

  await expect
    .element(dialog.getByText('Checking the latest saved draft…'))
    .toBeVisible();
  await expect.element(confirm).toBeDisabled();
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
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(conflict)
    .mockReturnValueOnce(reading.promise);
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
  await openRender.click();
  await confirm.click();
  await expect.element(retryRead).toBeEnabled();
  info.mockClear();
  await promptField.fill('Unsaved local edit');
  await page.getByRole('button', { name: 'Reload draft' }).click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(3));
  const created = vi.mocked(createDraftStore).mock.results[0];
  if (created?.type !== 'return')
    throw new Error('Expected an editor draft store');

  await page.getByRole('button', { name: 'Leave editor' }).click();

  await vi.waitFor(() => expect(phases).toEqual(['cache', 'passive']));
  await vi.waitFor(() => {
    const attempt = client
      .getMutationCache()
      .findAll({
        mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
      })
      .at(-1);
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
  await expect.element(dialog).not.toBeInTheDocument();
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
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft.mockResolvedValueOnce(latest);
  rpc.draft.mockReturnValueOnce(reading.promise);
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await openRender.click();
  await confirm.click();
  await page.getByRole('button', { name: 'Reload draft' }).click();
  await vi.waitFor(() => expect(rpc.draft).toHaveBeenCalledTimes(3));

  hidden = true;
  await changeItems(['chair-a', 'chair-b']);
  await expect
    .element(page.getByText('Editor temporarily hidden'))
    .toBeVisible();
  reading.resolve(latest);
  await vi.waitFor(() => {
    const attempt = client
      .getMutationCache()
      .findAll({
        mutationKey: ['rendering', 'v1', 'reloadConflictDraft'],
      })
      .at(-1);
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

it('retains newer edits on return to the same source after Strict Mode replay and a late save', async () => {
  const pending = Promise.withResolvers<{ type: 'saved'; draft: Draft }>();
  const late = draft(2, { ...initial.editSet, prompt: 'first visit' });
  onTestFinished(() => pending.resolve({ type: 'saved', draft: late }));
  rpc.save.mockReturnValueOnce(pending.promise);
  const { changeSource } = await mountEditor({
    wrapEditor: (editor) => <StrictMode>{editor}</StrictMode>,
  });
  await promptField.fill('first visit');
  await openRender.click();
  await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce());
  const other = okValue(toImageId('other'));
  rpc.draft.mockResolvedValueOnce({
    ...initial,
    renderSourceImageId: other,
    editSet: { ...initial.editSet, prompt: 'other source' },
  });
  await changeSource(other);
  await expect.element(promptField).toHaveValue('other source');
  await changeSource(imageId);
  await expect.element(promptField).toHaveValue('');
  await promptField.fill('return visit');
  pending.resolve({ type: 'saved', draft: late });
  await expect
    .element(page.getByRole('button', { name: 'Review changes' }))
    .toBeVisible();
  await expect.element(promptField).toHaveValue('return visit');
  await expect.element(dialog).not.toBeInTheDocument();
  expect(rpc.save).toHaveBeenCalledOnce();
  expect(rpc.preview).not.toHaveBeenCalled();
  expect(rpc.single).not.toHaveBeenCalled();
  expect(rpc.batch).not.toHaveBeenCalled();
});

it('remembers a confirmed render even if a Query success listener throws', async () => {
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onSuccess: (_data, _variables, _context, mutation) => {
        if (mutation.options.mutationKey?.at(-1) === 'confirmReview')
          throw new Error('Observer failed');
      },
    }),
  });
  const { onSubmitted } = await mountEditor({ client });
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() =>
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith(['render'])
  );
  await openRender.click();
  await expect.element(confirm).toHaveTextContent('Render again');
  await confirm.click();
  await expect
    .element(dialog.getByRole('button', { name: 'Confirm repeat render' }))
    .toBeEnabled();
  expect(rpc.single).toHaveBeenCalledOnce();
});

it('keeps a reopened review visible but prevents submission while recovering a rejection', async () => {
  const pending = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  const reading = Promise.withResolvers<Draft>();
  onTestFinished(() => {
    pending.resolve({ type: 'draft_out_of_date' });
    reading.resolve(initial);
  });
  await mountEditor();
  rpc.single.mockReturnValueOnce(pending.promise);
  rpc.draft.mockReturnValueOnce(reading.promise);
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  await openRender.click();
  await expect.element(dialog).toBeVisible();
  pending.resolve({ type: 'draft_out_of_date' });
  await expect
    .element(dialog.getByText('Checking the latest saved draft…'))
    .toBeVisible();
  await expect.element(confirm).toBeDisabled();
  reading.reject(new Error('Could not read draft'));
  await expect
    .element(
      dialog.getByText(
        'Close this review and reload the latest draft in the editor.'
      )
    )
    .toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.element(retryRead).toBeEnabled();
  expect(rpc.single).toHaveBeenCalledOnce();
});
