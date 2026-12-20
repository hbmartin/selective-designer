import {
  MutationCache,
  onlineManager,
  QueryClient,
} from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { page } from '@tests/utils';
import { toast } from 'sonner';
import { expect, it, onTestFinished, vi } from 'vitest';

import { type Draft } from '@/modules/rendering';

import {
  compare,
  confirm,
  dialog,
  draft,
  imageId,
  initial,
  mountEditor,
  openRender,
  promptField,
  rpc,
} from './rendering-editor.fixture';

// Browser Mode must register these mocks before loading the shared editor fixture.
vi.mock('@/modules/auth/client', () => ({ useCurrentScopeKey: () => 'owner' }));
vi.mock(
  '@/modules/rendering/server',
  async () => (await import('./rendering-rpc.fixture')).server
);

it.each(['save', 'cancel', 'fail'] as const)(
  'waits for pending recovery before deciding Save and leave (%s)',
  async (outcome) => {
    const { history } = await mountEditor({ guardNavigation: true });
    if (!history) throw new Error('Expected a routed editor');
    const submission = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
    const refresh = Promise.withResolvers<Draft>();
    onTestFinished(() => {
      submission.resolve({ type: 'draft_out_of_date' });
      refresh.resolve(initial);
    });
    rpc.single.mockReturnValueOnce(submission.promise);
    rpc.draft.mockReturnValueOnce(refresh.promise);
    await openRender.click();
    await confirm.click();
    await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
    await dialog.getByRole('button', { name: 'Close' }).click();
    await promptField.fill('Local');
    submission.resolve({ type: 'draft_out_of_date' });
    const checking = 'Checking the latest saved draft…';
    await expect.element(page.getByText(checking)).toBeVisible();
    history.push('/outside');
    const leave = page.getByRole('dialog', {
      name: 'You have unsaved changes',
    });
    await leave.getByRole('button', { name: 'Save and leave' }).click();
    await expect.element(leave.getByRole('status')).toHaveTextContent(checking);
    await expect.element(leave.getByRole('alert')).not.toBeInTheDocument();
    expect(rpc.save).not.toHaveBeenCalled();
    if (outcome === 'fail') {
      refresh.reject(new TypeError('Offline'));
      await expect
        .element(leave.getByRole('alert'))
        .toHaveTextContent(
          'Could not recover the latest draft. Keep editing to review and reload it.'
        );
      expect(rpc.save).not.toHaveBeenCalled();
      expect(history.location.pathname).toBe('/edit');
      return;
    }
    if (outcome === 'cancel')
      await leave.getByRole('button', { name: 'Keep editing' }).click();
    refresh.resolve(initial);
    await vi.waitFor(() => expect(rpc.save).toHaveBeenCalledOnce(), {
      timeout: 3000,
    });
    await expect.element(leave).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(history.location.pathname).toBe(
        outcome === 'save' ? '/outside' : '/edit'
      )
    );
  }
);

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

    await expect.element(compare).toBeEnabled();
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

  await expect.element(compare).toBeEnabled();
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
    if (outcome === 'conflict') {
      await expect.element(leave).not.toBeInTheDocument();
      await expect.element(compare).toHaveFocus();
      await expect.element(notes).toHaveValue('Keep my edit');
      expect(history.location.pathname).toBe('/edit');
      return;
    }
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
    await expect.element(compare).toBeEnabled();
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
