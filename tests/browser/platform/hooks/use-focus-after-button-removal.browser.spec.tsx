import { page } from '@tests/utils';
import { Suspense, use, useRef } from 'react';
import { expect, it, onTestFinished } from 'vitest';
import { render } from 'vitest-browser-react';

import { useFocusAfterButtonRemoval } from '@/platform/hooks/use-focus-after-button-removal';

const Wait = (props: { promise: Promise<void> }) => {
  use(props.promise);
  return null;
};

const Owner = (props: { buttons: string[]; pending?: Promise<void> }) => {
  const fallback = useRef<HTMLHeadingElement>(null);
  const buttonRef = useFocusAfterButtonRemoval(fallback, { enabled: true });
  return (
    <section>
      <h2 ref={fallback} tabIndex={-1}>
        Fallback
      </h2>
      {props.buttons.map((name) => (
        <button key={name} type="button" ref={buttonRef}>
          {name}
        </button>
      ))}
      {props.pending && <Wait promise={props.pending} />}
    </section>
  );
};

const focus = (name: string) =>
  (page.getByRole('button', { name }).element() as HTMLButtonElement).focus();

it('focuses the fallback when the focused button is removed', async () => {
  const view = await render(<Owner buttons={['Reload', 'Other']} />);
  focus('Other');
  await view.rerender(<Owner buttons={['Reload']} />);
  await expect
    .element(page.getByRole('heading', { name: 'Fallback' }))
    .toHaveFocus();
});

it('keeps the record when another button sharing the ref is removed at the same time', async () => {
  const view = await render(<Owner buttons={['Reload', 'Other']} />);
  focus('Reload');
  await view.rerender(<Owner buttons={[]} />);
  await expect
    .element(page.getByRole('heading', { name: 'Fallback' }))
    .toHaveFocus();
});

it('does not move focus to the fallback when Suspense hides and reveals the button', async () => {
  const tree = (pending?: Promise<void>) => (
    <Suspense fallback={<p>Loading</p>}>
      <Owner buttons={['Reload']} pending={pending} />
    </Suspense>
  );
  const view = await render(tree());
  focus('Reload');
  const pending = Promise.withResolvers<void>();
  onTestFinished(() => pending.resolve());

  await view.rerender(tree(pending.promise));
  await expect.element(page.getByText('Loading')).toBeVisible();
  // Stand in for the browser's focus fixup, which blurs hidden elements.
  (document.activeElement as HTMLElement | null)?.blur();
  pending.resolve();

  await expect
    .element(page.getByRole('button', { name: 'Reload' }))
    .toBeVisible();
  expect(document.activeElement).not.toBe(
    page.getByRole('heading', { name: 'Fallback' }).element()
  );
});
