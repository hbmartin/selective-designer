import { page } from '@tests/utils';
import {
  type ReactElement,
  type RefCallback,
  Suspense,
  use,
  useCallback,
  useRef,
} from 'react';
import { createPortal } from 'react-dom';
import { expect, it, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import {
  holdFocusThroughClose,
  neighboursInFocusOrder,
  trackFocusThroughPortals,
  useFocusAfterRemoval,
} from '@/platform/hooks/use-focus-after-removal';

const Wait = (props: { promise: Promise<void> }) => {
  use(props.promise);
  return null;
};

const Owner = (props: { buttons: string[]; pending?: Promise<void> }) => {
  const fallback = useRef<HTMLHeadingElement>(null);
  const buttonRef = useFocusAfterRemoval<HTMLButtonElement>(fallback);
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

type Entry = {
  name: string;
  /** Changing the key renders the entry again as a new element. */
  key?: string;
  disabled?: boolean;
  /** Renders a portaled popup from the entry, like a dialog it opened. */
  popup?: boolean;
  untracked?: boolean;
};

const Item = (props: {
  entry: Entry;
  itemRef: RefCallback<HTMLLIElement>;
  trackPortals?: boolean;
}) => {
  const { name, disabled, popup, untracked } = props.entry;
  return (
    <li
      ref={untracked ? undefined : props.itemRef}
      {...(!untracked && props.trackPortals && trackFocusThroughPortals)}
      data-name={name}
    >
      <button type="button" disabled={disabled}>
        {name}
      </button>
      {popup &&
        createPortal(<input aria-label={`${name} field`} />, document.body)}
    </li>
  );
};

const firstButton = (element: Element) => element.querySelector('button');

const ListOwner = (props: {
  entries: readonly Entry[];
  enabled?: boolean;
  trackPortals?: boolean;
  withReplacement?: boolean;
}) => {
  const fallback = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const findTargets = useCallback(
    (removed: HTMLLIElement) =>
      neighboursInFocusOrder(
        [...(list.current?.querySelectorAll('li') ?? [])],
        removed
      )
        .map(firstButton)
        .filter((control) => control !== null),
    []
  );
  const findReplacement = (removed: HTMLLIElement) => {
    const entries = [...(list.current?.querySelectorAll('li') ?? [])];
    const entry = entries.find(
      (item) => item.dataset.name === removed.dataset.name
    );
    return entry && firstButton(entry);
  };
  const itemRef = useFocusAfterRemoval<HTMLLIElement>(fallback, {
    enabled: props.enabled,
    findTargets,
    findReplacement: props.withReplacement ? findReplacement : undefined,
  });
  return (
    <section>
      <h2 ref={fallback} tabIndex={-1}>
        Fallback
      </h2>
      <ul ref={list}>
        {props.entries.map((entry) => (
          <Item
            key={entry.key ?? entry.name}
            entry={entry}
            itemRef={itemRef}
            trackPortals={props.trackPortals}
          />
        ))}
      </ul>
    </section>
  );
};

const button = (name: string) => page.getByRole('button', { name });
const removeAlpha = async (
  view: Awaited<ReturnType<typeof render>>,
  next: ReactElement
) => {
  await view.rerender(next);
  await expect.element(button('Alpha')).not.toBeInTheDocument();
};

it('recovers focus held by a descendant of the removed element', async () => {
  const view = await render(
    <ListOwner entries={[{ name: 'Alpha' }, { name: 'Beta' }]} />
  );
  focus('Alpha');

  await removeAlpha(view, <ListOwner entries={[{ name: 'Beta' }]} />);

  await expect.element(button('Beta')).toHaveFocus();
});

it('skips a candidate removed in the same commit', async () => {
  const view = await render(
    <ListOwner
      entries={[{ name: 'Alpha' }, { name: 'Beta' }, { name: 'Gamma' }]}
    />
  );
  focus('Alpha');

  await removeAlpha(view, <ListOwner entries={[{ name: 'Gamma' }]} />);

  await expect.element(button('Gamma')).toHaveFocus();
});

it('skips a candidate that cannot take focus', async () => {
  const entries = [
    { name: 'Alpha' },
    { name: 'Beta', disabled: true },
    { name: 'Gamma' },
  ];
  const view = await render(<ListOwner entries={entries} />);
  focus('Alpha');

  await removeAlpha(view, <ListOwner entries={entries.slice(1)} />);

  await expect.element(button('Gamma')).toHaveFocus();
});

it('prefers the replacement found after the commit over the candidates', async () => {
  const view = await render(
    <ListOwner
      withReplacement
      entries={[{ name: 'Alpha' }, { name: 'Beta' }]}
    />
  );
  const original = button('Alpha').element();
  focus('Alpha');

  await view.rerender(
    <ListOwner
      withReplacement
      entries={[{ name: 'Beta' }, { name: 'Alpha', key: 'Alpha again' }]}
    />
  );

  expect(original.isConnected).toBe(false);
  await expect.element(button('Alpha')).toHaveFocus();
});

it('leaves focus alone while disabled', async () => {
  const view = await render(
    <ListOwner
      enabled={false}
      entries={[{ name: 'Alpha' }, { name: 'Beta' }]}
    />
  );
  focus('Alpha');

  await removeAlpha(
    view,
    <ListOwner enabled={false} entries={[{ name: 'Beta' }]} />
  );

  expect(document.activeElement).toBe(document.body);
});

it('recovers focus from content the removed element portals elsewhere', async () => {
  const view = await render(
    <ListOwner
      trackPortals
      entries={[{ name: 'Alpha', popup: true }, { name: 'Beta' }]}
    />
  );
  const field = page.getByRole('textbox', { name: 'Alpha field' });
  (field.element() as HTMLInputElement).focus();
  await expect.element(field).toHaveFocus();
  expect(
    button('Alpha').element().closest('li')?.contains(field.element())
  ).toBe(false);

  await removeAlpha(
    view,
    <ListOwner trackPortals entries={[{ name: 'Beta' }]} />
  );

  await expect.element(field).not.toBeInTheDocument();
  await expect.element(button('Beta')).toHaveFocus();
});

it('does not recover focus for a card whose focused portal closed earlier', async () => {
  const outside = { name: 'Outside', untracked: true };
  const view = await render(
    <ListOwner
      trackPortals
      entries={[{ name: 'Alpha', popup: true }, outside]}
    />
  );
  const field = page.getByRole('textbox', { name: 'Alpha field' });
  (field.element() as HTMLInputElement).focus();
  await expect.element(field).toHaveFocus();

  await view.rerender(
    <ListOwner trackPortals entries={[{ name: 'Alpha' }, outside]} />
  );
  await expect.element(field).not.toBeInTheDocument();
  focus('Outside');
  await expect.element(button('Outside')).toHaveFocus();

  // The card is removed first, while the unrelated button still has focus.
  await view.rerender(<ListOwner trackPortals entries={[]} />);

  expect(document.activeElement).toBe(document.body);
});

/** A popup like Base UI's, holding `markup` with its first element focused. */
const mountPopup = (markup: string, { open = true } = {}) => {
  const popup = document.createElement('div');
  popup.tabIndex = -1;
  if (open) popup.setAttribute('data-open', '');
  popup.innerHTML = markup;
  document.body.append(popup);
  onTestFinished(() => popup.remove());
  const field = popup.firstElementChild as HTMLElement;
  field.focus();
  expect(document.activeElement).toBe(field);
  return { popup, field };
};

/** Base UI tells WebKit from Blink by this CSS feature. */
const pretendWebKit = () => {
  const supports = vi.spyOn(CSS, 'supports').mockReturnValue(true);
  onTestFinished(() => supports.mockRestore());
};

it('leaves a focused field in a closing popup alone outside WebKit', () => {
  expect(CSS.supports('-webkit-backdrop-filter:none')).toBe(false);
  const { field } = mountPopup('<input aria-label="Name" />');

  holdFocusThroughClose(field.parentElement);

  expect(document.activeElement).toBe(field);
});

it.each([
  { kind: 'text input', markup: '<input aria-label="Name" />' },
  { kind: 'textarea', markup: '<textarea aria-label="Notes"></textarea>' },
  {
    kind: 'contenteditable element',
    markup: '<div contenteditable="true" aria-label="Notes"></div>',
  },
])('moves focus from a $kind to the closing popup on WebKit', ({ markup }) => {
  pretendWebKit();
  const { popup } = mountPopup(markup);

  holdFocusThroughClose(popup);

  expect(document.activeElement).toBe(popup);
});

it('leaves a focused button in a closing popup alone on WebKit', () => {
  pretendWebKit();
  const { field } = mountPopup('<button type="button">Save</button>');

  holdFocusThroughClose(field.parentElement);

  expect(document.activeElement).toBe(field);
});

it('leaves a popup that is no longer open alone on WebKit', () => {
  pretendWebKit();
  const { field } = mountPopup('<input aria-label="Name" />', {
    open: false,
  });

  holdFocusThroughClose(field.parentElement);

  expect(document.activeElement).toBe(field);
});
