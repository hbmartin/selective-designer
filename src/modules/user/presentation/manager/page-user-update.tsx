import { getUiState } from '@bearstudio/ui-state';
import { useStore } from '@tanstack/react-form';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { AlertCircleIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { match, P } from 'ts-pattern';

import { useNavigateBack } from '@/platform/hooks/use-navigate-back';

import { BackButton } from '@/platform/components/back-button';
import { PageError } from '@/platform/components/errors/page-error';
import { Form, useAppForm } from '@/platform/components/form';
import {
  ManagerPageLayout as PageLayout,
  ManagerPageLayoutContent as PageLayoutContent,
  ManagerPageLayoutTopBar as PageLayoutTopBar,
  ManagerPageLayoutTopBarTitle as PageLayoutTopBarTitle,
} from '@/platform/components/page-layout';
import { PreventNavigation } from '@/platform/components/prevent-navigation';
import { Card, CardContent } from '@/platform/components/ui/card';
import { Skeleton } from '@/platform/components/ui/skeleton';
import { Spinner } from '@/platform/components/ui/spinner';

import {
  authQueries,
  useAuthSession,
  useCurrentScopeKey,
} from '@/modules/auth/client';
import { isServerFnError } from '@/modules/kernel/client';
import type { UserId } from '@/modules/kernel/domain/ids';
import { userQueries } from '@/modules/user/client';

import {
  FormUser,
  formUserDefaultValues,
  formUserValidators,
} from './form-user';
import { useReauthPrompt } from './use-reauth-prompt';
import type { User } from '../../domain/user';

const isNotFoundError = (error: unknown) =>
  isServerFnError(error) && error.code === 'NOT_FOUND';

/**
 * Loads the user, then shows the form. The form is mounted only once the user
 * is known: mounted earlier it showed (and could submit) empty fields while
 * loading, and stayed on screen for a user that does not exist.
 */
export const PageUserUpdate = (props: { userId: UserId }) => {
  const scopeKey = useCurrentScopeKey();
  const userQuery = useQuery(
    userQueries.getById({ id: props.userId, scopeKey })
  );

  const ui = getUiState((set) =>
    match(userQuery)
      // Loaded data wins over a later failed refetch: an edit in progress must
      // not be thrown away because a background refresh failed.
      .with({ data: P.nonNullable.select() }, (user) =>
        set('default', { user })
      )
      .with({ status: 'pending' }, () => set('pending'))
      .with({ status: 'error', error: P.when(isNotFoundError) }, () =>
        set('not-found')
      )
      .with({ status: 'error' }, () => set('error'))
      .otherwise(() => set('pending'))
  );

  return ui
    .match('default', ({ user }) => (
      <UserUpdateForm userId={props.userId} user={user} />
    ))
    .match(['pending', 'not-found', 'error'], () => (
      <PageLayout>
        <PageLayoutTopBar startActions={<BackButton />}>
          <PageLayoutTopBarTitle>
            {ui
              .match('pending', () => <Skeleton className="h-4 w-48" />)
              .match(['not-found', 'error'], () => (
                <AlertCircleIcon className="size-4 text-muted-foreground" />
              ))
              .nonExhaustive()}
          </PageLayoutTopBarTitle>
        </PageLayoutTopBar>
        <PageLayoutContent>
          {ui
            .match('pending', () => <Spinner full />)
            .match('not-found', () => <PageError type="404" />)
            .match('error', () => <PageError type="unknown-server-error" />)
            .nonExhaustive()}
        </PageLayoutContent>
      </PageLayout>
    ))
    .exhaustive();
};

const UserUpdateForm = (props: {
  userId: UserId;
  user: Pick<User, 'name' | 'email' | 'role'>;
}) => {
  const { t } = useTranslation(['user']);
  const { navigateBack } = useNavigateBack();
  const session = useAuthSession();
  const queryClient = useQueryClient();
  const router = useRouter();
  const scopeKey = useCurrentScopeKey();
  const promptReauth = useReauthPrompt();
  const { userId, user } = props;
  const userDetailQuery = userQueries.getById({ id: userId, scopeKey });
  const userUpdate = useMutation({
    ...userQueries.updateById(),
    onSuccess: async (data) => {
      queryClient.setQueryData(userDetailQuery.queryKey, data);

      // Update session if user is the connected user
      if (data.id === session.data?.user.id) {
        await session.refetch();
        await queryClient.invalidateQueries({
          queryKey: authQueries.currentSession().queryKey,
        });
        await router.invalidate();
      }

      await Promise.all([
        // Invalidate User
        queryClient.invalidateQueries({
          queryKey: userDetailQuery.queryKey,
        }),
        // Invalidate Users list
        queryClient.invalidateQueries({
          queryKey: userQueries.getAll(scopeKey),
          type: 'all',
        }),
      ]);

      // Redirect
      navigateBack({ ignoreBlocker: true });
    },
    onError: (error) => {
      if (promptReauth(error)) return;

      if (
        isServerFnError(error) &&
        error.code === 'CONFLICT' &&
        Array.isArray(error.data?.target) &&
        error.data.target.includes('email')
      ) {
        form.setFieldMeta('email', (prev) => ({
          ...prev,
          errorMap: { onSubmit: t('user:manager.form.emailAlreadyExist') },
        }));
        return;
      }

      toast.error(t('user:manager.update.updateError'));
    },
  });

  const form = useAppForm({
    defaultValues: formUserDefaultValues({
      name: user.name ?? '',
      email: user.email,
      role: user.role ?? 'user',
    }),
    validators: formUserValidators,
    onSubmit: async ({ value }) => {
      await userUpdate.mutateAsync({ id: userId, ...value });
    },
  });

  const isDirty = useStore(form.store, (s) => s.isDirty);

  return (
    <>
      <PreventNavigation shouldBlock={isDirty} />
      <Form form={form} data-testid="manager-user-update-form">
        <PageLayout>
          <PageLayoutTopBar
            startActions={<BackButton />}
            endActions={
              <form.SubmitButton size="sm" className="min-w-20">
                {t('user:manager.update.updateButton.label')}
              </form.SubmitButton>
            }
          >
            <PageLayoutTopBarTitle>
              {user.name || user.email}
            </PageLayoutTopBarTitle>
          </PageLayoutTopBar>
          <PageLayoutContent>
            <Card>
              <CardContent>
                <FormUser form={form} userId={userId} />
              </CardContent>
            </Card>
          </PageLayoutContent>
        </PageLayout>
      </Form>
    </>
  );
};
