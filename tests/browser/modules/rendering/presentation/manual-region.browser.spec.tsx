import { page, setupUser } from '@tests/utils';
import { expect, it, onTestFinished, vi } from 'vitest';

import { type RenderingEditorProps } from '@/modules/rendering/presentation';

import { mountEditor } from './rendering-editor.fixture';

// Browser Mode must register these mocks before loading the shared editor fixture.
vi.mock('@/modules/auth/client', () => ({ useCurrentScopeKey: () => 'owner' }));
vi.mock(
  '@/modules/rendering/server',
  async () => (await import('./rendering-rpc.fixture')).server
);

const drawBrushDot = async () => {
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  const canvas = page.getByRole('application', { name: 'Image editor' });
  await expect
    .poll(() => canvas.query()?.querySelector('.konvajs-content'))
    .toBeInstanceOf(HTMLElement);
  await page
    .elementLocator(canvas.element().querySelector('.konvajs-content')!)
    .click();
};

it('keeps brush recovery available after switching tools and retries the same mask', async () => {
  const first = Promise.withResolvers<{ type: 'region_save_failed' }>();
  const reply = Promise.withResolvers<{ type: 'region_saved' }>();
  onTestFinished(() => first.resolve({ type: 'region_save_failed' }));
  onTestFinished(() => reply.resolve({ type: 'region_saved' }));
  const createRegionAction = vi
    .fn<RenderingEditorProps['createRegionAction']>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(reply.promise);
  await mountEditor({ createRegionAction });
  await drawBrushDot();
  const selectionStatus = page.getByTestId('region-save-status');
  const status = selectionStatus.element();
  const save = page.getByRole('button', { name: 'Save brushed region' });
  const retry = page.getByRole('button', { name: 'Retry saving selection' });
  const discard = page.getByRole('button', { name: 'Discard selection' });
  const lasso = page.getByRole('button', { name: 'Lasso', exact: true });
  (save.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(page.getByText('Saving selection…')).toBeVisible();
  expect(selectionStatus.element()).toBe(status);
  await expect.element(save).toHaveFocus();
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(discard).not.toBeInTheDocument();
  first.resolve({ type: 'region_save_failed' });
  await expect.element(retry).toBeEnabled();
  await expect.element(retry).toHaveFocus();
  await lasso.click();
  await expect
    .element(
      page.getByText('Retry or discard this selection before drawing another.')
    )
    .toBeVisible();
  (retry.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(retry).toBeDisabled();
  await expect.element(discard).toBeDisabled();
  await expect.element(retry).toHaveFocus();
  await expect.poll(() => createRegionAction.mock.calls.length).toBe(2);
  expect(createRegionAction.mock.calls[1]?.[0].mask).toBe(
    createRegionAction.mock.calls[0]?.[0].mask
  );

  reply.resolve({ type: 'region_saved' });
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(lasso).toHaveFocus();
  await expect.element(selectionStatus).toHaveTextContent('Selection saved.');
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: 'Save brushed region' }))
    .toBeDisabled();
});

it('discards a failed selection and releases its staged upload', async () => {
  const createRegionAction = vi
    .fn<RenderingEditorProps['createRegionAction']>()
    .mockResolvedValue({ type: 'region_save_failed' });
  const onDiscardRegion = vi.fn();
  await mountEditor({ createRegionAction, onDiscardRegion });
  await drawBrushDot();
  await page.getByRole('button', { name: 'Save brushed region' }).click();
  const move = page.getByRole('button', { name: 'Move', exact: true });
  await move.click();
  const discard = page.getByRole('button', { name: 'Discard selection' });
  (discard.element() as HTMLButtonElement).focus();
  await setupUser().keyboard('{Enter}');
  await expect.element(move).toHaveFocus();

  expect(onDiscardRegion).toHaveBeenCalledOnce();
  await expect
    .element(page.getByRole('button', { name: 'Retry saving selection' }))
    .not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: 'Save brushed region' }))
    .toBeDisabled();
});
