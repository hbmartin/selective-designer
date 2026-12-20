import { expect, type Page, test } from '@tests/e2e/utils';
import { installConsoleErrorGuard } from '@tests/e2e/utils/console-error-guard';
import { USER_EMAIL, USER_FILE } from '@tests/e2e/utils/constants';
import { seedEditorDesign } from '@tests/server/editor-design-fixture';

test.use({ storageState: USER_FILE });

test('saves the draft before leaving and restores it on a new visit', async ({
  page,
  context,
}, testInfo) => {
  const designId = await seedEditorDesign(USER_EMAIL);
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

test('compares two tabs and saves only the reviewed replacement', async ({
  page,
  context,
}, testInfo) => {
  const designId = await seedEditorDesign(USER_EMAIL);
  const editorPath = `/app/designs/${designId}/edit`;
  const other = await context.newPage();
  const consoleGuard = installConsoleErrorGuard(other, testInfo);
  const notes = (target: Page) =>
    target.getByRole('textbox', { name: 'Notes for every model' });
  const status = (target: Page) => target.getByTestId('draft-status');
  await Promise.all([page.goto(editorPath), other.goto(editorPath)]);
  await expect(status(page)).toHaveAttribute('data-hydrated', 'true');
  await expect(status(other)).toHaveAttribute('data-hydrated', 'true');

  const saved = 'Use daylight from the left window';
  const local = 'Keep the warm light from the lamps';
  await notes(page).fill(saved);
  await expect(status(page)).toHaveText('Unsaved changes');
  await expect(status(page)).toHaveText('Saved');
  await notes(other).fill(local);
  const review = other.getByRole('button', { name: 'Review changes' });
  await review.click();
  const comparison = other.getByRole('dialog', { name: 'Review changes' });
  await expect(comparison.getByText(saved)).toBeVisible();
  await expect(comparison.getByText(local)).toBeVisible();
  const replace = comparison.getByRole('button', { name: 'Save my version' });
  for (const { width, height } of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await other.setViewportSize({ width, height });
    await expect(replace).toBeInViewport({ ratio: 1 });
    await expect(
      comparison.getByRole('button', { name: 'Use saved version' })
    ).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        comparison.evaluate(
          (element) => element.scrollWidth <= element.clientWidth
        )
      )
      .toBe(true);
    await other.screenshot({
      path: testInfo.outputPath(`draft-comparison-${width}.png`),
      animations: 'disabled',
    });
  }
  await comparison.getByRole('button', { name: 'Keep editing' }).click();
  await expect(notes(other)).toHaveValue(local);
  await review.click();
  // Another save after review must not become the target of a second tap.
  const newest = 'Now use indirect light. '.repeat(60).trim();
  await notes(page).fill(newest);
  await expect(status(page)).toHaveText('Unsaved changes');
  await expect(status(page)).toHaveText('Saved');
  await replace.click();
  const warning = comparison.getByRole('alert');
  await expect(warning).toHaveText(
    'The draft changed again. Review the updated versions before choosing.'
  );
  await expect(comparison.getByText(newest)).toBeVisible();
  await expect(replace).toBeDisabled();
  await expect(
    comparison.getByRole('button', { name: 'Keep editing' })
  ).toBeFocused();
  await comparison
    .getByText(newest)
    .evaluate((element) => element.scrollIntoView({ block: 'end' }));
  await expect(warning).toBeInViewport({ ratio: 1 });
  await expect(replace).toBeInViewport({ ratio: 1 });
  await other.screenshot({
    path: testInfo.outputPath('draft-comparison-changed-390.png'),
    animations: 'disabled',
  });
  await comparison
    .getByRole('button', { name: 'I’ve reviewed the changes' })
    .click();
  await replace.click();
  await expect(comparison).toBeHidden();
  await expect(status(other)).toHaveText('Saved');

  await page.reload();
  await expect(notes(page)).toHaveValue(local);
  await consoleGuard.assertNoUnexpectedIssues();
});
