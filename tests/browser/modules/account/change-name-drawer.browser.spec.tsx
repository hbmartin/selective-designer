import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { page, setupUser } from '@tests/utils';
import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { Sonner } from '@/platform/components/ui/sonner';

const mocks = vi.hoisted(() => ({
  sessionKey: ['auth-test', 'currentSession'] as const,
  updateInfo: vi.fn(),
}));

vi.mock('@/modules/auth/client', async () => {
  const { useQuery } = await import('@tanstack/react-query');
  return {
    authQueries: {
      currentSession: () => ({ queryKey: mocks.sessionKey }),
    },
    // Reads the same cache entry the drawer updates optimistically.
    useAuthSession: () =>
      useQuery({
        queryKey: mocks.sessionKey,
        queryFn: async () => ({ user: { id: 'user-1', name: 'Ada' } }),
      }),
  };
});

vi.mock('@/modules/account/client', () => ({
  accountQueries: {
    updateInfo: () => ({ mutationFn: mocks.updateInfo }),
  },
}));

import { ChangeNameDrawer } from '@/modules/account/presentation/change-name-drawer';

const openDrawer = async () => {
  const user = setupUser();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(mocks.sessionKey, {
    user: { id: 'user-1', name: 'Ada' },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ChangeNameDrawer>
        <button type="button">Change name</button>
      </ChangeNameDrawer>
      <Sonner />
    </QueryClientProvider>
  );
  await user.click(page.getByRole('button', { name: 'Change name' }));
  const input = page.getByRole('textbox');
  await expect.element(input).toHaveValue('Ada');
  return { user, input, queryClient };
};

beforeEach(() => {
  vi.clearAllMocks();
});

test('keeps what was typed when saving the name fails', async () => {
  // A real request takes time: the optimistic name is on screen before the
  // failure arrives and rolls it back.
  mocks.updateInfo.mockImplementation(
    () =>
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('offline')), 100)
      )
  );
  const { user, input, queryClient } = await openDrawer();

  await user.fill(input, 'Grace');
  await user.click(page.getByRole('button', { name: 'Update' }));

  await vi.waitFor(() => expect(mocks.updateInfo).toHaveBeenCalledOnce());
  // The optimistic name is rolled back to the saved one...
  await vi.waitFor(() =>
    expect(
      queryClient.getQueryData<{ user: { name: string } }>(mocks.sessionKey)
        ?.user.name
    ).toBe('Ada')
  );
  await expect
    .element(page.getByText('Failed to update your name'))
    .toBeInTheDocument();
  // Let the rolled-back name render before looking at the field.
  await new Promise((resolve) => setTimeout(resolve, 150));
  // ...but the drawer stays open with the user's text, ready to retry.
  await expect.element(input).toHaveValue('Grace');
});

test('closes after the name is saved', async () => {
  mocks.updateInfo.mockResolvedValue({ name: 'Grace' });
  const { user, input } = await openDrawer();

  await user.fill(input, 'Grace');
  await user.click(page.getByRole('button', { name: 'Update' }));

  await expect.element(input).not.toBeInTheDocument();
  expect(mocks.updateInfo).toHaveBeenCalledWith(
    { name: 'Grace' },
    expect.anything()
  );
});

test('starts from the saved name each time it is opened', async () => {
  const { user, input } = await openDrawer();

  await user.fill(input, 'Unsaved');
  await user.keyboard('{Escape}');
  await expect.element(input).not.toBeInTheDocument();

  // The page behind a closing drawer is briefly inert to real pointer input.
  (
    page.getByRole('button', { name: 'Change name' }).element() as HTMLElement
  ).click();
  await expect.element(page.getByRole('textbox')).toHaveValue('Ada');
});
