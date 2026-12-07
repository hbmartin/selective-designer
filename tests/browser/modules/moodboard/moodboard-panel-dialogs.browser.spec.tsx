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

// The real item dialogs, unlike moodboard-panel.browser.spec.tsx: these cases
// need focus inside its portaled popup when the card that owns it goes away.

const listItems = vi.hoisted(() => vi.fn());
const updateItem = vi.hoisted(() => vi.fn());
const correctCutout = vi.hoisted(() => vi.fn());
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
vi.mock('@/platform/components/upload/upload-file', () => ({
  uploadFileToRoute: async () => 'items/cutout-fixture.png',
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
    correctCutout: () => ({ mutationFn: correctCutout }),
  },
}));

const oak = itemNamed('Oak finish', 'Materials');
const linen = itemNamed('Linen weave', 'Materials');
const brass = itemNamed('Brass lamp', 'Lighting');
const movedOak = { ...oak, category: brass.category };

const mountBoard = async (
  initial: readonly ItemView[],
  refreshed: readonly ItemView[]
) => {
  await i18n.changeLanguage('en');
  listItems
    .mockReset()
    .mockResolvedValueOnce(initial)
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
  return { client, card };
};

const openOakEditor = async (refreshed: readonly ItemView[]) => {
  const { client, card } = await mountBoard([oak, linen, brass], refreshed);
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

it('keeps the Edit Save button focused while submitting and focuses the moved card', async () => {
  const { user, dialog, category, card, originalCard } = await openOakEditor([
    linen,
    brass,
    movedOak,
  ]);
  const submission = Promise.withResolvers<void>();
  onTestFinished(() => submission.resolve());
  updateItem.mockReturnValue(submission.promise);

  await user.clear(category);
  await user.type(category, 'Lighting');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  (save.element() as HTMLButtonElement).focus();
  await user.keyboard('{Enter}');

  await expect.element(save).toHaveAttribute('aria-disabled', 'true');
  await expect.element(save).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(updateItem).toHaveBeenCalledTimes(1);

  submission.resolve();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(originalCard.isConnected).toBe(false);
  await expect.element(card('Oak finish')).toHaveFocus();
});

/** Opens Oak's cut-out editor and starts a save; a refresh then moves Oak. */
const saveCutoutWhileCardMoves = async () => {
  const photo = document.createElement('canvas');
  photo.width = 2;
  photo.height = 2;
  const product: ItemView = {
    ...oak,
    kind: 'product',
    photoUrl: photo.toDataURL(),
    currentVersion: { ...oak.currentVersion, cutoutStatus: 'ready' },
  };
  const submission = Promise.withResolvers<void>();
  onTestFinished(() => submission.resolve());
  correctCutout.mockReset().mockReturnValue(submission.promise);
  const { client, card } = await mountBoard(
    [product, linen, brass],
    [linen, brass, { ...product, category: brass.category }]
  );
  const oakCard = card('Oak finish');
  const trigger = oakCard.getByRole('button', { name: 'Correct cut-out' });
  await expect.element(trigger).toBeVisible();
  const originalCard = oakCard.element();
  (trigger.element() as HTMLButtonElement).focus();
  const user = setupUser();
  await user.keyboard('{Enter}');
  const dialog = page.getByRole('dialog', { name: 'Correct cut-out' });
  const canvas = dialog.getByTestId('cutout-editor-canvas');
  await expect.element(canvas).toHaveAttribute('width', '2');
  const editorCanvas = canvas.element();

  const save = dialog.getByRole('button', { name: 'Save new version' });
  (save.element() as HTMLButtonElement).focus();
  await user.keyboard('{Enter}');
  await expect.poll(() => correctCutout.mock.calls.length).toBe(1);
  await expect.element(save).toHaveAttribute('aria-disabled', 'true');
  await expect.element(save).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(correctCutout).toHaveBeenCalledTimes(1);

  await client.invalidateQueries({ queryKey: itemsKey(designId) });
  await expect.poll(() => originalCard.isConnected).toBe(false);

  // The editor is the same one, still open and saving.
  await expect.element(dialog).toBeVisible();
  expect(canvas.element()).toBe(editorCanvas);
  await expect.element(save).toHaveAttribute('aria-disabled', 'true');
  await expect.element(save).toHaveFocus();
  return { user, dialog, canvas, editorCanvas, save, submission, oakCard };
};

it('finishes a cut-out save when a refresh moves the card, then focuses its trigger', async () => {
  const { dialog, submission, oakCard } = await saveCutoutWhileCardMoves();

  submission.resolve();

  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(oakCard.getByRole('button', { name: 'Correct cut-out' }))
    .toHaveFocus();
});

it('keeps the cut-out editor open for a retry when its save fails after the card moved', async () => {
  const { user, dialog, canvas, editorCanvas, save, submission } =
    await saveCutoutWhileCardMoves();

  submission.reject(new Error('upload failed'));

  await expect.element(save).not.toHaveAttribute('aria-disabled', 'true');
  await expect.element(dialog).toBeVisible();
  expect(canvas.element()).toBe(editorCanvas);
  await expect.element(canvas).toHaveAttribute('width', '2');
  await expect.element(save).toHaveFocus();

  correctCutout.mockResolvedValue(undefined);
  await user.keyboard('{Enter}');

  await expect.poll(() => correctCutout.mock.calls.length).toBe(2);
  await expect.element(dialog).not.toBeInTheDocument();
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
