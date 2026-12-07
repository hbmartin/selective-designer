import { expect, test } from '@tests/e2e/utils';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import { seedEditorDesign } from '@tests/server/editor-design-fixture';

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
