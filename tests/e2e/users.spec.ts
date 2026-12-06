import { expect, test } from '@tests/e2e/utils';
import {
  ADMIN_EMAIL,
  ADMIN_FILE,
  USER_EMAIL,
  USER_FILE,
} from '@tests/e2e/utils/constants';
import { randomString } from 'remeda';

import { DEFAULT_LANGUAGE_KEY } from '@/platform/lib/i18n/constants';

import locales from '@/app/i18n';

const t = locales[DEFAULT_LANGUAGE_KEY];

test.describe('User management as user', () => {
  test.use({ storageState: USER_FILE });

  test('Should not have access', async ({ page }) => {
    await page.to('/manager/users');

    await expect(
      page.getByText(t.components.pageError[403].message)
    ).toBeVisible();
  });
});

test.describe('User management as manager', () => {
  test.use({ storageState: ADMIN_FILE });

  test.beforeEach(async ({ page }) => {
    await page.to('/manager/users');
    await expect(page.getByTestId('layout-manager')).toHaveAttribute(
      'data-hydrated',
      'true'
    );
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
  });

  test('Shows operator provisioning instructions', async ({ page }) => {
    await page
      .getByRole('link', { name: t.user.manager.list.newButton })
      .click();
    await expect(page.getByText(t.user.manager.new.instructions)).toBeVisible();
    await expect(page.locator('main form')).toHaveCount(0);
  });

  test('Lists a signed-in user’s sessions when their page is opened directly', async ({
    page,
  }) => {
    await page.goto(
      `/manager/users?searchTerm=${encodeURIComponent(USER_EMAIL)}`,
      { waitUntil: 'commit' }
    );
    await expect(page.getByTestId('layout-manager')).toHaveAttribute(
      'data-hydrated',
      'true'
    );
    await expect(page.getByText(USER_EMAIL, { exact: true })).toBeVisible();
    await page
      .locator('a[href^="/manager/users/"]:not([href="/manager/users/new"])')
      .click();
    await expect(page).toHaveURL(/\/manager\/users\/[^/?]+$/);

    // A full page load: the server renders the session list.
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.reload();
    await expect(page.getByTestId('layout-manager')).toHaveAttribute(
      'data-hydrated',
      'true'
    );

    // The account signed in during test setup, so it has a session. Sessions
    // live in the session store, not in Postgres.
    await expect(page.getByText(/^Session \S+/).first()).toBeVisible();
    await expect(page.getByText(/^Updated .+/).first()).toBeVisible();
    await expect(page.getByText(/^Expires in \d+ days$/).first()).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: t.user.manager.detail.revokeAllSessions,
      })
    ).toBeVisible();
    await expect(page.getByText(t.user.manager.detail.noSessions)).toHaveCount(
      0
    );
    // "Updated 3 seconds ago" must not differ between server and browser.
    await page.assertNoUnexpectedConsoleErrors();
  });

  test('Edit a user', async ({ page }) => {
    await page.getByText(ADMIN_EMAIL).click({
      force: true,
    });

    await page
      .getByRole('link', { name: t.user.manager.detail.editUser })
      .click();
    await expect(page).toHaveURL(/\/manager\/users\/[^/]+\/update\/?$/);
    await expect(page.getByTestId('manager-user-update-form')).toHaveAttribute(
      'data-hydrated',
      'true'
    );

    const randomId = randomString(8);
    const newAdminName = `Admin ${randomId}`;
    const nameInput = page.getByLabel(t.user.common.name.label);
    await nameInput.fill(newAdminName);
    await expect(nameInput).toHaveValue(newAdminName);
    await page.getByText(t.user.manager.update.updateButton.label).click();

    await expect(page).toHaveURL(/\/manager\/users\/[^/]+\/?$/);
    await expect(
      page.locator('main').getByText(newAdminName).first()
    ).toBeVisible();
  });

  test('Delete a user', async ({ page }) => {
    await page
      .getByText('user', {
        exact: true,
      })
      .first()
      .click({ force: true });

    const confirmDeleteDescription = page.getByText(
      t.user.manager.detail.confirmDeleteDescription
    );
    await expect(async () => {
      await page
        .getByRole('button', {
          exact: true,
          name: t.user.manager.detail.deleteButton.label,
        })
        .click();
      await expect(confirmDeleteDescription).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 10_000 });

    await page
      .getByRole('dialog')
      .getByRole('button', {
        exact: true,
        name: t.user.manager.detail.deleteButton.label,
      })
      .click();

    await expect(
      page.getByText(t.user.manager.detail.userDeleted)
    ).toBeVisible();
  });
});
