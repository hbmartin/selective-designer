import { Result } from '@bloodyowl/boxed';

import type { SessionId, UserId } from '@/modules/kernel/domain/ids';

import type {
  UserResult,
  UserSessionsListOutcome,
  UserUseCaseDeps,
} from './types';
import { pageUserSessions } from '../../domain/user';

export type ListUserSessionsInput = {
  currentUserId: UserId;
  userId: UserId;
  cursor?: SessionId;
  limit: number;
};

export async function listUserSessions(
  deps: UserUseCaseDeps,
  input: ListUserSessionsInput
): Promise<UserResult<UserSessionsListOutcome>> {
  const allowed = await deps.permissionChecker.hasPermission(
    input.currentUserId,
    { session: ['list'] }
  );
  if (allowed.isError()) return Result.Error(allowed.getError());
  if (allowed.get().type === 'permission_denied') {
    return Result.Ok({ type: 'user_forbidden' });
  }

  deps.logger.info({
    event: 'user.sessions.list',
    details: {
      userId: input.userId,
    },
  });
  // Sessions live only in the session store, which has no paged query, and a
  // user has a handful of them: read them all and page here.
  const result = await deps.userAuthGateway.listUserSessions(input.userId);
  if (result.isError()) return Result.Error(result.getError());
  return Result.Ok({
    type: 'user_sessions_listed',
    page: pageUserSessions(result.get().sessions, {
      cursor: input.cursor,
      limit: input.limit,
    }),
  });
}
