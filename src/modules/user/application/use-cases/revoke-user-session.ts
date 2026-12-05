import { Result } from '@bloodyowl/boxed';
import { match, P } from 'ts-pattern';

import type { SessionId, UserId } from '@/modules/kernel/domain/ids';

import type {
  UserResult,
  UserRevokeSessionOutcome,
  UserUseCaseDeps,
} from './types';

export type RevokeUserSessionInput = {
  currentUserId: UserId;
  currentSessionId: SessionId;
  id: UserId;
  sessionId: SessionId;
};

export async function revokeUserSession(
  deps: UserUseCaseDeps,
  input: RevokeUserSessionInput
): Promise<UserResult<UserRevokeSessionOutcome>> {
  const allowed = await deps.permissionChecker.hasPermission(
    input.currentUserId,
    { session: ['revoke'] }
  );
  const permissionResult = match(allowed)
    .with(Result.P.Error(P.select()), (error) => Result.Error(error))
    .with(Result.P.Ok({ type: 'permission_denied' }), () =>
      Result.Ok({ type: 'user_forbidden' as const })
    )
    .with(Result.P.Ok({ type: 'permission_granted' }), () => undefined)
    .exhaustive();
  if (permissionResult !== undefined) return permissionResult;

  if (input.currentSessionId === input.sessionId) {
    return Result.Ok({ type: 'user_self' });
  }

  const result = await deps.userAuthGateway.revokeUserSession({
    userId: input.id,
    sessionId: input.sessionId,
  });
  if (result.isError()) return Result.Error(result.getError());
  if (result.get().type === 'user_auth_session_not_found') {
    return Result.Ok({ type: 'user_session_not_found' });
  }
  deps.logger.warn({
    details: {
      mode: 'single',
      targetUserId: input.id,
    },
    event: 'security.session_revoked',
  });
  return Result.Ok({ type: 'user_session_revoked' });
}
