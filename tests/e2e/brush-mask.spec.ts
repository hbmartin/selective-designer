import { expect, type Request, test } from '@tests/e2e/utils';
import { installConsoleErrorGuard } from '@tests/e2e/utils/console-error-guard';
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
}, testInfo) => {
  test.setTimeout(60_000);
  const designId = await seedEditorDesign(USER_EMAIL);
  const designUrl = `/app/designs/${designId}`;
  const inFlight = new Set<Request>();
  context.on('request', (request) => {
    if (request.resourceType() !== 'eventsource') inFlight.add(request);
  });
  context.on('requestfinished', (request) => inFlight.delete(request));
  context.on('requestfailed', (request) => inFlight.delete(request));
  let uploads = 0;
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
        ? /region-masks\/[A-Za-z0-9_-]+\.png/u.exec(
            request.postData() ?? ''
          )?.[0]
        : undefined;
    if (mask) submittedMasks.push(mask);
    if (!mask || submittedMasks.length !== 1) {
      await route.continue();
      return;
    }

    // Preserve the server commit while the editor receives an unreadable reply.
    const saved = await route.fetch();
    expect(saved.ok()).toBe(true);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{',
    });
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

  // Read the saved Region in a fresh document without aborting editor requests.
  const reopened = await context.newPage();
  const consoleGuard = installConsoleErrorGuard(reopened, testInfo);
  await reopened.goto(designUrl);
  await expect(reopened.getByTestId('layout-app')).toHaveAttribute(
    'data-hydrated',
    'true'
  );
  const brushRegions = reopened
    .getByTestId('region-chip')
    .and(reopened.locator('[data-source="brush"]'));
  await expect(brushRegions).toHaveCount(1);
  await reopened.evaluate(async () => {
    await document.fonts.ready;
  });
  await consoleGuard.assertNoUnexpectedIssues();

  const masks = await readBrushMasks(designId);
  expect(masks).toEqual(committed);
  const { width, height, channels, data } = decode(masks[0]!.bytes);
  const center =
    (Math.floor(height / 2) * width + Math.floor(width / 2)) * channels;
  expect(data[center]).toBe(255);
  expect(data[0]).toBe(0);

  // Finish both documents' reads before teardown closes their connections.
  // Vite broadcasts aborted HTTP requests to the next browser test.
  await expect
    .poll(() => Array.from(inFlight, (request) => request.resourceType()))
    .toEqual([]);
  await reopened.close();
});
