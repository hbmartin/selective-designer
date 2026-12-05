import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { page, setupUser } from '@tests/utils';
import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { Sonner } from '@/platform/components/ui/sonner';

import { toImageId, unwrapParseResult } from '@/modules/kernel/testing';

const mocks = vi.hoisted(() => ({
  regions: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  segment: vi.fn(),
}));

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => 'user:owner-1:user',
}));

vi.mock('@/modules/segmentation/presentation/wired-queries', () => ({
  segmentationQueries: {
    all: () => ['segmentation-test'] as const,
    regions: (input: { imageId: string }) => ({
      queryKey: ['segmentation-test', 'regions', input.imageId] as const,
      queryFn: mocks.regions,
    }),
    segment: () => ({ mutationFn: mocks.segment }),
    update: () => ({ mutationFn: mocks.update }),
    remove: () => ({ mutationFn: mocks.remove }),
  },
}));

import { RegionsView } from '@/modules/segmentation/presentation/regions-view';

/** A 1x1 white PNG: enough for a CSS mask and an <img>. */
const pixel =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP6DwABBAEAT6kR3wAAAABJRU5ErkJggg==';

const region = (id: string, label: string, isSuggestion = false) => ({
  id,
  label,
  source: 'click',
  isSuggestion,
  maskUrl: pixel,
  maskUrlExpiresAt: Date.now() + 60_000,
  box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
});

const view = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        })
      }
    >
      <RegionsView
        imageId={unwrapParseResult(toImageId('image-1'))}
        imageUrl={pixel}
        width={400}
        height={200}
      />
      <Sonner />
    </QueryClientProvider>
  );

const overlays = () =>
  document.querySelectorAll('[data-testid="regions-image"] > div[aria-hidden]')
    .length;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.regions.mockResolvedValue({
    regions: [
      region('r1', 'Front door'),
      region('r2', 'Window'),
      region('r3', 'Planter', true),
    ],
  });
});

test('shows one region while its chip is hovered, and every region with "Show all"', async () => {
  const user = setupUser();
  view();
  await expect.element(page.getByText('Front door')).toBeInTheDocument();

  // Nothing is tinted until asked for: many regions at once hide the image.
  expect(overlays()).toBe(0);

  await user.hover(page.getByText('Window'));
  await expect.poll(overlays).toBe(1);
  await user.unhover(page.getByText('Window'));
  await expect.poll(overlays).toBe(0);

  const showAll = page.getByRole('button', { name: 'Show all' });
  await user.click(showAll);
  await expect.element(showAll).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(overlays).toBe(3);

  await user.click(showAll);
  await expect.poll(overlays).toBe(0);
});

test('shows a region when one of its buttons has keyboard focus', async () => {
  view();
  await expect.element(page.getByText('Front door')).toBeInTheDocument();

  (
    page.getByRole('button', { name: 'Remove region' }).first().element() as
      | HTMLElement
      | undefined
  )?.focus();

  await expect.poll(overlays).toBe(1);
});

test('says so when a region cannot be removed', async () => {
  const user = setupUser();
  mocks.remove.mockRejectedValue(new Error('offline'));
  view();
  await expect.element(page.getByText('Front door')).toBeInTheDocument();

  await user.click(page.getByRole('button', { name: 'Remove region' }).first());

  await expect
    .element(page.getByText('Could not remove this region. Please try again.'))
    .toBeInTheDocument();
  expect(mocks.remove).toHaveBeenCalledWith(
    { regionId: 'r1' },
    expect.anything()
  );
});

test('says so when a suggested region cannot be kept', async () => {
  const user = setupUser();
  mocks.update.mockRejectedValue(new Error('offline'));
  view();
  await expect.element(page.getByText('Planter')).toBeInTheDocument();

  await user.click(page.getByRole('button', { name: 'Keep suggested region' }));

  await expect
    .element(page.getByText('Could not keep this region. Please try again.'))
    .toBeInTheDocument();
});
