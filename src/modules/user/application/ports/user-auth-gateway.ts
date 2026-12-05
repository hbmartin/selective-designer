import type { ApplicationResult } from '@/modules/kernel/application/result';
import type { SessionId, UserId } from '@/modules/kernel/domain/ids';

import type { UserSession } from '../../domain/user';

export type UserAuthRemoveOutcome = { type: 'user_auth_removed' };

export type UserAuthListSessionsOutcome = {
  type: 'user_auth_sessions_listed';
  /** Sessions that can still be used, newest first. */
  sessions: UserSession[];
};

export type UserAuthRevokeSessionsOutcome = {
  type: 'user_auth_sessions_revoked';
};

export type UserAuthRevokeSessionOutcome =
  | { type: 'user_auth_session_revoked' }
  | { type: 'user_auth_session_not_found' };

export interface UserAuthGateway {
  removeUser(userId: UserId): Promise<ApplicationResult<UserAuthRemoveOutcome>>;
  listUserSessions(
    userId: UserId
  ): Promise<ApplicationResult<UserAuthListSessionsOutcome>>;
  revokeUserSessions(
    userId: UserId
  ): Promise<ApplicationResult<UserAuthRevokeSessionsOutcome>>;
  revokeUserSession(input: {
    userId: UserId;
    sessionId: SessionId;
  }): Promise<ApplicationResult<UserAuthRevokeSessionOutcome>>;
}
