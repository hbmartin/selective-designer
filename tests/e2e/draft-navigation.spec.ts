import { expect, type Page, test } from '@tests/e2e/utils';
import { installConsoleErrorGuard } from '@tests/e2e/utils/console-error-guard';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import { seedDraftNavigationDesign } from '@tests/server/draft-navigation-fixture';

test.use({ storageState: USER_FILE });

test('saves the draft before leaving and restores it on a new visit', async ({
  page,
  context,
}, testInfo) => {
  const designId = await seedDraftNavigationDesign(USER_EMAIL);
  const designPath = `/app/designs/${designId}`;
  const editorPath = `${designPath}/edit`;
  const edit = page.getByRole('button', { name: 'Edit', exact: true }).first();
  const notes = page.getByRole('textbox', { name: 'Notes for every model' });
  const openEditor = async (target: Page) => {
    await target.goto(editorPath);
    const status = target.getByTestId('draft-status');
    await expect(status).toHaveAttribute('data-hydrated', 'true');
    return status;
  };
  const draftStatus = await openEditor(page);

  const pending = Promise.withResolvers<void>();
  const serverFunctions = '**/_serverFn/**';
  await page.route(serverFunctions, async (route) => {
    if (route.request().method() === 'POST') await pending.promise;
    await route.continue();
  });
  try {
    await notes.fill('Review the draft on the next visit');
    await expect(draftStatus).toHaveText('Unsaved changes');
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

  // A separate document proves the draft was persisted without aborting the
  // design page's background requests, which can show a Vite error overlay.
  const restoredPage = await context.newPage();
  const consoleGuard = installConsoleErrorGuard(restoredPage, testInfo);
  const restoredStatus = await openEditor(restoredPage);
  await expect(
    restoredPage.getByRole('textbox', { name: 'Notes for every model' })
  ).toHaveValue('Review the draft on the next visit');
  await expect(restoredStatus).toHaveText('Saved');
  await restoredPage.getByRole('button', { name: 'Back to design' }).click();
  await expect(restoredPage).toHaveURL(designPath);
  await expect(
    restoredPage.getByRole('button', { name: 'Edit', exact: true }).first()
  ).toBeVisible();
  await expect(
    restoredPage.getByRole('dialog', { name: 'You have unsaved changes' })
  ).toHaveCount(0);
  await consoleGuard.assertNoUnexpectedIssues();
});
