import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { page, setupUser } from '@tests/utils';
import { toast, Toaster } from 'sonner';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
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
import { ServerFnError } from '@/modules/kernel/client';
import { type ItemView, toItemCategory, toItemName } from '@/modules/moodboard';
import { MoodboardPanel } from '@/modules/moodboard/presentation';

// The real item dialogs, unlike moodboard-panel.browser.spec.tsx: these cases
// need focus inside its portaled popup when the card that owns it goes away.

const listItems = vi.hoisted(() => vi.fn());
const updateItem = vi.hoisted(() => vi.fn());
const correctCutout = vi.hoisted(() => vi.fn());
const uploadFile = vi.hoisted(() =>
  vi.fn<(input: { file: File; route: string }) => Promise<string>>()
);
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
  uploadFileToRoute: uploadFile,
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

beforeEach(() => {
  uploadFile.mockReset().mockResolvedValue('items/cutout-fixture.png');
  correctCutout.mockReset();
  toast.dismiss();
});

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
  const board = (visible: boolean) => (
    <QueryClientProvider client={client}>
      {visible && <MoodboardPanel designId={designId} />}
      <Toaster />
    </QueryClientProvider>
  );
  const { rerender } = await render(board(true));
  const panel = page.getByRole('complementary', { name: 'Mood board' });
  const card = (name: string) =>
    panel.getByTestId('moodboard-item').filter({ hasText: name });
  return {
    client,
    card,
    remount: async () => {
      await rerender(board(false));
      await rerender(board(true));
    },
  };
};

const solidImage = (width: number) => {
  const photo = document.createElement('canvas');
  photo.width = width;
  photo.height = width;
  const context = photo.getContext('2d');
  if (!context) throw new Error('Canvas 2D context is unavailable');
  context.fillRect(0, 0, width, width);
  return photo.toDataURL();
};

const readyProduct = (item: ItemView, width: number): ItemView => ({
  ...item,
  kind: 'product',
  photoUrl: solidImage(width),
  currentVersion: { ...item.currentVersion, cutoutStatus: 'ready' },
});

const savedCutout = (item: ItemView, width: number): ItemView => ({
  ...item,
  photoUrl: solidImage(width),
  cutoutUrl: solidImage(width),
  currentVersion: {
    ...item.currentVersion,
    id: okValue(toItemVersionId(`${item.id}-corrected`)),
    number: 2,
  },
});

const cutoutDialog = () =>
  page.getByRole('dialog', { name: 'Correct cut-out' });
const saveCutoutButton = () =>
  cutoutDialog().getByRole('button', { name: 'Save new version' });
const cutoutCanvas = () => cutoutDialog().getByTestId('cutout-editor-canvas');

const brushPointer = (
  canvas: HTMLCanvasElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  x: number,
  y: number
) => {
  const rect = canvas.getBoundingClientRect();
  canvas.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: rect.left + (x / canvas.width) * rect.width,
      clientY: rect.top + (y / canvas.height) * rect.height,
    })
  );
};

/** Presses and releases the brush at a pixel of the editor's canvas. */
const dab = (canvas: HTMLCanvasElement, x: number, y: number) => {
  brushPointer(canvas, 'pointerdown', x, y);
  brushPointer(canvas, 'pointerup', x, y);
};

/** Opacity the editor shows at a pixel: 255 kept, ~64 erased. */
const shownAlpha = (canvas: HTMLCanvasElement, x: number, y: number) =>
  canvas.getContext('2d')?.getImageData(x, y, 1, 1).data[3] ?? -1;

const maskAlpha = async (file: File, x: number, y: number) => {
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D context is unavailable');
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(x, y, 1, 1).data[3];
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
  const product = readyProduct(oak, 100);
  const movedProduct = {
    ...readyProduct(movedOak, 120),
    cutoutUrl: solidImage(120),
  };
  const saved = savedCutout(movedProduct, 100);
  const submission = Promise.withResolvers<ItemView>();
  onTestFinished(() => submission.resolve(saved));
  correctCutout.mockReturnValue(submission.promise);
  const { client, card } = await mountBoard(
    [product, linen, brass],
    [linen, brass, movedProduct]
  );
  const oakCard = card('Oak finish');
  const trigger = oakCard.getByRole('button', { name: 'Correct cut-out' });
  await expect.element(trigger).toBeVisible();
  const originalCard = oakCard.element();
  (trigger.element() as HTMLButtonElement).focus();
  const user = setupUser();
  await user.keyboard('{Enter}');
  const dialog = cutoutDialog();
  const canvas = cutoutCanvas();
  await expect.element(canvas).toHaveAttribute('width', '100');
  await user.click(canvas);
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
  listItems.mockResolvedValue([linen, brass, saved]);
  return {
    client,
    user,
    dialog,
    canvas,
    editorCanvas,
    save,
    submission,
    oakCard,
    saved,
  };
};

it('finishes a cut-out save when a refresh moves the card, then focuses its trigger', async () => {
  const { dialog, submission, oakCard, saved } =
    await saveCutoutWhileCardMoves();

  submission.resolve(saved);

  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(oakCard.getByRole('button', { name: 'Correct cut-out' }))
    .toHaveFocus();
});

it('keeps the cut-out editor open for a retry when its save fails after the card moved', async () => {
  const {
    client,
    user,
    dialog,
    canvas,
    editorCanvas,
    save,
    submission,
    saved,
  } = await saveCutoutWhileCardMoves();

  // The server stored the version, but its reply was lost.
  submission.reject(new Error('Correction failed'));

  await expect
    .poll(
      () =>
        client
          .getQueryData<ItemView[]>(itemsKey(designId))
          ?.find((item) => item.id === saved.id)?.currentVersion.number
    )
    .toBe(2);
  await expect.element(save).not.toHaveAttribute('aria-disabled', 'true');
  await expect.element(dialog).toBeVisible();
  expect(canvas.element()).toBe(editorCanvas);
  await expect.element(canvas).toHaveAttribute('width', '100');
  await expect.element(save).toHaveFocus();

  correctCutout.mockResolvedValue(saved);
  await user.keyboard('{Enter}');

  await expect.poll(() => correctCutout.mock.calls.length).toBe(2);
  await expect.element(dialog).not.toBeInTheDocument();
  const masks = uploadFile.mock.calls
    .map(([input]) => input)
    .filter((input) => input.route === 'item_mask');
  expect(masks).toHaveLength(2);
  const retriedMask = masks.at(-1)?.file;
  if (!retriedMask) throw new Error('Retried mask was not uploaded');
  expect(await maskAlpha(retriedMask, 50, 50)).toBe(0);
  expect(await maskAlpha(retriedMask, 0, 0)).toBe(255);
});

it('reserves the saving item across a remount while another item can save', async () => {
  const product = readyProduct(oak, 30);
  const other = readyProduct(brass, 40);
  const committedProduct = savedCutout(product, 50);
  const committedOther = savedCutout(other, 60);
  const firstUpload = Promise.withResolvers<string>();
  const otherCorrection = Promise.withResolvers<ItemView>();
  onTestFinished(() => {
    firstUpload.resolve('items/cutout-fixture.png');
    otherCorrection.resolve(committedOther);
  });
  uploadFile.mockReturnValueOnce(firstUpload.promise);
  correctCutout.mockImplementation(async ({ itemId }) =>
    itemId === product.id ? committedProduct : otherCorrection.promise
  );
  const { card, remount } = await mountBoard(
    [product, other],
    [product, other]
  );
  const firstTrigger = card('Oak finish').getByRole('button', {
    name: 'Correct cut-out',
  });
  const otherTrigger = card('Brass lamp').getByRole('button', {
    name: 'Correct cut-out',
  });
  const user = setupUser();

  await user.click(firstTrigger);
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '30');
  await user.click(saveCutoutButton());
  await expect.poll(() => uploadFile.mock.calls.length).toBe(2);
  expect(correctCutout).not.toHaveBeenCalled();
  await user.keyboard('{Escape}');
  await expect.element(firstTrigger).toHaveFocus();
  await expect.element(firstTrigger).toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('{Enter}');
  await expect.element(cutoutDialog()).not.toBeInTheDocument();

  await remount();
  await expect.element(firstTrigger).toHaveAttribute('aria-disabled', 'true');
  (firstTrigger.element() as HTMLButtonElement).click();
  await expect.element(cutoutDialog()).not.toBeInTheDocument();
  await user.click(otherTrigger);
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '40');
  await user.click(saveCutoutButton());
  await expect.poll(() => correctCutout.mock.calls.length).toBe(1);
  expect(correctCutout.mock.calls[0]?.[0]).toMatchObject({ itemId: other.id });

  listItems.mockRejectedValue(new Error('Board refresh failed'));
  firstUpload.resolve('items/cutout-fixture.png');
  await expect.poll(() => correctCutout.mock.calls.length).toBe(2);
  expect(correctCutout.mock.calls[1]?.[0]).toMatchObject({
    itemId: product.id,
  });
  await expect.element(cutoutDialog()).toBeVisible();
  await expect
    .element(saveCutoutButton())
    .toHaveAttribute('aria-disabled', 'true');
  otherCorrection.resolve(committedOther);
  await expect.element(cutoutDialog()).not.toBeInTheDocument();
  await user.click(firstTrigger);
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '50');
});

it.each(['refresh', 'save'] as const)(
  'closes the editor and announces the deletion confirmed by %s',
  async (source) => {
    const product = readyProduct(oak, 100);
    const { client, card } = await mountBoard([product], []);
    const user = setupUser();
    await user.click(
      card('Oak finish').getByRole('button', { name: 'Correct cut-out' })
    );
    await expect.element(cutoutCanvas()).toHaveAttribute('width', '100');

    if (source === 'save') {
      correctCutout.mockRejectedValue(new ServerFnError('NOT_FOUND'));
      await user.click(saveCutoutButton());
    } else {
      listItems.mockRejectedValueOnce(new Error('Temporary refresh failure'));
      await client.invalidateQueries({ queryKey: itemsKey(designId) });
      await expect.element(cutoutDialog()).toBeVisible();
      await client.invalidateQueries({ queryKey: itemsKey(designId) });
    }

    await expect.element(cutoutDialog()).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('heading', { name: 'Mood board' }))
      .toHaveFocus();
    const notice = page.getByText(
      'This item is no longer available in the mood board.'
    );
    await expect.element(notice).toBeVisible();
    expect(notice.elements()).toHaveLength(1);
    expect(uploadFile).toHaveBeenCalledTimes(source === 'save' ? 2 : 0);
  }
);

it('unlocks the item once its cut-out is saved, while the board is still reloading', async () => {
  const product = readyProduct(oak, 30);
  const committed = savedCutout(product, 50);
  correctCutout.mockResolvedValue(committed);
  const { card } = await mountBoard([product], [product]);
  const trigger = card('Oak finish').getByRole('button', {
    name: 'Correct cut-out',
  });
  const user = setupUser();
  await user.click(trigger);
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '30');
  // A reload that retries, or waits for the network, does not finish soon.
  const reload = Promise.withResolvers<ItemView[]>();
  onTestFinished(() => reload.resolve([committed]));
  listItems.mockReturnValue(reload.promise);
  const reads = listItems.mock.calls.length;

  await user.click(saveCutoutButton());

  await expect.element(cutoutDialog()).not.toBeInTheDocument();
  await expect.poll(() => listItems.mock.calls.length).toBeGreaterThan(reads);
  await expect.element(trigger).not.toHaveAttribute('aria-disabled');
  await user.click(trigger);
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '50');
});

it.each([
  {
    behavior: 'keeps focus on Correct cut-out',
    cutoutStatus: 'ready',
    itemWithFocus: 'Oak finish',
    actionBeforeMove: 'Correct cut-out',
    actionAfterMove: 'Correct cut-out',
  },
  {
    behavior: 'falls back to Edit',
    cutoutStatus: 'failed',
    itemWithFocus: 'Oak finish',
    actionBeforeMove: 'Correct cut-out',
    actionAfterMove: 'Edit',
  },
  {
    behavior: 'leaves focus on another card',
    cutoutStatus: 'ready',
    itemWithFocus: 'Brass lamp',
    actionBeforeMove: 'Edit',
    actionAfterMove: 'Edit',
  },
] as const)(
  '$behavior after the post-save refresh moves the item',
  async ({
    cutoutStatus,
    itemWithFocus,
    actionBeforeMove,
    actionAfterMove,
  }) => {
    const product = readyProduct(oak, 100);
    const committed = savedCutout(product, 100);
    const moved = {
      ...committed,
      category: brass.category,
      currentVersion: { ...committed.currentVersion, cutoutStatus },
    };
    const { card } = await mountBoard([product, brass], [product, brass]);
    correctCutout.mockResolvedValue(committed);
    const reload = Promise.withResolvers<ItemView[]>();
    onTestFinished(() => reload.resolve([moved, brass]));
    listItems.mockReturnValue(reload.promise);
    const oakCard = card('Oak finish');
    const trigger = oakCard.getByRole('button', { name: 'Correct cut-out' });
    const user = setupUser();
    await expect.element(trigger).toBeVisible();
    const original = oakCard.element();
    await user.click(trigger);
    await expect.element(cutoutCanvas()).toHaveAttribute('width', '100');
    await user.click(saveCutoutButton());
    await expect.element(cutoutDialog()).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();

    const focusedCard = card(itemWithFocus);
    const action = focusedCard.getByRole('button', { name: actionBeforeMove });
    (action.element() as HTMLButtonElement).focus();
    reload.resolve([moved, brass]);
    await expect.poll(() => original.isConnected).toBe(false);
    await expect
      .element(focusedCard.getByRole('button', { name: actionAfterMove }))
      .toHaveFocus();
  }
);

const openCutoutWithSlowUpload = async () => {
  // A synthetic pointer is not one the browser can capture.
  const capture = vi
    .spyOn(HTMLCanvasElement.prototype, 'setPointerCapture')
    .mockImplementation(() => {});
  onTestFinished(() => capture.mockRestore());
  const product = readyProduct(oak, 100);
  const upload = Promise.withResolvers<string>();
  onTestFinished(() => upload.resolve('items/cutout-fixture.png'));
  uploadFile.mockReturnValueOnce(upload.promise);
  correctCutout.mockRejectedValue(new Error('Correction failed'));
  const { card, client } = await mountBoard([product], [product]);
  await setupUser().click(
    card('Oak finish').getByRole('button', { name: 'Correct cut-out' })
  );
  const canvas = cutoutCanvas();
  await expect.element(canvas).toHaveAttribute('width', '100');
  const save = saveCutoutButton();
  await expect.element(save).not.toHaveAttribute('aria-disabled', 'true');
  return {
    canvas,
    client,
    editorCanvas: canvas.element() as HTMLCanvasElement,
    save: save.element() as HTMLButtonElement,
    upload,
  };
};

it('blocks brush input from the moment Save is pressed', async () => {
  const { canvas, client, editorCanvas, save, upload } =
    await openCutoutWithSlowUpload();
  save.click();
  expect(client.isMutating()).toBe(1);
  dab(editorCanvas, 20, 20);
  expect(shownAlpha(editorCanvas, 20, 20)).toBe(255);

  await expect.element(canvas).toHaveAttribute('aria-disabled', 'true');
  dab(editorCanvas, 20, 20);
  expect(shownAlpha(editorCanvas, 20, 20)).toBe(255);
  upload.resolve('items/cutout-fixture.png');
  await expect.poll(() => client.isMutating()).toBe(0);
});

it('ends the held stroke at Save and requires a fresh press after failure', async () => {
  const { canvas, editorCanvas, save, upload } =
    await openCutoutWithSlowUpload();
  brushPointer(editorCanvas, 'pointerdown', 15, 50);
  expect(shownAlpha(editorCanvas, 15, 50)).toBeLessThan(100);

  save.click();
  await expect.element(canvas).toHaveAttribute('aria-disabled', 'true');
  brushPointer(editorCanvas, 'pointermove', 50, 50);
  expect(shownAlpha(editorCanvas, 50, 50)).toBe(255);

  upload.resolve('items/cutout-fixture.png');
  await expect
    .element(page.getByText('The cut-out could not be saved.'))
    .toBeVisible();
  await expect.element(canvas).not.toHaveAttribute('aria-disabled');
  brushPointer(editorCanvas, 'pointermove', 85, 50);
  brushPointer(editorCanvas, 'pointerup', 85, 50);
  expect(shownAlpha(editorCanvas, 15, 50)).toBeLessThan(100);
  expect(shownAlpha(editorCanvas, 50, 50)).toBe(255);
  expect(shownAlpha(editorCanvas, 85, 50)).toBe(255);

  dab(editorCanvas, 85, 50);
  expect(shownAlpha(editorCanvas, 85, 50)).toBeLessThan(100);
});

it('closes the cut-out editor and says so when its images cannot be loaded', async () => {
  const product = {
    ...readyProduct(oak, 100),
    photoUrl: 'data:image/png;base64,AAAA',
  };
  const { card } = await mountBoard([product], [product]);
  const trigger = card('Oak finish').getByRole('button', {
    name: 'Correct cut-out',
  });
  const user = setupUser();

  await user.click(trigger);

  await expect
    .element(page.getByText('The cut-out could not be opened.'))
    .toBeVisible();
  await expect.element(cutoutDialog()).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it('announces a deletion that a save finds after its editor closed', async () => {
  const product = readyProduct(oak, 100);
  const correction = Promise.withResolvers<ItemView>();
  onTestFinished(() => correction.resolve(product));
  correctCutout.mockReturnValue(correction.promise);
  const { card } = await mountBoard([product], []);
  const user = setupUser();
  await user.click(
    card('Oak finish').getByRole('button', { name: 'Correct cut-out' })
  );
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '100');
  await user.click(saveCutoutButton());
  await expect.poll(() => correctCutout.mock.calls.length).toBe(1);
  await user.keyboard('{Escape}');
  await expect.element(cutoutDialog()).not.toBeInTheDocument();

  correction.reject(new ServerFnError('NOT_FOUND'));

  const notice = page.getByText(
    'This item is no longer available in the mood board.'
  );
  await expect.element(notice).toBeVisible();
  expect(notice.elements()).toHaveLength(1);
  await expect.element(card('Oak finish')).not.toBeInTheDocument();
});

it('announces a deletion once when the refresh notice is dismissed before the save finishes', async () => {
  const product = readyProduct(oak, 100);
  const correction = Promise.withResolvers<ItemView>();
  onTestFinished(() => correction.resolve(product));
  correctCutout.mockReturnValue(correction.promise);
  const { client, card } = await mountBoard([product], []);
  const user = setupUser();
  await user.click(
    card('Oak finish').getByRole('button', { name: 'Correct cut-out' })
  );
  await expect.element(cutoutCanvas()).toHaveAttribute('width', '100');
  await user.click(saveCutoutButton());
  await expect.poll(() => correctCutout.mock.calls.length).toBe(1);

  const announce = vi.spyOn(toast, 'error');
  onTestFinished(() => announce.mockRestore());
  await client.invalidateQueries({ queryKey: itemsKey(designId) });
  const message = 'This item is no longer available in the mood board.';
  const notice = page.getByText(message);
  await expect.element(notice).toBeVisible();
  await expect.element(cutoutDialog()).not.toBeInTheDocument();
  toast.dismiss();
  await expect.element(notice).not.toBeInTheDocument();

  correction.reject(new ServerFnError('NOT_FOUND'));
  await expect.poll(() => client.isMutating()).toBe(0);
  expect(announce.mock.calls.map(([text]) => text)).toEqual([message]);
});

it('returns focus to Edit when the item remains and its cut-out trigger disappears', async () => {
  const product = readyProduct(oak, 100);
  const { client, card } = await mountBoard(
    [product],
    [
      {
        ...product,
        currentVersion: { ...product.currentVersion, cutoutStatus: 'failed' },
      },
    ]
  );
  const user = setupUser();
  const item = card('Oak finish');
  const trigger = item.getByRole('button', { name: 'Correct cut-out' });
  await user.click(trigger);
  await expect.element(cutoutDialog()).toBeVisible();

  await client.invalidateQueries({ queryKey: itemsKey(designId) });
  await expect.element(trigger).not.toBeInTheDocument();
  await user.keyboard('{Escape}');
  await expect
    .element(item.getByRole('button', { name: 'Edit' }))
    .toHaveFocus();
});

it.each([
  {
    change: 'its cut-out is pending again',
    refresh: (item: ItemView): ItemView => ({
      ...item,
      currentVersion: { ...item.currentVersion, cutoutStatus: 'pending' },
    }),
  },
  {
    change: 'its cut-out failed',
    refresh: (item: ItemView): ItemView => ({
      ...item,
      currentVersion: { ...item.currentVersion, cutoutStatus: 'failed' },
    }),
  },
  {
    change: 'it became a swatch',
    refresh: (item: ItemView): ItemView => ({ ...item, kind: 'swatch' }),
  },
])(
  'moves focus from Correct cut-out to Edit when a refresh keeps the card and $change',
  async ({ refresh }) => {
    const product = readyProduct(oak, 100);
    const { client, card } = await mountBoard([product], [refresh(product)]);
    const item = card('Oak finish');
    const trigger = item.getByRole('button', { name: 'Correct cut-out' });
    await expect.element(trigger).toBeVisible();
    const original = item.element();
    (trigger.element() as HTMLButtonElement).focus();

    await client.invalidateQueries({ queryKey: itemsKey(designId) });

    await expect.element(trigger).not.toBeInTheDocument();
    expect(item.element()).toBe(original);
    await expect
      .element(item.getByRole('button', { name: 'Edit' }))
      .toHaveFocus();
  }
);

it('keeps brush strokes when the language changes while the editor is open', async () => {
  // A synthetic pointer is not one the browser can capture.
  const capture = vi
    .spyOn(HTMLCanvasElement.prototype, 'setPointerCapture')
    .mockImplementation(() => {});
  onTestFinished(() => capture.mockRestore());
  const product = readyProduct(oak, 100);
  correctCutout.mockResolvedValue(savedCutout(product, 100));
  const { card } = await mountBoard([product], [product]);
  const user = setupUser();
  await user.click(
    card('Oak finish').getByRole('button', { name: 'Correct cut-out' })
  );
  const canvas = cutoutCanvas();
  await expect.element(canvas).toHaveAttribute('width', '100');
  const save = saveCutoutButton();
  await expect.element(save).not.toHaveAttribute('aria-disabled', 'true');
  const editorCanvas = canvas.element() as HTMLCanvasElement;
  dab(editorCanvas, 20, 20);
  expect(shownAlpha(editorCanvas, 20, 20)).toBeLessThan(100);

  onTestFinished(async () => {
    await i18n.changeLanguage('en');
  });
  await i18n.changeLanguage('cimode');

  const localizedDialog = page.getByRole('dialog', { name: 'cutout.title' });
  await expect.element(localizedDialog).toBeVisible();
  // The second stroke below must land on the canvas that holds the first one.
  expect(localizedDialog.getByTestId('cutout-editor-canvas').element()).toBe(
    editorCanvas
  );
  expect(shownAlpha(editorCanvas, 20, 20)).toBeLessThan(100);
  const localizedSave = localizedDialog.getByRole('button', {
    name: 'cutout.save',
  });
  await expect
    .element(localizedSave)
    .not.toHaveAttribute('aria-disabled', 'true');
  dab(editorCanvas, 80, 80);
  await user.click(localizedSave);
  await expect.element(localizedDialog).not.toBeInTheDocument();
  const mask = uploadFile.mock.calls
    .map(([input]) => input)
    .find((input) => input.route === 'item_mask')?.file;
  if (!mask) throw new Error('Mask was not uploaded');
  expect(await maskAlpha(mask, 20, 20)).toBe(0);
  expect(await maskAlpha(mask, 80, 80)).toBe(0);
  expect(await maskAlpha(mask, 50, 50)).toBe(255);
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
