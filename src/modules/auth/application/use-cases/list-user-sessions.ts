import type { UserId } from '@/modules/kernel/domain/ids';

import type {
  AuthListUserSessionsOutcome,
  AuthResult,
  AuthUseCaseDeps,
} from './types';

export async function listUserSessions(
  deps: AuthUseCaseDeps,
  input: {
    userId: UserId;
    headers: Headers;
  }
): Promise<AuthResult<AuthListUserSessionsOutcome>> {
  return deps.userAdminGateway.listUserSessions(input);
}
