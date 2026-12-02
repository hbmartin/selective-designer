import { expect, test } from '@tests/e2e/utils';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import { seedDraftNavigationDesign } from '@tests/server/draft-navigation-fixture';

test.use({ storageState: USER_FILE });

test('saves the draft before leaving and restores it on a new visit', async ({
  page,
}) => {
  const designId = await seedDraftNavigationDesign(USER_EMAIL);
  const editorPath = `/app/designs/${designId}/edit`;
  await page.goto(editorPath, { waitUntil: 'networkidle' });
  const edit = page.getByRole('button', { name: 'Edit', exact: true }).first();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  await expect(notes).toBeVisible();

  const pending = Promise.withResolvers<void>();
  const serverFunctions = '**/_serverFn/**';
  await page.route(serverFunctions, async (route) => {
    if (route.request().method() === 'POST') await pending.promise;
    await route.continue();
  });
  try {
    await notes.fill('Review the draft on the next visit');
    await expect(page.getByTestId('draft-status')).toHaveText(
      'Unsaved changes'
    );
    const leave = page.getByRole('dialog', {
      name: 'You have unsaved changes',
    });
    await page.getByRole('button', { name: 'Back to design' }).click();
    await expect(
      leave.getByRole('button', { name: 'Keep editing' })
    ).toBeFocused();
    await leave.getByRole('button', { name: 'Keep editing' }).click();
    await expect(notes).toHaveValue('Review the draft on the next visit');
    await page.getByRole('button', { name: 'Back to design' }).click();
    await leave.getByRole('button', { name: 'Save and leave' }).click();
    await expect(page).toHaveURL(/\/edit$/);
    pending.resolve();
    await expect(edit).toBeVisible();
  } finally {
    pending.resolve();
    await page.unroute(serverFunctions);
  }

  await page.goto(editorPath, { waitUntil: 'networkidle' });
  await expect(notes).toHaveValue('Review the draft on the next visit');
  await page.getByRole('button', { name: 'Back to design' }).click();
  await expect(edit).toBeVisible();
});
