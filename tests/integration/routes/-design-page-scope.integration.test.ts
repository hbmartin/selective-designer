import { QueryClient } from '@tanstack/react-query';
import { isNotFound } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  designGetById: vi.fn(),
  renderGet: vi.fn(),
  renderSourceGet: vi.fn(),
  envClient: {
    VITE_BASE_URL: 'http://localhost:3000',
    VITE_VISUAL_TEST: false,
  },
}));

vi.mock('@/platform/env/client', () => ({
  envClient: mocks.envClient,
}));

vi.mock('@/platform/env/config', () => ({
  envClient: mocks.envClient,
  getBaseUrl: () => mocks.envClient.VITE_BASE_URL,
  isDevEnvironment: () => false,
}));

vi.mock('@/modules/auth/client', () => ({
  WithPermissions: ({ children }: { children: ReactNode }) => children,
  checkRolePermission: () => true,
  useAuthSession: () => ({ data: null, refetch: vi.fn() }),
  useCurrentScopeKey: () => 'test-scope',
}));

vi.mock('@/modules/rendering/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/rendering/server')>()),
  renderGet: mocks.renderGet,
  renderSourceGet: mocks.renderSourceGet,
}));

vi.mock('@/modules/design/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/design/server')>()),
  designGetById: mocks.designGetById,
}));

import { Route as CompareRoute } from '@/routes/app/designs/$designId/compare';
import { Route as RenderRoute } from '@/routes/app/designs/$designId/renders/$renderId';

const routeOptions = (route: unknown) => (route as ExplicitAny).options;

const makeContext = () => ({
  queryClient: new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  scopeKey: 'user:owner-1:user',
});

const thrownBy = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const source = (imageId: string, designId: string) => ({
  imageId,
  designId,
  url: `https://storage.test/${imageId}.png`,
  width: 40,
  height: 20,
});

/**
 * The design id in the URL is only a label unless the loader checks it. The
 * server already limits every image and render to its owner; these pages must
 * also refuse to show one design's images under another design's address.
 */
describe('design pages only show their own design’s images', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.designGetById.mockResolvedValue({ id: 'design-1' });
  });

  describe('compare', () => {
    const load = (designId: string) =>
      routeOptions(CompareRoute).loader({
        context: makeContext(),
        params: { designId },
        deps: { a: 'image-a', b: 'image-b' },
      });

    it('loads when both images belong to the design', async () => {
      mocks.renderSourceGet.mockImplementation(
        async ({ data }: { data: { imageId: string } }) =>
          source(data.imageId, 'design-1')
      );

      expect(await thrownBy(() => load('design-1'))).toBeUndefined();
      expect(mocks.renderSourceGet).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['the first image', { 'image-a': 'design-2', 'image-b': 'design-1' }],
      ['the second image', { 'image-a': 'design-1', 'image-b': 'design-2' }],
      ['both images', { 'image-a': 'design-2', 'image-b': 'design-2' }],
    ])('is not found when %s belongs to another design', async (_, owners) => {
      mocks.renderSourceGet.mockImplementation(
        async ({ data }: { data: { imageId: keyof typeof owners } }) =>
          source(data.imageId, owners[data.imageId])
      );

      expect(isNotFound(await thrownBy(() => load('design-1')))).toBe(true);
    });
  });

  describe('render results', () => {
    const load = (designId: string) =>
      routeOptions(RenderRoute).loader({
        context: makeContext(),
        params: { designId, renderId: 'render-1' },
      });

    it('loads a render of the design', async () => {
      mocks.renderGet.mockResolvedValue({
        id: 'render-1',
        designId: 'design-1',
      });

      expect(await thrownBy(() => load('design-1'))).toBeUndefined();
    });

    it('is not found for a render of another design', async () => {
      mocks.renderGet.mockResolvedValue({
        id: 'render-1',
        designId: 'design-2',
      });

      expect(isNotFound(await thrownBy(() => load('design-1')))).toBe(true);
    });
  });
});
