import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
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

// The real item dialog, unlike moodboard-panel.browser.spec.tsx: these cases
// need focus inside its portaled popup when the card that owns it goes away.

const listItems = vi.hoisted(() => vi.fn());
const updateItem = vi.hoisted(() => vi.fn());
const designId = okValue(toDesignId('design'));
const itemsKey = (id: DesignId) => ['moodboard-items', id];
const timestamp = new Date(0);

const itemNamed = (name: string, category: string): ItemView => {
  const id = okValue(toItemId(name.toLowerCase().replaceAll(' ', '-')));
  return {
    id,
    designId,
    name: okValue(toItemName(name)),
    category: okValue(toItemCategory(category)),
    kind: 'swatch',
    vendor: null,
    productUrl: null,
    photoUrl:
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    cutoutUrl: null,
    cutoutRetryable: false,
    currentVersion: {
      id: okValue(toItemVersionId(`${id}-photo`)),
      itemId: id,
      number: 1,
      photo: {
        key: okValue(toObjectKey(`items/${id}.png`)),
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
};

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => okValue(toScopeKey('owner')),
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
    categories: () => ({
      queryKey: ['moodboard-categories'],
      queryFn: async () => [],
    }),
    createItem: () => ({ mutationFn: vi.fn() }),
    updateItem: () => ({ mutationFn: updateItem }),
    removeItem: () => ({ mutationFn: vi.fn() }),
    retryCutout: () => ({ mutationFn: vi.fn() }),
  },
}));

const oak = itemNamed('Oak finish', 'Materials');
const linen = itemNamed('Linen weave', 'Materials');
const brass = itemNamed('Brass lamp', 'Lighting');
const movedOak = { ...oak, category: brass.category };

const openOakEditor = async (refreshed: readonly ItemView[]) => {
  await i18n.changeLanguage('en');
  listItems
    .mockReset()
    .mockResolvedValueOnce([oak, linen, brass])
    .mockResolvedValue(refreshed);
  updateItem.mockReset().mockResolvedValue(undefined);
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
  const card = (name: string) =>
    panel.getByTestId('moodboard-item').filter({ hasText: name });
  const edit = card('Oak finish').getByRole('button', { name: 'Edit' });
  await expect.element(edit).toBeVisible();
  const originalCard = card('Oak finish').element();

  const user = setupUser();
  (edit.element() as HTMLButtonElement).focus();
  await user.keyboard('{Enter}');
  const dialog = page.getByRole('dialog', { name: 'Edit item' });
  await expect.element(dialog).toBeVisible();
  const category = dialog.getByRole('textbox', { name: 'Category' });
  await expect.element(category).toBeVisible();
  // Focus starts in the popup, which is portaled outside the card.
  (category.element() as HTMLInputElement).focus();
  expect(originalCard.contains(document.activeElement)).toBe(false);
  return { client, user, dialog, category, card, originalCard };
};

it('focuses the moved card after saving a new category in its Edit dialog', async () => {
  const { user, dialog, category, card, originalCard } = await openOakEditor([
    linen,
    brass,
    movedOak,
  ]);

  await user.clear(category);
  await user.type(category, 'Lighting{Enter}');

  await expect.element(dialog).not.toBeInTheDocument();
  expect(updateItem).toHaveBeenCalledWith(
    expect.objectContaining({ category: 'Lighting' }),
    expect.anything()
  );
  expect(originalCard.isConnected).toBe(false);
  await expect.element(card('Oak finish')).toHaveFocus();
});

it.each([
  {
    change: 'moves the item',
    refreshed: [linen, brass, movedOak],
    focus: 'Oak finish',
  },
  {
    change: 'removes the item',
    refreshed: [linen, brass],
    focus: 'Linen weave',
  },
])(
  'recovers focus from the open Edit dialog when a refresh $change',
  async ({ refreshed, focus }) => {
    const { client, dialog, card, originalCard } =
      await openOakEditor(refreshed);

    await client.invalidateQueries({ queryKey: itemsKey(designId) });

    await expect.element(dialog).not.toBeInTheDocument();
    expect(originalCard.isConnected).toBe(false);
    await expect.element(card(focus)).toHaveFocus();
  }
);
