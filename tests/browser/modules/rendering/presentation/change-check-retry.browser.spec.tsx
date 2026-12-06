import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { toRenderId, toScopeKey } from '@/modules/kernel';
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
