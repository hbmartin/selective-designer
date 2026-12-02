import { QueryClient } from '@tanstack/react-query';
import { okValue } from '@tests/support/result';
import { expect, it, onTestFinished, vi } from 'vitest';

import { toDesignId, toImageId, toScopeKey } from '@/modules/kernel';
import type { Draft } from '@/modules/rendering';
import type { RenderingQueryFacade } from '@/modules/rendering/presentation/queries';

it('starts an independent draft read after the query module reloads', async () => {
  const input = {
    scopeKey: okValue(toScopeKey('owner')),
    imageId: okValue(toImageId('image')),
  };
  const draft: Draft = {
    designId: okValue(toDesignId('design')),
    renderSourceImageId: input.imageId,
    revision: 1,
    editSet: { edits: [], prompt: '' },
    updatedAt: new Date('2026-11-01T00:00:00Z'),
  };
  const reading = Promise.withResolvers<Draft>();
  onTestFinished(() => reading.resolve(draft));
  const latest = { ...draft, revision: 2 };
  const facade = {
    renderDraftGet: vi
      .fn()
      .mockReturnValueOnce(reading.promise)
      .mockResolvedValueOnce(latest),
    renderSourceGet: vi.fn(),
    renderDraftSave: vi.fn(),
    renderDraftFromOriginal: vi.fn(),
    renderPlanPreview: vi.fn(),
    renderSubmit: vi.fn(),
    renderSubmitBatch: vi.fn(),
    rendersGet: vi.fn(),
    renderGet: vi.fn(),
    renderResultNameScheme: vi.fn(),
    renderResultPrefer: vi.fn(),
    renderResultRetry: vi.fn(),
    renderScorecardGet: vi.fn(),
  } satisfies RenderingQueryFacade;
  const client = new QueryClient();
  const firstModule = await import('@/modules/rendering/presentation/queries');
  const firstOptions = firstModule
    .createRenderingQueries(facade)
    .draftReload(input);
  const first = client.fetchQuery(firstOptions);

  vi.resetModules();
  const nextModule = await import('@/modules/rendering/presentation/queries');
  expect(nextModule.createRenderingQueries).not.toBe(
    firstModule.createRenderingQueries
  );
  const nextOptions = nextModule
    .createRenderingQueries(facade)
    .draftReload(input);
  expect(nextOptions.queryKey).not.toEqual(firstOptions.queryKey);
  expect(nextOptions.meta).toEqual(firstOptions.meta);
  await expect(client.fetchQuery(nextOptions)).resolves.toEqual(latest);
  expect(facade.renderDraftGet).toHaveBeenCalledTimes(2);

  reading.resolve(draft);
  await expect(first).resolves.toEqual(draft);
});
