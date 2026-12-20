import { onlineManager } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import { toast } from 'sonner';
import { expect, it, onTestFinished, vi } from 'vitest';

import i18n from '@/platform/lib/i18n';

import { toScopeKey } from '@/modules/kernel';
import { type Draft } from '@/modules/rendering';
import { zEditSet } from '@/modules/rendering/domain/edit-set';

import {
  chooseBatch,
  compare,
  confirm,
  dialog,
  draft,
  expectSubmission,
  imageId,
  initial,
  mountEditor,
  openRender,
  placement,
  promptField,
  removal,
  renderingQueries,
  retryRead,
  rpc,
  watchInfoToasts,
} from './rendering-editor.fixture';

// Browser Mode must register these mocks before loading the shared editor fixture.
vi.mock('@/modules/auth/client', () => ({ useCurrentScopeKey: () => 'owner' }));
vi.mock(
  '@/modules/rendering/server',
  async () => (await import('./rendering-rpc.fixture')).server
);

const comparison = page.getByRole('dialog', { name: 'Review changes' });
const move = page.getByRole('button', { name: 'Move', exact: true });
const mine = comparison.getByRole('button', { name: 'Save my version' });
const theirs = comparison.getByRole('button', { name: 'Use saved version' });
const remote = draft(2, { ...initial.editSet, prompt: 'Other tab' });

const cacheKey = () =>
  renderingQueries.draft({ imageId, scopeKey: okValue(toScopeKey('owner')) })
    .queryKey;

it.each(['mine', 'saved'] as const)(
  'keeps both choices current after an interrupted discard (%s)',
  async (choice) => {
    const { history, client } = await mountEditor({ guardNavigation: true });
    if (!history) throw new Error('Expected a routed editor');
    rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: remote });
    await promptField.fill('Local');
    await openRender.click();
    await expect.element(compare).toBeVisible();
    const blocker = vi.fn(() => true);
    const unblock = history.block({
      blockerFn: blocker,
      enableBeforeUnload: false,
    });
    onTestFinished(unblock);
    history.push('/outside');
    await page.getByRole('button', { name: 'Leave without saving' }).click();
    await vi.waitFor(() => expect(blocker).toHaveBeenCalledOnce());
    expect(history.location.pathname).toBe('/edit');
    const latest = draft(3, { ...initial.editSet, prompt: 'New remote' });
    client.setQueryData(cacheKey(), latest);
    await compare.click();
    await expect.element(comparison.getByText('New remote')).toBeVisible();
    await expect.element(comparison.getByText('Local')).toBeVisible();
    expect(rpc.save).toHaveBeenCalledOnce();
    await (choice === 'mine' ? mine : theirs).click();
    await expect.element(comparison).not.toBeInTheDocument();
    await expect
      .element(promptField)
      .toHaveValue(choice === 'mine' ? 'Local' : 'New remote');
    expect(rpc.save.mock.calls.map(([{ data }]) => data.revision)).toEqual(
      choice === 'mine' ? [1, 3] : [1]
    );
    expect(history.location.pathname).toBe('/edit');
  }
);

it.each([
  {
    cause: 'a different property order after storage',
    edits: [
      {
        note: '',
        kind: placement.kind,
        rotationDeg: 0,
        box: { height: 0.5, width: 0.5, y: 0.25, x: 0.25 },
        id: placement.id,
        itemId: placement.itemId,
      },
      { ...removal, note: '  ' },
    ],
    changed: 0,
    unique: 0,
  },
  { cause: 'a removed first edit', edits: [removal], changed: 0, unique: 1 },
  {
    cause: 'an added first edit',
    edits: [{ ...removal, id: 'extra' }, placement, removal],
    changed: 0,
    unique: 1,
  },
  {
    cause: 'a reordered pair',
    edits: [removal, placement],
    changed: 4,
    unique: 0,
  },
  {
    cause: 'a rotated placement',
    edits: [{ ...placement, rotationDeg: 35 }, removal],
    changed: 2,
    unique: 0,
  },
])(
  'compares edits by value and relative order with $cause',
  async ({ edits, changed, unique }) => {
    await mountEditor();
    rpc.save.mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, { edits, prompt: 'Remote notes' }),
    });
    await promptField.fill('Local');
    await openRender.click();
    await compare.click();
    await expect.element(comparison.getByText('Remote notes')).toBeVisible();
    expect(comparison.getByText('Changed', { exact: true }).all()).toHaveLength(
      changed
    );
    expect(
      comparison.getByText('Only here', { exact: true }).all()
    ).toHaveLength(unique);
  }
);

it('offers reload inside a conflict after a dismissed submission fails to refresh', async () => {
  const submission = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  const reading = Promise.withResolvers<Draft>();
  onTestFinished(() => {
    submission.resolve({ type: 'draft_out_of_date' });
    reading.resolve(remote);
  });
  await mountEditor();
  rpc.single.mockReturnValueOnce(submission.promise);
  rpc.draft
    .mockRejectedValueOnce(new TypeError('Offline'))
    .mockReturnValueOnce(reading.promise);
  rpc.save.mockResolvedValueOnce({ type: 'conflict', draft: remote });
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();
  await promptField.fill('Local');
  await compare.click();
  submission.resolve({ type: 'draft_out_of_date' });
  await expect
    .element(comparison.getByRole('button', { name: 'Reload draft' }))
    .toBeVisible();
  await expect.element(mine).toBeDisabled();
  await expect.element(theirs).toBeDisabled();
  await retryRead.click();
  await expect.element(retryRead).toHaveAttribute('aria-busy', 'true');
  expect(rpc.save).toHaveBeenCalledOnce();
  reading.resolve(remote);
  await expect.element(mine).toBeEnabled();
  await mine.click();
  await expect.element(comparison).not.toBeInTheDocument();
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: 2,
      editSet: { ...initial.editSet, prompt: 'Local' },
    },
  });
  expect(rpc.single).toHaveBeenCalledOnce();
});

const loseReplacement = async () => {
  rpc.save
    .mockResolvedValueOnce({ type: 'conflict', draft: remote })
    .mockRejectedValueOnce(new TypeError('Lost response'));
  await promptField.fill('Local');
  await openRender.click();
  await compare.click();
  await mine.click();
  await expect
    .element(comparison.getByText('Could not save the draft.'))
    .toBeVisible();
};

it('checks the server before adopting a snapshot after a lost replacement reply', async () => {
  await mountEditor();
  await loseReplacement();
  const read = Promise.withResolvers<Draft>();
  onTestFinished(() => read.resolve(remote));
  rpc.draft.mockReturnValueOnce(read.promise);
  await theirs.click();
  await expect
    .element(comparison.getByRole('status'))
    .toHaveTextContent('Checking the latest saved draft…');
  await expect.element(theirs).toBeDisabled();
  await expect.element(mine).toBeDisabled();
  read.resolve(draft(3, { ...initial.editSet, prompt: 'Local' }));
  await expect.element(comparison).not.toBeInTheDocument();
  await expect.element(promptField).toHaveValue('Local');
  await expect
    .element(page.getByTestId('draft-status'))
    .toHaveTextContent('Saved');
  expect(rpc.save).toHaveBeenCalledTimes(2);
});

it('requires a new choice when Use saved version discovers an earlier replacement beneath newer edits', async () => {
  await mountEditor();
  await loseReplacement();
  await comparison.getByRole('button', { name: 'Keep editing' }).click();
  await promptField.fill('Newer notes');
  await compare.click();
  rpc.draft
    .mockRejectedValueOnce(new TypeError('Offline'))
    .mockResolvedValueOnce(draft(3, { ...initial.editSet, prompt: 'Local' }));
  await theirs.click();
  await retryRead.click();
  await expect
    .element(comparison.getByText('Saved version (revision 3)'))
    .toBeVisible();
  await expect.element(comparison.getByText('Newer notes')).toBeVisible();
  await expect
    .element(comparison.getByText('Local', { exact: true }))
    .toBeVisible();
  await comparison.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(promptField).toHaveValue('Newer notes');
  await expect.element(compare).toBeVisible();
  await expect.element(openRender).toBeDisabled();
  expect(rpc.save).toHaveBeenCalledTimes(2);
});

it.each(['adopt', 'cancel'] as const)(
  'only adopts the verified, unchanged saved side while the choice remains active (%s)',
  async (choice) => {
    await mountEditor();
    await loseReplacement();
    const reading = Promise.withResolvers<Draft>();
    onTestFinished(() => reading.resolve(remote));
    rpc.draft.mockReturnValueOnce(reading.promise);
    await theirs.click();
    await expect.element(comparison.getByRole('status')).toBeVisible();
    if (choice === 'cancel')
      await comparison.getByRole('button', { name: 'Keep editing' }).click();
    reading.resolve(remote);
    await expect.element(comparison).not.toBeInTheDocument();
    await expect
      .element(promptField)
      .toHaveValue(choice === 'cancel' ? 'Local' : 'Other tab');
    expect(rpc.save).toHaveBeenCalledTimes(2);
  }
);

it('recognizes a previous replacement on retry and saves only the newer edits against its revision', async () => {
  await mountEditor();
  await loseReplacement();
  await comparison.getByRole('button', { name: 'Keep editing' }).click();
  await promptField.fill('Local v2');
  await compare.click();
  rpc.save.mockResolvedValueOnce({
    type: 'conflict',
    draft: draft(3, { ...initial.editSet, prompt: 'Local' }),
  });
  await mine.click();
  await expect.element(comparison).not.toBeInTheDocument();
  await expect.element(promptField).toHaveValue('Local v2');
  expect(rpc.save.mock.calls.map(([{ data }]) => data.revision)).toEqual([
    1, 2, 2, 3,
  ]);
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: 3,
      editSet: { ...initial.editSet, prompt: 'Local v2' },
    },
  });
});

it.each(['background', 'Retry save', 'Render'] as const)(
  'preserves local changes, pauses saving and allows explicit replacement on %s',
  async (trigger) => {
    await mountEditor();
    if (trigger === 'Retry save')
      rpc.save.mockRejectedValueOnce(new Error('Save failed'));
    rpc.save.mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, { edits: [removal], prompt: 'Other tab' }),
    });
    await promptField.fill('My notes');
    if (trigger === 'Render') await openRender.click();
    if (trigger === 'Retry save')
      await page.getByRole('button', { name: 'Retry save' }).click();
    await compare.click();
    await expect.element(comparison.getByText('My notes')).toBeVisible();
    await expect.element(comparison.getByText('Other tab')).toBeVisible();
    await expect.element(comparison.getByText('Only here')).toBeVisible();
    await expect
      .element(comparison.getByText(/discards your local edits/))
      .toBeVisible();
    await comparison.getByRole('button', { name: 'Keep editing' }).click();
    await promptField.fill('Continued edit');
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.element(promptField).toHaveValue('My notes');
    await expect.element(openRender).toBeDisabled();
    await compare.click();
    await theirs.click();
    await expect.element(move).toHaveFocus();
    await expect.element(promptField).toHaveValue('Other tab');
    await expect
      .element(page.getByRole('button', { name: 'Undo' }))
      .toBeDisabled();
    await expect
      .element(page.getByTestId('draft-status'))
      .toHaveTextContent('Saved');
    expect(rpc.save).toHaveBeenCalledTimes(trigger === 'Retry save' ? 2 : 1);
    expect(rpc.single).not.toHaveBeenCalled();
    expect(rpc.preview).not.toHaveBeenCalled();
  }
);

it('keeps a changed revision visible above the actions in a scrolled phone comparison', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(390, 640);
  await mountEditor();
  const long = 'Check every surface in the room. '.repeat(42);
  rpc.save
    .mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, { ...initial.editSet, prompt: 'Saved ' + long }),
    })
    .mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(3, { ...initial.editSet, prompt: 'Changed ' + long }),
    });
  await promptField.fill('Local ' + long);
  await openRender.click();
  await compare.click();
  const body = comparison.element().querySelector('[data-slot="dialog-body"]');
  if (!body) throw new Error('Missing scroll area');
  body.scrollTop = body.scrollHeight;
  expect(body.scrollTop).toBeGreaterThan(0);
  await mine.click();
  const warning = comparison.getByRole('alert');
  await expect
    .element(warning)
    .toHaveTextContent(
      'The draft changed again. Review the updated versions before choosing.'
    );
  await expect
    .element(comparison.getByRole('button', { name: 'Keep editing' }))
    .toHaveFocus();
  await expect.element(mine).toBeDisabled();
  await expect.element(theirs).toBeDisabled();
  const acknowledge = comparison.getByRole('button', {
    name: 'I’ve reviewed the changes',
  });
  await expect.element(acknowledge).toBeVisible();
  body.scrollTop = body.scrollHeight;
  const bounds = warning.element().getBoundingClientRect();
  expect(bounds.top).toBeGreaterThanOrEqual(0);
  expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight);
  expect(comparison.element().scrollWidth).toBeLessThanOrEqual(
    comparison.element().clientWidth
  );
  expect(rpc.save).toHaveBeenCalledTimes(2);
  await acknowledge.click();
  await expect.element(mine).toBeEnabled();
  expect(rpc.save).toHaveBeenCalledTimes(2);
});

it('keeps focus through a delayed keyboard replacement and returns it to Move', async () => {
  await mountEditor();
  const saved = {
    type: 'saved' as const,
    draft: draft(3, { ...initial.editSet, prompt: 'Local' }),
  };
  const reply = Promise.withResolvers<typeof saved>();
  onTestFinished(() => reply.resolve(saved));
  rpc.save
    .mockResolvedValueOnce({ type: 'conflict', draft: remote })
    .mockReturnValueOnce(reply.promise);
  await promptField.fill('Local');
  await openRender.click();
  await compare.click();
  mine.element().focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(mine).toHaveAttribute('aria-busy', 'true');
  await expect.element(mine).toHaveFocus();
  reply.resolve(saved);
  await expect.element(comparison).not.toBeInTheDocument();
  await expect.element(move).toHaveFocus();
});

it('explains paused autosave and focuses the comparison after reload reveals a conflict', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  await mountEditor();
  rpc.single.mockResolvedValueOnce({ type: 'draft_out_of_date' });
  rpc.draft
    .mockRejectedValueOnce(new TypeError('Offline'))
    .mockResolvedValueOnce(remote);
  await openRender.click();
  await confirm.click();
  await expect.element(retryRead).toBeVisible();
  await promptField.fill('Local');
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
  await expect
    .element(
      page.getByText(
        'Autosave is paused. New edits stay in this tab until you reload the draft.'
      )
    )
    .toBeVisible();
  await retryRead.click();
  await expect.element(compare).toHaveFocus();
  await expect.element(promptField).toHaveValue('Local');
  expect(rpc.save).not.toHaveBeenCalled();
});

it('saves an edit deferred offline after reconnecting and reloading an unchanged draft', async () => {
  const wasOnline = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(wasOnline));
  const submitting = Promise.withResolvers<{ type: 'draft_out_of_date' }>();
  onTestFinished(() => submitting.resolve({ type: 'draft_out_of_date' }));
  rpc.single.mockReturnValueOnce(submitting.promise);
  const status = page.getByTestId('draft-status');
  await mountEditor();
  await openRender.click();
  await confirm.click();
  await vi.waitFor(() => expect(rpc.single).toHaveBeenCalledOnce());
  await dialog.getByRole('button', { name: 'Close' }).click();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    onlineManager.setOnline(false);
    await promptField.fill('Local');
    await expect.element(status).toHaveTextContent('Unsaved changes');
    await vi.advanceTimersByTimeAsync(800);
  } finally {
    vi.useRealTimers();
  }
  submitting.resolve({ type: 'draft_out_of_date' });
  await expect.element(retryRead).toBeVisible();
  onlineManager.setOnline(true);
  expect(rpc.save).not.toHaveBeenCalled();

  await retryRead.click();
  await expect.element(status).toHaveTextContent('Saved');
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    data: {
      imageId,
      revision: 1,
      editSet: { ...initial.editSet, prompt: 'Local' },
    },
  });
});

it('only replaces a reviewed revision and treats a third write as a new comparison', async () => {
  await mountEditor();
  rpc.save
    .mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, { ...initial.editSet, prompt: 'Other tab' }),
    })
    .mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(3, { ...initial.editSet, prompt: 'Third edit' }),
    });
  await promptField.fill('Local');
  await openRender.click();
  await compare.click();
  await mine.click();
  await expect.element(comparison.getByText('Third edit')).toBeVisible();
  await expect
    .element(comparison.getByRole('alert'))
    .toHaveTextContent(
      'The draft changed again. Review the updated versions before choosing.'
    );
  expect(rpc.save).toHaveBeenCalledTimes(2);
  await comparison
    .getByRole('button', { name: 'I’ve reviewed the changes' })
    .click();
  await mine.click();
  await expect.element(comparison).not.toBeInTheDocument();
  await expect.element(move).toHaveFocus();
  await expect.element(promptField).toHaveValue('Local');
  await expect
    .element(page.getByTestId('draft-status'))
    .toHaveTextContent('Saved');
  expect(rpc.save.mock.calls.map(([{ data }]) => data.revision)).toEqual([
    1, 2, 3,
  ]);
  expect(rpc.save).toHaveBeenLastCalledWith({
    data: {
      imageId,
      revision: 3,
      editSet: { ...initial.editSet, prompt: 'Local' },
    },
  });
  await expect
    .element(page.getByRole('button', { name: 'Undo' }))
    .toBeEnabled();
  expect(rpc.single).not.toHaveBeenCalled();
  expect(rpc.preview).not.toHaveBeenCalled();
});

it('retains both versions when replacing the saved draft fails', async () => {
  await mountEditor();
  rpc.save
    .mockResolvedValueOnce({
      type: 'conflict',
      draft: draft(2, { ...initial.editSet, prompt: 'Theirs' }),
    })
    .mockRejectedValueOnce(new Error('Lost response'));
  await promptField.fill('Local');
  await openRender.click();
  await compare.click();
  await mine.click();
  await expect.element(mine).toBeEnabled();
  await expect.element(comparison.getByText('Theirs')).toBeVisible();
  await expect.element(comparison.getByText('Local')).toBeVisible();
  await mine.click();
  await expect.element(comparison).not.toBeInTheDocument();
  expect(rpc.save.mock.calls.map(([{ data }]) => data.revision)).toEqual([
    1, 2, 2,
  ]);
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
    expect(compare.query() !== null).toBe(conflict);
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
      await openRender.click();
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
      if (mode === 'batch') await chooseBatch();
      await expect.element(confirm).toBeEnabled();
      expect(rpc.single).not.toHaveBeenCalled();
      expect(rpc.batch).not.toHaveBeenCalled();
      await confirm.click();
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
