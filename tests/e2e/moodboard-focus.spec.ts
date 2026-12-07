import { expect, test } from '@tests/e2e/utils';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import {
  readCurrentItemVersions,
  seedEditorDesign,
} from '@tests/server/editor-design-fixture';

test.use({ storageState: USER_FILE });

for (const { name, width, height } of [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'mobile', width: 390, height: 844 },
]) {
  test(`restores focus after keyboard edits on ${name}`, async ({ page }) => {
    const designId = await seedEditorDesign(USER_EMAIL, [
      { name: 'Oak finish', category: 'Materials' },
      { name: 'Brass finish', category: 'Lighting' },
      { name: 'Walnut chair', category: 'Furniture', kind: 'product' },
    ]);
    await page.setViewportSize({ width, height });
    await page.goto(`/app/designs/${designId}`);

    const board = page.getByRole('complementary', { name: 'Mood board' });
    const cardInCategory = (category: string) =>
      board
        .locator('section')
        .filter({
          has: page.getByRole('heading', { name: category, exact: true }),
        })
        .getByTestId('moodboard-item')
        .filter({ hasText: 'Oak finish' });
    const materials = cardInCategory('Materials');
    const lighting = cardInCategory('Lighting');
    const edit = page.getByRole('dialog', { name: 'Edit item' });
    const category = edit.getByRole('textbox', { name: 'Category' });

    await test.step('submit from the Category field', async () => {
      await materials.getByRole('button', { name: 'Edit' }).press('Enter');
      await category.fill('Lighting');
      await category.press('Enter');
      await expect(edit).toBeHidden();
      await expect(lighting).toBeFocused();
    });

    await test.step('submit with the focused Save button', async () => {
      await lighting.getByRole('button', { name: 'Edit' }).press('Enter');
      await category.fill('Materials');
      await edit
        .getByRole('button', { name: 'Save', exact: true })
        .press('Enter');
      await expect(edit).toBeHidden();
      await expect(materials).toBeFocused();
    });

    await test.step('return focus to Edit after a same-category save', async () => {
      const editTrigger = materials.getByRole('button', { name: 'Edit' });
      await editTrigger.press('Enter');
      await expect(category).toHaveValue('Materials');
      await edit
        .getByRole('textbox', { name: 'Vendor' })
        .fill('Local showroom');
      await category.press('Enter');
      await expect(edit).toBeHidden();
      await expect(editTrigger).toBeFocused();
      await page.reload();
      await expect(materials.getByText('Local showroom')).toBeVisible();
    });

    await test.step('return focus from the cut-out editor to its trigger', async () => {
      const correctCutout = board
        .getByTestId('moodboard-item')
        .filter({ hasText: 'Walnut chair' })
        .getByRole('button', { name: 'Correct cut-out' });
      await correctCutout.press('Enter');
      const editor = page.getByRole('dialog', { name: 'Correct cut-out' });
      await expect(editor).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(editor).toBeHidden();
      await expect(correctCutout).toBeFocused();
    });
  });
}

test('closes the cut-out editor when history switches between an original and revised design', async ({
  browserName,
  page,
}) => {
  test.skip(
    browserName !== 'chromium',
    'The design history regression runs in Chromium.'
  );
  const originalId = await seedEditorDesign(USER_EMAIL, [
    { name: 'Walnut chair', category: 'Furniture', kind: 'product' },
  ]);
  const designPath = (id: string) => `/app/designs/${id}`;
  await page.goto(designPath(originalId));
  const card = page
    .getByTestId('moodboard-item')
    .filter({ hasText: 'Walnut chair' });
  await expect(card).toBeVisible();

  await page.getByRole('button', { name: 'New from revised image' }).click();
  const create = page.getByRole('dialog', {
    name: 'New design from a revised image',
  });
  await create
    .locator('input[type=file]')
    .setInputFiles('public/web-app-manifest-512x512.png');
  await create
    .getByRole('textbox', { name: 'Name' })
    .fill('Revised cut-out focus fixture');
  await create.getByRole('button', { name: 'Create design' }).click();
  await expect(
    page.getByText('Revised cut-out focus fixture', { exact: true })
  ).toBeVisible();
  const revisedUrl = page.url();
  const revisedId = new URL(revisedUrl).pathname.replace('/app/designs/', '');
  expect(revisedId).toMatch(/^[a-z0-9-]+$/u);
  expect(revisedId).not.toBe(originalId);

  const trigger = card.getByRole('button', { name: 'Correct cut-out' });
  const editor = page.getByRole('dialog', { name: 'Correct cut-out' });
  await trigger.press('Enter');
  await expect(editor.getByTestId('cutout-editor-canvas')).toHaveAttribute(
    'width',
    '512'
  );
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${designPath(originalId)}$`));
  await expect(editor).toBeHidden();

  await trigger.press('Enter');
  await expect(editor.getByTestId('cutout-editor-canvas')).toHaveAttribute(
    'width',
    '512'
  );
  await page.goForward();
  await expect(page).toHaveURL(revisedUrl);
  await expect(editor).toBeHidden();

  const originalVersions = await readCurrentItemVersions(originalId);
  const revisedVersions = await readCurrentItemVersions(revisedId);
  expect(originalVersions).toEqual([{ id: expect.any(String), number: 1 }]);
  expect(revisedVersions).toEqual([{ id: expect.any(String), number: 1 }]);
  expect(revisedVersions).not.toEqual(originalVersions);

  await trigger.press('Enter');
  await expect(editor.getByTestId('cutout-editor-canvas')).toHaveAttribute(
    'width',
    '512'
  );
  await editor.getByRole('button', { name: 'Save new version' }).click();
  await expect(editor).toBeHidden();
  expect(await readCurrentItemVersions(originalId)).toEqual(originalVersions);
  expect(await readCurrentItemVersions(revisedId)).toEqual(
    revisedVersions.map((item) => ({ ...item, number: 2 }))
  );
});
