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
    byDesign: ({ designId }: { designId: DesignId }) => ({
      queryKey: itemsKey(designId),
      queryFn: listItems,
    }),
    removeItem: () => ({}),
    retryCutout: () => ({}),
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
  'keeps the current focus when an item-load Retry completes after %s',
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
      action === 'focus moved' ? addItem.element() : document.body;
    await expect.poll(() => document.activeElement).toBe(expectedFocus);
  }
);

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
