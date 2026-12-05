import type { ApplicationResult } from '@/modules/kernel/application/result';
import type { SessionId, UserId } from '@/modules/kernel/domain/ids';

export type UserAdminRemoveOutcome = { type: 'auth_user_removed' };

export type UserAdminRevokeSessionsOutcome = {
  type: 'auth_user_sessions_revoked';
};

export type UserAdminRevokeSessionOutcome =
  | { type: 'auth_user_session_revoked' }
  | { type: 'auth_user_session_not_found' };

/** One sign-in of a user on one browser. Never carries the session token. */
export type UserAdminSession = {
  id: SessionId;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
};

export type UserAdminListSessionsOutcome = {
  type: 'auth_user_sessions_listed';
  /** Sessions that can still be used, newest first. */
  sessions: UserAdminSession[];
};

export interface UserAdminGateway {
  removeUser(input: {
    userId: UserId;
    headers: Headers;
  }): Promise<ApplicationResult<UserAdminRemoveOutcome>>;
  listUserSessions(input: {
    userId: UserId;
    headers: Headers;
  }): Promise<ApplicationResult<UserAdminListSessionsOutcome>>;
  revokeUserSessions(input: {
    userId: UserId;
    headers: Headers;
  }): Promise<ApplicationResult<UserAdminRevokeSessionsOutcome>>;
  revokeUserSession(input: {
    userId: UserId;
    sessionId: SessionId;
    headers: Headers;
  }): Promise<ApplicationResult<UserAdminRevokeSessionOutcome>>;
}
