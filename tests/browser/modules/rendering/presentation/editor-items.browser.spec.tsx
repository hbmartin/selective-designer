import { page, setupUser } from '@tests/utils';
import { expect, it, onTestFinished, vi } from 'vitest';

import { mountEditor } from './rendering-editor.fixture';

// Browser Mode must register these mocks before loading the shared editor fixture.
vi.mock('@/modules/auth/client', () => ({ useCurrentScopeKey: () => 'owner' }));
vi.mock(
  '@/modules/rendering/server',
  async () => (await import('./rendering-rpc.fixture')).server
);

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
