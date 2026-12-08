import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import type { PropsWithChildren } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import i18n from '@/platform/lib/i18n';

import {
  type DesignId,
  toDesignId,
  toItemId,
  toItemVersionId,
  toObjectKey,
  toScopeKey,
} from '@/modules/kernel';
import { type ItemView, toItemCategory, toItemName } from '@/modules/moodboard';
import { MoodboardPanel } from '@/modules/moodboard/presentation';

const listItems = vi.hoisted(() => vi.fn());
const removeItem = vi.hoisted(() => vi.fn());
const retryCutout = vi.hoisted(() => vi.fn());
const designId = okValue(toDesignId('design'));
const itemsKey = (id: DesignId) => ['moodboard-items', id];
const itemId = okValue(toItemId('chair'));
const timestamp = new Date(0);
const item: ItemView = {
  id: itemId,
  designId,
  name: okValue(toItemName('Oak finish')),
  category: okValue(toItemCategory('Materials')),
  kind: 'swatch',
  vendor: null,
  productUrl: null,
  photoUrl:
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  cutoutUrl: null,
  cutoutRetryable: false,
  currentVersion: {
    id: okValue(toItemVersionId('chair-photo')),
    itemId,
    number: 1,
    photo: {
      key: okValue(toObjectKey('items/chair.png')),
      contentType: 'image/png',
      width: 1,
      height: 1,
    },
    cutoutKey: null,
    maskKey: null,
    cutoutStatus: 'not_needed',
    cutoutAttemptStartedAt: null,
    createdAt: timestamp,
  },
  createdAt: timestamp,
  updatedAt: timestamp,
};
const itemNamed = (
  name: string,
  category: string,
  overrides: Partial<ItemView> = {}
): ItemView => {
  const id = okValue(toItemId(name.toLowerCase().replaceAll(' ', '-')));
  return {
    ...item,
    id,
    name: okValue(toItemName(name)),
    category: okValue(toItemCategory(category)),
    currentVersion: {
      ...item.currentVersion,
      id: okValue(toItemVersionId(`${id}-photo`)),
      itemId: id,
    },
    ...overrides,
  };
};

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => okValue(toScopeKey('owner')),
}));
vi.mock('@/modules/moodboard/presentation/item-form-dialog', () => ({
  ItemFormDialog: ({ children }: PropsWithChildren) => children,
}));
vi.mock('@/modules/moodboard/presentation/source-photos', () => ({
  SourcePhotos: () => null,
}));
vi.mock('@/modules/moodboard/presentation/wired-queries', () => ({
  moodboardQueries: {
    all: () => ['moodboard-items'],
    byDesign: ({ designId }: { designId: DesignId }) => ({
      queryKey: itemsKey(designId),
      queryFn: listItems,
    }),
    removeItem: () => ({ mutationFn: removeItem }),
    retryCutout: () => ({ mutationFn: retryCutout }),
    correctCutout: () => ({ mutationFn: vi.fn() }),
  },
}));

it.each([
  { result: 'Your mood board is empty', items: [] },
  { result: 'Oak finish', items: [item] },
])(
  'announces a failed item load and restores panel focus when Retry shows $result',
  async ({ result, items }) => {
    await i18n.changeLanguage('en');
    const firstRead = Promise.withResolvers<[]>();
    onTestFinished(() => firstRead.resolve([]));
    listItems
      .mockReset()
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce(items);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(() => client.clear());
    await render(
      <QueryClientProvider client={client}>
        <MoodboardPanel designId={designId} />
      </QueryClientProvider>
    );
    const panel = page.getByRole('complementary', { name: 'Mood board' });
    await expect
      .element(panel.getByRole('group', { name: 'Loading mood board items' }))
      .toBeVisible();
    const status = panel.getByRole('status');
    const originalStatus = status.element();
    expect(originalStatus).toBeEmptyDOMElement();

    const addItem = panel.getByRole('button', { name: 'Add item' });
    (addItem.element() as HTMLButtonElement).focus();
    firstRead.reject(new Error('Items unavailable'));
    await expect
      .element(status)
      .toHaveTextContent('Mood board items couldn’t be loaded.');
    expect(status.element()).toBe(originalStatus);
    await expect.element(addItem).toHaveFocus();

    const retry = panel.getByRole('button', { name: 'Retry' });
    expect(originalStatus.contains(retry.element())).toBe(false);
    const user = setupUser();
    await user.tab();
    await expect.element(retry).toHaveFocus();
    await user.keyboard('{Enter}');
    await expect
      .element(panel.getByText(result, { exact: true }))
      .toBeVisible();
    await expect
      .element(panel.getByRole('heading', { name: 'Mood board' }))
      .toHaveFocus();
    await user.tab();
    await expect.element(addItem).toHaveFocus();
    expect(status.element()).toBe(originalStatus);
    expect(originalStatus).toBeEmptyDOMElement();
  }
);

it.each(['focus moved', 'design changed'] as const)(
  'puts focus in the right place when an item-load Retry completes after %s',
  async (action) => {
    await i18n.changeLanguage('en');
    const pending = Promise.withResolvers<[]>();
    onTestFinished(() => pending.resolve([]));
    listItems
      .mockReset()
      .mockRejectedValueOnce(new Error('Items unavailable'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    onTestFinished(() => client.clear());
    const nextDesign = okValue(toDesignId('another-design'));
    client.setQueryData(itemsKey(nextDesign), []);
    const panelFor = (id: DesignId) => (
      <QueryClientProvider client={client}>
        <MoodboardPanel designId={id} />
      </QueryClientProvider>
    );
    const view = await render(panelFor(designId));
    const panel = page.getByRole('complementary', { name: 'Mood board' });
    const retry = panel.getByRole('button', { name: 'Retry' });
    await expect.element(retry).toBeEnabled();
    (retry.element() as HTMLButtonElement).focus();
    await setupUser().keyboard('{Enter}');
    await expect.element(retry).toHaveAttribute('aria-busy', 'true');

    const addItem = panel.getByRole('button', { name: 'Add item' });
    if (action === 'focus moved')
      (addItem.element() as HTMLButtonElement).focus();
    else await view.rerender(panelFor(nextDesign));
    pending.resolve([]);

    await expect
      .element(panel.getByText('Your mood board is empty'))
      .toBeVisible();
    const expectedFocus =
      action === 'focus moved'
        ? addItem
        : panel.getByRole('heading', { name: 'Mood board' });
    await expect.element(expectedFocus).toHaveFocus();
  }
);

it('moves focus to the heading while an uncached design loads', async () => {
  await i18n.changeLanguage('en');
  const retryRead = Promise.withResolvers<[]>();
  const replacement = Promise.withResolvers<[]>();
  onTestFinished(() => {
    retryRead.resolve([]);
    replacement.resolve([]);
  });
  listItems
    .mockReset()
    .mockRejectedValueOnce(new Error('Items unavailable'))
    .mockReturnValueOnce(retryRead.promise)
    .mockReturnValue(replacement.promise);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  const panelFor = (id: DesignId) => (
    <QueryClientProvider client={client}>
      <MoodboardPanel designId={id} />
    </QueryClientProvider>
  );
  const view = await render(panelFor(designId));
  const panel = page.getByRole('complementary', { name: 'Mood board' });
  const retry = panel.getByRole('button', { name: 'Retry' });
  const heading = panel.getByRole('heading', { name: 'Mood board' });
  await expect.element(retry).toBeEnabled();
  (retry.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(retry).toHaveAttribute('aria-busy', 'true');
  await expect.element(retry).toHaveFocus();

  await view.rerender(panelFor(okValue(toDesignId('another-design'))));
  await expect
    .element(panel.getByRole('group', { name: 'Loading mood board items' }))
    .toBeVisible();
  await expect.element(heading).toHaveFocus();

  replacement.resolve([]);
  await expect
    .element(panel.getByText('Your mood board is empty'))
    .toBeVisible();
  await expect.element(heading).toHaveFocus();
});

const mountItems = async () => {
  await i18n.changeLanguage('en');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  await render(
    <QueryClientProvider client={client}>
      <MoodboardPanel designId={designId} />
    </QueryClientProvider>
  );
  const panel = page.getByRole('complementary', { name: 'Mood board' });
  await expect
    .element(panel.getByTestId('moodboard-item').first())
    .toBeVisible();
  const card = (name: string) =>
    panel.getByTestId('moodboard-item').filter({ hasText: name });
  return { client, panel, card };
};

const itemsInOrder = [
  itemNamed('Oak finish', 'Materials'),
  itemNamed('Linen weave', 'Materials'),
  itemNamed('Brass lamp', 'Lighting'),
] as const;

it.each([
  { removed: 'Oak finish', focus: 'Linen weave' },
  { removed: 'Linen weave', focus: 'Brass lamp' },
  { removed: 'Brass lamp', focus: 'Linen weave' },
])(
  'focuses the neighbouring card after removing $removed',
  async ({ removed, focus }) => {
    const removal = Promise.withResolvers<void>();
    onTestFinished(() => removal.resolve());
    removeItem.mockReset().mockReturnValueOnce(removal.promise);
    listItems
      .mockReset()
      .mockResolvedValueOnce(itemsInOrder)
      .mockResolvedValue(
        itemsInOrder.filter((entry) => entry.name !== removed)
      );
    const { panel, card } = await mountItems();

    const remove = card(removed).getByRole('button', { name: 'Remove' });
    (remove.element() as HTMLButtonElement).focus();
    await setupUser().keyboard('{Enter}');
    await expect.element(remove).toHaveAttribute('aria-busy', 'true');
    await expect.element(remove).toHaveFocus();
    removal.resolve();

    await expect.element(panel.getByText(removed)).not.toBeInTheDocument();
    await expect.element(card(focus)).toHaveFocus();
  }
);

it('follows a card to its new category when a refresh moves it', async () => {
  const [oak, linen, brass] = itemsInOrder;
  const movedOak = { ...oak, category: brass.category };
  listItems
    .mockReset()
    .mockResolvedValueOnce(itemsInOrder)
    .mockResolvedValue([linen, brass, movedOak]);
  const { client, panel, card } = await mountItems();
  const originalCard = card('Oak finish').element();
  const edit = card('Oak finish').getByRole('button', { name: 'Edit' });
  (edit.element() as HTMLButtonElement).focus();

  await client.invalidateQueries({ queryKey: itemsKey(designId) });

  const lighting = panel
    .getByRole('heading', { name: 'Lighting' })
    .element()
    .closest('section');
  await expect.poll(() => lighting?.textContent).toContain('Oak finish');
  expect(originalCard.isConnected).toBe(false);
  await expect.element(card('Oak finish')).toHaveFocus();
});

it('keeps focus on Edit when a refresh reorders category sections', async () => {
  const [oak, linen, brass] = itemsInOrder;
  const movedOak = { ...oak, category: brass.category };
  listItems
    .mockReset()
    .mockResolvedValueOnce(itemsInOrder)
    .mockResolvedValue([movedOak, linen, brass]);
  const { client, panel, card } = await mountItems();
  const categoryOrder = () =>
    panel
      .getByRole('heading', { level: 3 })
      .elements()
      .map((heading) => heading.textContent);
  expect(categoryOrder()).toEqual(['Materials', 'Lighting']);
  // Sections follow first-use order, so Lighting comes first after the refresh
  // and React moves the Materials section. Moving a node drops focus from it,
  // so the focused card must sit in Materials for this test to cover anything.
  const edit = card('Linen weave').getByRole('button', { name: 'Edit' });
  const editButton = edit.element() as HTMLButtonElement;
  const focusedSection = editButton.closest('section');
  const inserted: Node[] = [];
  const insertions = new MutationObserver((records) => {
    for (const record of records) inserted.push(...record.addedNodes);
  });
  insertions.observe(panel.element(), { childList: true, subtree: true });
  onTestFinished(() => insertions.disconnect());
  editButton.focus();
  await expect.element(edit).toHaveFocus();

  await client.invalidateQueries({ queryKey: itemsKey(designId) });

  await expect
    .poll(
      () =>
        panel
          .getByRole('heading', { name: 'Lighting' })
          .element()
          .closest('section')?.textContent
    )
    .toContain('Oak finish');
  expect(categoryOrder()).toEqual(['Lighting', 'Materials']);
  inserted.push(...insertions.takeRecords().flatMap((r) => [...r.addedNodes]));
  expect(inserted).toContain(focusedSection);
  expect(edit.element()).toBe(editButton);
  await expect.element(edit).toHaveFocus();
});

const startRemovingOakFinish = async () => {
  const removal = Promise.withResolvers<void>();
  onTestFinished(() => removal.resolve());
  const [oak, linen] = itemsInOrder;
  removeItem.mockReset().mockReturnValueOnce(removal.promise);
  listItems
    .mockReset()
    .mockResolvedValueOnce([oak, linen])
    .mockResolvedValue([linen]);
  const { panel, card } = await mountItems();
  const remove = card('Oak finish').getByRole('button', { name: 'Remove' });
  const user = setupUser();
  (remove.element() as HTMLButtonElement).focus();
  await user.keyboard('{Enter}');
  await expect.element(remove).toHaveAttribute('aria-busy', 'true');
  const completeRemoval = async () => {
    removal.resolve();
    await expect.element(panel.getByText('Oak finish')).not.toBeInTheDocument();
  };
  return { card, user, completeRemoval };
};

it('recovers focus after removal when Shift+Tab moves to Edit on the deleted card', async () => {
  const { card, user, completeRemoval } = await startRemovingOakFinish();
  await user.tab({ shift: true });
  await expect
    .element(card('Oak finish').getByRole('button', { name: 'Edit' }))
    .toHaveFocus();

  await completeRemoval();

  await expect.element(card('Linen weave')).toHaveFocus();
});

it('keeps focus on Edit when the user tabs to the surviving card during removal', async () => {
  const { card, user, completeRemoval } = await startRemovingOakFinish();
  const edit = card('Linen weave').getByRole('button', { name: 'Edit' });
  await user.tab();
  await expect.element(edit).toHaveFocus();

  await completeRemoval();

  await expect.element(edit).toHaveFocus();
});

it.each([
  { pending: 'Linen weave', focused: 'Oak finish', survivor: 'Brass lamp' },
  { pending: 'Brass lamp', focused: 'Linen weave', survivor: 'Oak finish' },
])(
  'focuses $survivor when a single refresh removes two cards',
  async ({ pending, focused, survivor }) => {
    const removal = Promise.withResolvers<void>();
    onTestFinished(() => removal.resolve());
    removeItem.mockReset().mockReturnValue(removal.promise);
    listItems
      .mockReset()
      .mockResolvedValueOnce(itemsInOrder)
      .mockResolvedValue(
        itemsInOrder.filter((entry) => entry.name === survivor)
      );
    const { panel, card } = await mountItems();
    const pendingRemove = card(pending).getByRole('button', { name: 'Remove' });
    const focusedRemove = card(focused).getByRole('button', { name: 'Remove' });
    const user = setupUser();

    (pendingRemove.element() as HTMLButtonElement).focus();
    await user.keyboard('{Enter}');
    await expect.element(pendingRemove).toHaveAttribute('aria-busy', 'true');
    (focusedRemove.element() as HTMLButtonElement).focus();
    await user.keyboard('{Enter}');
    await expect.element(focusedRemove).toHaveAttribute('aria-busy', 'true');
    await expect.element(focusedRemove).toHaveFocus();
    removal.resolve();

    await expect.element(panel.getByText(pending)).not.toBeInTheDocument();
    await expect.element(panel.getByText(focused)).not.toBeInTheDocument();
    await expect.element(card(survivor)).toHaveFocus();
  }
);

it('focuses the panel heading after removing the only card', async () => {
  removeItem.mockReset().mockResolvedValueOnce(undefined);
  listItems.mockReset().mockResolvedValueOnce([item]).mockResolvedValue([]);
  const { panel, card } = await mountItems();

  const remove = card('Oak finish').getByRole('button', { name: 'Remove' });
  (remove.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');

  await expect
    .element(panel.getByText('Your mood board is empty'))
    .toBeVisible();
  await expect
    .element(panel.getByRole('heading', { name: 'Mood board' }))
    .toHaveFocus();
});

it('focuses the card when its cut-out Retry is no longer offered', async () => {
  const chair = itemNamed('Velvet chair', 'Seating', { kind: 'product' });
  const failed = {
    ...chair,
    cutoutRetryable: true,
    currentVersion: { ...chair.currentVersion, cutoutStatus: 'failed' },
  } satisfies ItemView;
  const retried = {
    ...failed,
    cutoutRetryable: false,
    currentVersion: { ...failed.currentVersion, cutoutStatus: 'pending' },
  } satisfies ItemView;
  const retry = Promise.withResolvers<void>();
  onTestFinished(() => retry.resolve());
  retryCutout.mockReset().mockReturnValueOnce(retry.promise);
  listItems
    .mockReset()
    .mockResolvedValueOnce([failed])
    .mockResolvedValue([retried]);
  const { panel, card } = await mountItems();

  const retryButton = card('Velvet chair').getByRole('button', {
    name: 'Retry',
  });
  (retryButton.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(retryButton).toHaveAttribute('aria-busy', 'true');
  await expect.element(retryButton).toHaveFocus();
  retry.resolve();

  await expect.element(panel.getByText('Removing background…')).toBeVisible();
  await expect.element(card('Velvet chair')).toHaveFocus();
});

it('announces a cached error and repeated failures without moving Retry focus', async () => {
  await i18n.changeLanguage('en');
  const error = new Error('Items unavailable');
  const mountRead = Promise.withResolvers<[]>();
  const slowRetry = Promise.withResolvers<[]>();
  onTestFinished(() => {
    mountRead.resolve([]);
    slowRetry.resolve([]);
  });
  listItems
    .mockReset()
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(mountRead.promise)
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(slowRetry.promise)
    .mockResolvedValueOnce([]);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  await client.prefetchQuery({
    queryKey: itemsKey(designId),
    queryFn: listItems,
  });

  const observed: string[] = [];
  const observer = new MutationObserver(() => {
    const status = document.querySelector(
      'aside[aria-label="Mood board"] [role="status"]'
    );
    const value = status?.textContent;
    if (value !== undefined && value !== null && value !== observed.at(-1))
      observed.push(value);
  });
  observer.observe(document.body, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  onTestFinished(() => observer.disconnect());
  await render(
    <QueryClientProvider client={client}>
      <MoodboardPanel designId={designId} />
    </QueryClientProvider>
  );
  const panel = page.getByRole('complementary', { name: 'Mood board' });
  const status = panel.getByRole('status');
  const originalStatus = status.element();
  const message = 'Mood board items couldn’t be loaded.';
  await expect.poll(() => observed).toEqual(['', message]);
  mountRead.reject(error);
  await expect.poll(() => observed).toEqual(['', message, '', message]);
  const retry = panel.getByRole('button', { name: 'Retry' });
  const retryButton = retry.element() as HTMLButtonElement;
  retryButton.focus();

  const user = setupUser();
  await user.keyboard('{Enter}');
  await expect
    .poll(() => observed)
    .toEqual(['', message, '', message, '', message]);
  await expect.element(retry).toHaveFocus();
  await user.keyboard('{Enter}');
  await expect.element(retry).toHaveAttribute('aria-busy', 'true');
  await expect.element(retry).toHaveAttribute('aria-disabled', 'true');
  await expect.element(retry).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(listItems).toHaveBeenCalledTimes(4);
  slowRetry.reject(error);
  await expect
    .poll(() => observed)
    .toEqual(['', message, '', message, '', message, '', message]);
  expect(retry.element()).toBe(retryButton);
  await expect.element(retry).toHaveFocus();

  await user.keyboard('{Enter}');
  await expect
    .element(panel.getByText('Your mood board is empty'))
    .toBeVisible();
  expect(status.element()).toBe(originalStatus);
  expect(originalStatus).toBeEmptyDOMElement();
});
