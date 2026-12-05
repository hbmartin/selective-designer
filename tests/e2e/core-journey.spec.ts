import { expect, test } from '@tests/e2e/utils';
import { USER_FILE } from '@tests/e2e/utils/constants';
import { encode } from 'fast-png';

test.use({ storageState: USER_FILE, actionTimeout: 15_000 });

// The journey proves the parts work together; one browser is enough for that.
test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'The product journey runs in Chromium only.'
);

/** A PNG with a horizontal gradient and a darker block, so it is not flat. */
const pngFile = (name: string, width: number, height: number) => {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inBlock =
        x > width * 0.3 &&
        x < width * 0.6 &&
        y > height * 0.3 &&
        y < height * 0.8;
      const offset = (y * width + x) * 3;
      data[offset] = inBlock ? 60 : Math.round((x / width) * 255);
      data[offset + 1] = inBlock ? 90 : 160;
      data[offset + 2] = inBlock ? 120 : Math.round((y / height) * 255);
    }
  }
  return {
    name,
    mimeType: 'image/png',
    buffer: Buffer.from(encode({ width, height, data, channels: 3, depth: 8 })),
  };
};

/**
 * The main path through the product, on fake providers and filesystem
 * storage: nothing here calls a model or a bucket. It proves the pieces work
 * together: uploads, background removal, segmentation, the editor, the render
 * workflow and results.
 */
test('create a design, add an item, select a region, render and prefer a result', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const designName = `Journey house ${Date.now()}`;

  await test.step('create a design from an uploaded base image', async () => {
    await page.to('/app/designs');
    const dialog = page.getByRole('dialog', { name: 'New design' });
    // The server-rendered button is on screen before it responds to clicks.
    await expect(async () => {
      // The top bar and the empty list both offer it.
      await page.getByRole('button', { name: 'New design' }).first().click();
      await expect(dialog).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    await dialog
      .locator('input[type="file"]')
      .setInputFiles(pngFile('house.png', 640, 480));
    await expect(dialog.getByAltText('Selected base image')).toBeVisible();
    await dialog.getByLabel('Name').fill(designName);
    await dialog.getByRole('button', { name: 'Create design' }).click();

    await expect(page).toHaveURL(/\/app\/designs\/[^/]+$/);
    await expect(page.getByText(designName).first()).toBeVisible();
  });

  await test.step('add a product to the mood board', async () => {
    await page.getByRole('button', { name: 'Add item' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add to mood board' });
    await dialog
      .locator('input[type="file"]')
      .setInputFiles(pngFile('lamp.png', 240, 240));
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Brass lamp');
    await dialog.getByRole('textbox', { name: 'Category' }).fill('Lighting');
    await dialog.getByRole('button', { name: 'Add item' }).click();

    await expect(dialog).toBeHidden();
    await expect(page.getByText('Brass lamp')).toBeVisible();
    // Background removal runs as a workflow; the item is usable once done.
    await expect(page.getByText('Removing background…')).toBeHidden({
      timeout: 60_000,
    });
  });

  await test.step('select a region by clicking the image', async () => {
    await page.getByRole('button', { name: 'Click to select' }).click();
    await page.getByTestId('regions-image').click({
      position: { x: 200, y: 150 },
    });

    // Automatic detection runs in the background and adds its own regions
    // whenever it finishes, so count only the one this click made.
    const chips = page.getByTestId('region-chip');
    await expect(chips.and(page.locator('[data-source="click"]'))).toHaveCount(
      1,
      { timeout: 30_000 }
    );
    // "Show all" tints every region on the image.
    await page.getByRole('button', { name: 'Show all' }).click();
    const overlays = page
      .getByTestId('regions-image')
      .locator('div[aria-hidden]');
    await expect(async () => {
      const listed = await chips.count();
      expect(listed).toBeGreaterThan(0);
      await expect(overlays).toHaveCount(listed, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
  });

  await test.step('place the item and start a render', async () => {
    // The design's own Edit; mood board items have one each, further down.
    await page
      .getByRole('button', { name: 'Edit', exact: true })
      .first()
      .click();
    await expect(page).toHaveURL(/\/edit/);
    await expect(page.getByTestId('draft-status')).toHaveAttribute(
      'data-hydrated',
      'true'
    );

    await page.getByRole('button', { name: 'Place Brass lamp' }).click();
    await expect(page.getByText('Place Brass lamp').first()).toBeVisible();
    await expect(page.getByTestId('draft-status')).toHaveText('Saved');

    await page.getByRole('button', { name: 'Render', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Render with every model',
    });
    // All four models take a single placement.
    await expect(dialog.getByText('Will render')).toHaveCount(4);
    await dialog.getByRole('button', { name: 'Render', exact: true }).click();
    // The dialog can still be open, saying "A previous render started."
    await expect(
      page.getByText('Render started.', { exact: true })
    ).toBeVisible();
  });

  await test.step('open the results and mark one as preferred', async () => {
    // Starting a render returns to the design, where it is listed.
    await expect(page).toHaveURL(/\/app\/designs\/[^/]+$/);
    await page.getByRole('button', { name: 'View results' }).first().click();
    await expect(page).toHaveURL(/\/renders\/[^/]+$/);

    // Every enabled model finishes on the fake provider.
    await expect(page.getByText('Done').first()).toBeVisible({
      timeout: 90_000,
    });
    const prefer = page.getByRole('button', { name: 'Mark as preferred' });
    await expect(prefer.first()).toBeEnabled({ timeout: 90_000 });
    await prefer.first().click();

    const preferred = page.getByRole('button', {
      name: 'Remove preferred mark',
    });
    await expect(preferred).toHaveCount(1);
    // The pixel comparison with the source ran in the browser.
    await expect(
      page.getByText(/% changed outside the edits/).first()
    ).toBeVisible();

    // The preference was saved, not only shown.
    await page.reload();
    await expect(preferred).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'Mark as preferred' })
    ).toHaveCount(3);
  });

  await page.assertNoUnexpectedConsoleErrors();
});
