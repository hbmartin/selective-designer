import type { ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { formatRelativeDate } from '@/platform/lib/temporal/date-time';

import { timeDependentText } from '@/platform/components/time-dependent-text';

/** Render on the "server", wait until the text is out of date, then hydrate. */
const hydrateLater = async (view: () => ReactNode) => {
  const html = renderToString(view());
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const container = document.createElement('div');
  container.append(
    ...new DOMParser().parseFromString(html, 'text/html').body.childNodes
  );
  document.body.append(container);
  const recoverable = vi.fn();
  const root = hydrateRoot(container, view(), {
    onRecoverableError: recoverable,
  });
  // Hydration, and any recovery from a mismatch, happens asynchronously.
  await new Promise((resolve) => setTimeout(resolve, 200));
  return {
    html,
    container,
    recoverable,
    root,
    done: () => {
      root.unmount();
      container.remove();
    },
  };
};

test('a relative time rendered on the server hydrates without an error', async () => {
  const at = new Date(Date.now() - 10_000);
  const view = () => (
    <p {...timeDependentText}>
      Updated {formatRelativeDate(at, { locale: 'en' })}
    </p>
  );

  const hydrated = await hydrateLater(view);

  try {
    // The server's text is useful as it is: no placeholder, no flash.
    expect(hydrated.html).toContain('10 seconds ago');
    expect(hydrated.recoverable).not.toHaveBeenCalled();
    expect(hydrated.container.textContent).toMatch(/^Updated 1\d seconds ago$/);

    // The next render shows the current value.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    hydrated.root.render(view());
    await expect
      .poll(() => hydrated.container.textContent)
      .toMatch(/^Updated 1[2-9] seconds ago$/);
  } finally {
    hydrated.done();
  }
});

test('without it, the same text fails hydration', async () => {
  const at = new Date(Date.now() - 10_000);

  const hydrated = await hydrateLater(() => (
    <p>Updated {formatRelativeDate(at, { locale: 'en' })}</p>
  ));

  try {
    expect(hydrated.recoverable).toHaveBeenCalled();
  } finally {
    hydrated.done();
  }
});
