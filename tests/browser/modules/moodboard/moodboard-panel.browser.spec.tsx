import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import type { PropsWithChildren } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import i18n from '@/platform/lib/i18n';

import { toDesignId, toScopeKey } from '@/modules/kernel';
import { MoodboardPanel } from '@/modules/moodboard/presentation';

const listItems = vi.hoisted(() => vi.fn());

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
    byDesign: () => ({ queryKey: ['moodboard-items'], queryFn: listItems }),
  },
}));

it('announces a failed item load without taking focus and clears the message after Retry', async () => {
  await i18n.changeLanguage('en');
  const firstRead = Promise.withResolvers<[]>();
  onTestFinished(() => firstRead.resolve([]));
  listItems.mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce([]);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  await render(
    <QueryClientProvider client={client}>
      <MoodboardPanel designId={okValue(toDesignId('design'))} />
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
    .element(panel.getByText('Your mood board is empty'))
    .toBeVisible();
  expect(status.element()).toBe(originalStatus);
  expect(originalStatus).toBeEmptyDOMElement();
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
    queryKey: ['moodboard-items'],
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
      <MoodboardPanel designId={okValue(toDesignId('design'))} />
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
