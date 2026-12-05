import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { page } from '@tests/utils';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import {
  toScopeKey,
  toUserId,
  unwrapParseResult,
} from '@/modules/kernel/testing';
import { UserSessionsRegion } from '@/modules/user/presentation/manager/page-user-sessions';

const sessionsQueryFn = vi.hoisted(() => vi.fn());
const revokeAllFn = vi.hoisted(() => vi.fn());

// The signed-in manager is someone other than the user being viewed and may
// revoke sessions.
vi.mock('@/modules/auth/client', () => ({
  isReauthRequiredError: () => false,
  useAuthSession: () => ({ data: { user: { id: 'manager-1' } } }),
  useCurrentScopeKey: () => 'user:manager-1:role:admin',
  WithPermissions: (props: { children: ReactNode }) => props.children,
}));

vi.mock('@/modules/user/presentation/manager/use-reauth-prompt', () => ({
  useReauthPrompt: () => () => false,
}));

vi.mock('@/modules/user/client', () => ({
  userQueries: {
    getUserSessions: (scopeKey: string) => ['test-user-sessions', scopeKey],
    revokeUserSessions: () => ({
      mutationKey: ['test-revoke-user-sessions'],
      mutationFn: revokeAllFn,
    }),
    revokeUserSession: () => ({
      mutationKey: ['test-revoke-user-session'],
      mutationFn: vi.fn(),
    }),
    getUserSessionsInfinite: (input: {
      scopeKey: string;
      userId: string;
      limit: number;
    }) => ({
      queryKey: ['test-user-sessions', input] as const,
      queryFn: sessionsQueryFn,
      initialPageParam: undefined,
      getNextPageParam: (page: { nextCursor?: string }) => page.nextCursor,
    }),
  },
}));

const scopeKey = unwrapParseResult(toScopeKey('user:user-1:role:user'));
const userId = unwrapParseResult(toUserId('user-1'));
const emptySessions = { items: [], nextCursor: undefined, total: 0 };

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

beforeEach(() => {
  sessionsQueryFn.mockReset();
  revokeAllFn.mockReset();
});

// The list hides sessions that can no longer be used, so an empty list does
// not prove there is nothing left to end.
test('a manager can revoke all sessions even when none are listed', async () => {
  sessionsQueryFn.mockResolvedValue(emptySessions);
  revokeAllFn.mockResolvedValue(undefined);

  render(
    <QueryClientProvider client={createQueryClient()}>
      <UserSessionsRegion scopeKey={scopeKey} userId={userId} />
    </QueryClientProvider>
  );

  await expect.element(page.getByText('No user sessions')).toBeInTheDocument();
  const revokeAll = page.getByRole('button', { name: 'Revoke all' });
  await expect.element(revokeAll).toBeEnabled();

  (revokeAll.element() as HTMLElement).click();

  await vi.waitFor(() => expect(revokeAllFn).toHaveBeenCalledOnce());
  expect(revokeAllFn.mock.calls[0]?.[0]).toEqual({ id: userId });
});

test('sessions suspend behind a layout-matched section skeleton', async () => {
  let resolveSessions!: (sessions: typeof emptySessions) => void;
  sessionsQueryFn.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveSessions = resolve;
    })
  );

  render(
    <QueryClientProvider client={createQueryClient()}>
      <UserSessionsRegion scopeKey={scopeKey} userId={userId} />
    </QueryClientProvider>
  );

  await expect.element(page.getByText('User Sessions')).toBeInTheDocument();
  expect(document.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(6);

  resolveSessions(emptySessions);
  await expect.element(page.getByText('No user sessions')).toBeInTheDocument();
});

test('sessions errors stay section-local and retry through the query boundary', async () => {
  const consoleError = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);
  sessionsQueryFn
    .mockRejectedValueOnce(new Error('sessions unavailable'))
    .mockResolvedValueOnce(emptySessions);

  render(
    <QueryClientProvider client={createQueryClient()}>
      <UserSessionsRegion scopeKey={scopeKey} userId={userId} />
    </QueryClientProvider>
  );

  await expect
    .element(page.getByText('Something went wrong'))
    .toBeInTheDocument();
  (
    page.getByRole('button', { name: 'Retry' }).element() as HTMLElement
  ).click();

  await expect.element(page.getByText('No user sessions')).toBeInTheDocument();
  expect(sessionsQueryFn).toHaveBeenCalledTimes(2);
  consoleError.mockRestore();
});
