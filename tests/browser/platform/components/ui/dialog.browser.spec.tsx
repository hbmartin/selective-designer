import { page, render, setupUser } from '@tests/utils';
import { expect, test } from 'vitest';

import { Button } from '@/platform/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/platform/components/ui/dialog';

test('a dialog taller than the window scrolls so its last button can be reached', async () => {
  const user = setupUser();
  render(
    <Dialog>
      <DialogTrigger render={<Button>Open form</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Long form</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div style={{ height: window.innerHeight * 2 }}>Many fields</div>
        </DialogBody>
        <DialogFooter>
          <Button>Save form</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  await user.click(page.getByRole('button', { name: 'Open form' }));
  const dialog = page.getByRole('dialog', { name: 'Long form' });
  await expect.element(dialog).toBeVisible();
  const popup = dialog.element();

  // The whole dialog is inside the window, and its content scrolls.
  const rect = popup.getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
  expect(popup.scrollHeight).toBeGreaterThan(popup.clientHeight);

  const save = page.getByRole('button', { name: 'Save form' });
  save.element().scrollIntoView();
  const button = save.element().getBoundingClientRect();
  expect(button.top).toBeGreaterThanOrEqual(0);
  expect(button.bottom).toBeLessThanOrEqual(window.innerHeight);
});
