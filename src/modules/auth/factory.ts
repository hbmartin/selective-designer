import { checkPermission } from './application/use-cases/check-permission';
import { getCurrentSession } from './application/use-cases/get-current-session';
import { listUserSessions } from './application/use-cases/list-user-sessions';
import { removeUser } from './application/use-cases/remove-user';
import { revokeUserSession } from './application/use-cases/revoke-user-session';
import { revokeUserSessions } from './application/use-cases/revoke-user-sessions';
import type { AuthUseCaseDeps } from './application/use-cases/types';

export function createAuthUseCases(deps: AuthUseCaseDeps) {
  return {
    getCurrentSession: (input: Parameters<typeof getCurrentSession>[1]) =>
      getCurrentSession(deps, input),
    checkPermission: (input: Parameters<typeof checkPermission>[1]) =>
      checkPermission(deps, input),
    removeUser: (input: Parameters<typeof removeUser>[1]) =>
      removeUser(deps, input),
    listUserSessions: (input: Parameters<typeof listUserSessions>[1]) =>
      listUserSessions(deps, input),
    revokeUserSessions: (input: Parameters<typeof revokeUserSessions>[1]) =>
      revokeUserSessions(deps, input),
    revokeUserSession: (input: Parameters<typeof revokeUserSession>[1]) =>
      revokeUserSession(deps, input),
  };
}

export type AuthUseCases = ReturnType<typeof createAuthUseCases>;
