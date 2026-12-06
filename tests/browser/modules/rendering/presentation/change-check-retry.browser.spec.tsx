import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';

import rendering from '@/app/i18n/en/rendering.json';
import { expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import {
  toDesignId,
  toImageId,
  toRenderId,
  toRenderResultId,
  toScopeKey,
} from '@/modules/kernel';
import { ServerFnError } from '@/modules/kernel/transport/tanstack/server-fn-error';
import type { RenderView } from '@/modules/rendering/application/use-cases/renders';
import { RenderResults } from '@/modules/rendering/presentation/review/render-results';
import { renderingQueries } from '@/modules/rendering/presentation/wired-queries';
import { unwrapParseResult } from '@/modules/kernel/testing';
import { runChangeCheck } from '@/modules/rendering/presentation/review/change-check';
import {
  changeCheckQueryKey,
  useChangeCheck,
} from '@/modules/rendering/presentation/review/use-change-check';

vi.mock('@/modules/auth/client', () => ({
  useCurrentScopeKey: () => 'test-scope',
}));
vi.mock('@/modules/rendering/presentation/review/change-check', () => ({
  runChangeCheck: vi.fn(),
}));

const renderId = unwrapParseResult(toRenderId('render'));
const scope = unwrapParseResult(toScopeKey('test-scope'));
const resultId = 'result';

const Check = ({ sourceUrl }: { sourceUrl: string }) => {
  const { data } = useChangeCheck({
    renderId,
    resultId,
    sourceUrl,
    resultUrl: 'https://example.test/result',
    maskUrl: 'https://example.test/mask',
    framingChanged: false,
  });
  return <output>{data?.status}</output>;
};

it('retries a transient failure on fresh URLs and then reuses the successful result', async () => {
  const checker = vi.mocked(runChangeCheck);
  checker.mockResolvedValueOnce({
    status: 'unavailable',
    reason: 'image_unreadable',
  });
  checker.mockResolvedValueOnce({
    status: 'ready',
    warning: false,
    percent: 0,
    heatmapUrl: 'data:,',
  });
  const client = new QueryClient();
  const subject = (version: number) => (
    <QueryClientProvider client={client}>
      <Check sourceUrl={`https://example.test/source?version=${version}`} />
    </QueryClientProvider>
  );
  const screen = await render(subject(1));
  await expect.element(screen.getByText('unavailable')).toBeVisible();
  await screen.rerender(subject(2));
  await expect.element(screen.getByText('ready')).toBeVisible();
  await screen.rerender(subject(3));
  await expect.element(screen.getByText('ready')).toBeVisible();
  expect(checker).toHaveBeenCalledTimes(2);
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey)
  ).toEqual([changeCheckQueryKey(scope, resultId)]);
});

it('keeps loaded results and Retry visible when the signed-URL refresh fails', async () => {
  const imageId = unwrapParseResult(toImageId('image'));
  const resultId = unwrapParseResult(toRenderResultId('result'));
  const view: RenderView = {
    id: renderId,
    designId: unwrapParseResult(toDesignId('design')),
    renderSourceImageId: imageId,
    batchId: null,
    batchOptionItemId: null,
    recipe: {
      renderSourceImageId: imageId,
      source: { workingKey: 'working.png', width: 32, height: 32 },
      edits: [],
      prompt: '',
      editMaskKey: null,
    },
    preferredResultId: null,
    createdAt: new Date(),
    sourceUrl: 'data:,old',
    sourceSize: { width: 32, height: 32 },
    editMaskUrl: null,
    results: [
      {
        id: resultId,
        renderId,
        modelId: 'flux-3-image',
        status: 'succeeded',
        skipReason: null,
        attempt: 1,
        attemptStartedAt: new Date(),
        modelVersion: null,
        settings: {},
        prompt: null,
        outputImageId: imageId,
        framingChanged: false,
        costUsdMicros: null,
        costSource: null,
        schemeName: null,
        submittedAt: null,
        completedAt: new Date(),
        retryable: false,
        failure: { type: 'none' },
        outputUrl: 'data:,output',
        outputSize: { width: 32, height: 32 },
      },
    ],
  };
  const fresh = { ...view, sourceUrl: 'data:,fresh' };
  const canonical = renderingQueries.render({ scopeKey: scope, renderId });
  const queryFn = vi
    .fn()
    .mockRejectedValueOnce(new Error('Temporary metadata failure'))
    .mockResolvedValueOnce(fresh);
  const options = vi
    .spyOn(renderingQueries, 'render')
    .mockReturnValue({ ...canonical, queryFn });
  const checker = vi.mocked(runChangeCheck);
  checker.mockReset();
  checker.mockResolvedValue({
    status: 'unavailable',
    reason: 'image_unreadable',
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(canonical.queryKey, view);
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { rendering } } });
  try {
    const screen = await render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <RenderResults
            renderId={renderId}
            baseImageId={imageId}
            resultActions={() => <button>Compare result</button>}
          />
        </QueryClientProvider>
      </I18nextProvider>
    );
    const retry = screen.getByRole('button', { name: 'Retry change check' });
    await retry.click();
    await expect
      .element(screen.getByRole('status'))
      .toHaveTextContent('Couldn’t refresh the images. Try again.');
    await expect
      .element(screen.getByRole('button', { name: 'Compare result' }))
      .toBeVisible();
    await expect.element(screen.getByTestId('result-card')).toBeVisible();
    await expect.element(retry).toBeEnabled();

    checker.mockResolvedValue({
      status: 'ready',
      warning: false,
      percent: 0,
      heatmapUrl: 'data:,',
    });
    await retry.click();
    await expect
      .element(screen.getByTestId('change-check'))
      .toHaveAttribute('data-status', 'ok');
    expect(checker).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceUrl: fresh.sourceUrl })
    );
    await expect.element(screen.getByRole('status')).not.toBeInTheDocument();

    queryFn.mockRejectedValueOnce(new ServerFnError('NOT_FOUND'));
    await client.refetchQueries({ queryKey: canonical.queryKey, exact: true });
    await expect
      .element(screen.getByTestId('result-card'))
      .not.toBeInTheDocument();
  } finally {
    options.mockRestore();
  }
});
