import { expect, type Request, test } from '@tests/e2e/utils';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import {
  readBrushMasks,
  seedEditorDesign,
} from '@tests/server/editor-design-fixture';
import { decode } from 'fast-png';

test.use({ storageState: USER_FILE });

test('retries a saved brush selection after losing the reply', async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const designId = await seedEditorDesign(USER_EMAIL);
  const designUrl = `/app/designs/${designId}`;
  const inFlight = new Set<Request>();
  context.on('request', (request) => {
    if (request.resourceType() !== 'eventsource') inFlight.add(request);
  });
  context.on('requestfinished', (request) => inFlight.delete(request));
  context.on('requestfailed', (request) => inFlight.delete(request));
  const waitForRequests = () =>
    expect
      .poll(() => Array.from(inFlight, (request) => request.resourceType()))
      .toEqual([]);
  let uploads = 0;
  let firstReply:
    | { ok: boolean; status: number }
    | { error: string }
    | undefined;
  const submittedMasks: string[] = [];
  page.on('request', (request) => {
    if (
      new URL(request.url()).pathname === '/api/upload' &&
      request.method() === 'POST' &&
      request.postDataJSON()?.route === 'region_mask'
    ) {
      uploads += 1;
    }
  });
  await page.route('**/_serverFn/**', async (route) => {
    const request = route.request();
    const mask =
      request.method() === 'POST'
        ? /region-masks\/staged-v2\/[A-Za-z0-9_-]+\.png/u.exec(
            request.postData() ?? ''
          )?.[0]
        : undefined;
    if (mask) submittedMasks.push(mask);
    if (!mask || submittedMasks.length !== 1) {
      await route.continue();
      return;
    }

    // Preserve the server commit while the editor receives an unreadable reply.
    const saved = await route.fetch().catch(async (error: unknown) => {
      firstReply = { error: String(error) };
      await route.abort();
    });
    if (!saved) return;
    try {
      firstReply = { ok: saved.ok(), status: saved.status() };
      if (!saved.ok()) {
        await route.fulfill({ response: saved });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{',
      });
    } finally {
      await saved.dispose();
    }
  });

  await page.goto(`${designUrl}/edit`);
  await expect(page.getByTestId('draft-status')).toHaveAttribute(
    'data-hydrated',
    'true'
  );
  await page.getByRole('button', { name: 'Brush', exact: true }).click();
  const canvas = page
    .getByRole('application', { name: 'Image editor' })
    .locator('.konvajs-content');
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('Image editor canvas has no bounds');
  await canvas.click({
    position: { x: bounds.width / 2, y: bounds.height / 2 },
  });
  await page.getByRole('button', { name: 'Save brushed region' }).click();
  await expect
    .poll(() => firstReply, { message: 'Original Region save response' })
    .toMatchObject({ ok: true });
  const retry = page.getByRole('button', { name: 'Retry saving selection' });
  const discard = page.getByRole('button', { name: 'Discard selection' });
  await expect(retry).toBeEnabled();
  const committed = await readBrushMasks(designId);
  expect(committed).toHaveLength(1);

  await page.getByRole('button', { name: 'Lasso', exact: true }).click();
  await expect(discard).toBeVisible();
  await expect(
    page.getByText('Retry or discard this selection before drawing another.')
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(retry).toBeInViewport();
  await expect(discard).toBeInViewport();
  await retry.click();
  await expect(discard).toHaveCount(0);
  expect(uploads).toBe(1);
  expect(submittedMasks).toHaveLength(2);
  expect(submittedMasks[1]).toBe(submittedMasks[0]);
  await page.unroute('**/_serverFn/**');

  // Drain editor requests before navigating to a fresh document.
  await waitForRequests();
  await page.goto(designUrl);
  await expect(page.getByTestId('layout-app')).toHaveAttribute(
    'data-hydrated',
    'true'
  );
  const brushRegions = page
    .getByTestId('region-chip')
    .and(page.locator('[data-source="brush"]'));
  await expect(brushRegions).toHaveCount(1);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });

  const masks = await readBrushMasks(designId);
  expect(masks).toEqual(committed);
  const { width, height, channels, data } = decode(masks[0]!.bytes);
  const center =
    (Math.floor(height / 2) * width + Math.floor(width / 2)) * channels;
  expect(data[center]).toBe(255);
  expect(data[0]).toBe(0);

  // Finish the design reads before teardown closes the browser connection.
  await waitForRequests();
});
