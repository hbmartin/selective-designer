import { Result } from '@bloodyowl/boxed';
import { and, eq, or } from 'drizzle-orm';

import type { Clock } from '@/modules/kernel';
import { AppError } from '@/modules/kernel/domain/errors/app-error';
import { toSessionId } from '@/modules/kernel/domain/ids';
import { systemClock } from '@/modules/kernel/infrastructure/clock/system-clock';
import { getBetterAuthConfig } from '@/modules/kernel/infrastructure/config/auth';
import { getDefaultDbClient } from '@/modules/kernel/infrastructure/db/client';
import type { TelemetryAdapter } from '@/platform/telemetry';

import type { Auth } from './auth';
import { getDefaultAuth } from './auth';
import { authIdentity, user } from '../drizzle/schema';
import type {
  UserAdminGateway,
  UserAdminSession,
} from '../../application/ports/user-admin-gateway';
import { isSessionPastAbsoluteMax } from '../../domain/session-policy';

/**
 * A session as the provider returns it. Sessions live only in the session
 * store, where dates are kept as text, so every date may arrive as a string.
 */
type ProviderSession = {
  id?: unknown;
  token?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  expiresAt?: unknown;
  ipAddress?: unknown;
  userAgent?: unknown;
};

const toDate = (value: unknown): Date | undefined => {
  if (!(value instanceof Date) && typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const toOptionalText = (value: unknown) =>
  typeof value === 'string' && value.length > 0 ? value : null;

const invalidProviderSession = () =>
  new AppError({
    code: 'AUTH_PROVIDER_RESPONSE_INVALID',
    category: 'system',
    status: 500,
    message: 'Auth provider returned an invalid session',
  });

export const resolveBetterAuthProviderUserId = async (
  appUserId: string,
  database = getDefaultDbClient()
): Promise<string | undefined> => {
  const profiles = await database
    .select({
      id: user.id,
      linkedProviderId: authIdentity.providerUserId,
      linkedAppId: authIdentity.userId,
    })
    .from(user)
    .leftJoin(
      authIdentity,
      and(
        eq(authIdentity.provider, 'better-auth'),
        or(
          eq(authIdentity.userId, appUserId),
          eq(authIdentity.providerUserId, appUserId)
        )
      )
    )
    .where(eq(user.id, appUserId))
    .limit(2);
  const explicit = profiles.find(
    (profile) => profile.linkedAppId === appUserId
  );
  if (explicit) return explicit.linkedProviderId ?? undefined;
  const [profile] = profiles;
  return profile?.linkedAppId ? undefined : profile?.id;
};

export class UserAdminGatewayBetterAuth implements UserAdminGateway {
  constructor(
    private readonly auth: Auth = getDefaultAuth(),
    private readonly telemetry: Pick<TelemetryAdapter, 'startSpan'>,
    private readonly clock: Clock = systemClock,
    private readonly resolveProviderUserId = resolveBetterAuthProviderUserId
  ) {}

  /**
   * The user's sessions straight from the session store, tokens included.
   * Tokens are sign-in credentials: they must not leave this adapter.
   */
  private async readProviderSessions(input: {
    userId: string;
    headers: Headers;
  }): Promise<ProviderSession[]> {
    const providerUserId = await this.resolveProviderUserId(input.userId);
    if (!providerUserId) return [];
    const response = await this.auth.api.listUserSessions({
      body: { userId: providerUserId },
      headers: input.headers,
    });
    return response.sessions;
  }

  async removeUser(
    input: Parameters<UserAdminGateway['removeUser']>[0]
  ): ReturnType<UserAdminGateway['removeUser']> {
    return this.telemetry.startSpan(
      {
        attributes: {
          'auth.provider': 'better-auth',
          'operation.name': 'auth.removeUser',
          'operation.type': 'provider_operation',
        },
        name: 'auth.removeUser',
        op: 'auth.provider',
      },
      async () => {
        try {
          const response = await this.auth.api.removeUser({
            body: { userId: input.userId },
            headers: input.headers,
          });
          if (!response.success) {
            return Result.Error(
              new AppError({
                code: 'AUTH_USER_REMOVE_FAILED',
                category: 'system',
                status: 500,
                message: 'Failed to remove auth user',
              })
            );
          }
          return Result.Ok({ type: 'auth_user_removed' });
        } catch (error) {
          return Result.Error(
            new AppError({
              code: 'AUTH_USER_REMOVE_FAILED',
              category: 'system',
              status: 500,
              message: 'Failed to remove auth user',
              cause: error,
            })
          );
        }
      }
    );
  }

  async listUserSessions(
    input: Parameters<UserAdminGateway['listUserSessions']>[0]
  ): ReturnType<UserAdminGateway['listUserSessions']> {
    return this.telemetry.startSpan(
      {
        attributes: {
          'auth.provider': 'better-auth',
          'operation.name': 'auth.listUserSessions',
          'operation.type': 'provider_operation',
        },
        name: 'auth.listUserSessions',
        op: 'auth.provider',
      },
      async () => {
        let providerSessions: ProviderSession[];
        try {
          providerSessions = await this.readProviderSessions(input);
        } catch (error) {
          return Result.Error(
            new AppError({
              code: 'AUTH_USER_SESSIONS_LIST_FAILED',
              category: 'system',
              status: 500,
              message: 'Failed to list auth user sessions',
              cause: error,
            })
          );
        }

        const now = this.clock.now().getTime();
        const absoluteMaxSeconds =
          getBetterAuthConfig().sessionAbsoluteMaxInSeconds;
        const sessions: UserAdminSession[] = [];
        for (const providerSession of providerSessions) {
          const createdAt = toDate(providerSession.createdAt);
          // A session past the hard limit can no longer be used, whatever its
          // idle expiry says, so it is not an active session.
          if (
            isSessionPastAbsoluteMax({
              createdAtMs: createdAt?.getTime(),
              absoluteMaxSeconds,
              now,
            })
          ) {
            continue;
          }
          const id =
            typeof providerSession.id === 'string'
              ? toSessionId(providerSession.id)
              : undefined;
          const expiresAt = toDate(providerSession.expiresAt);
          if (!createdAt || !expiresAt || !id || id.isError()) {
            return Result.Error(invalidProviderSession());
          }
          sessions.push({
            id: id.get(),
            createdAt,
            updatedAt: toDate(providerSession.updatedAt) ?? createdAt,
            expiresAt,
            ipAddress: toOptionalText(providerSession.ipAddress),
            userAgent: toOptionalText(providerSession.userAgent),
          });
        }

        sessions.sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            a.id.localeCompare(b.id)
        );
        return Result.Ok({ type: 'auth_user_sessions_listed', sessions });
      }
    );
  }

  async revokeUserSessions(
    input: Parameters<UserAdminGateway['revokeUserSessions']>[0]
  ): ReturnType<UserAdminGateway['revokeUserSessions']> {
    return this.telemetry.startSpan(
      {
        attributes: {
          'auth.provider': 'better-auth',
          'operation.name': 'auth.revokeUserSessions',
          'operation.type': 'provider_operation',
        },
        name: 'auth.revokeUserSessions',
        op: 'auth.provider',
      },
      async () => {
        try {
          const providerUserId = await this.resolveProviderUserId(input.userId);
          if (!providerUserId)
            return Result.Ok({ type: 'auth_user_sessions_revoked' });
          const response = await this.auth.api.revokeUserSessions({
            body: { userId: providerUserId },
            headers: input.headers,
          });
          if (!response.success) {
            return Result.Error(
              new AppError({
                code: 'AUTH_USER_SESSIONS_REVOKE_FAILED',
                category: 'system',
                status: 500,
                message: 'Failed to revoke auth user sessions',
              })
            );
          }
          return Result.Ok({ type: 'auth_user_sessions_revoked' });
        } catch (error) {
          return Result.Error(
            new AppError({
              code: 'AUTH_USER_SESSIONS_REVOKE_FAILED',
              category: 'system',
              status: 500,
              message: 'Failed to revoke auth user sessions',
              cause: error,
            })
          );
        }
      }
    );
  }

  async revokeUserSession(
    input: Parameters<UserAdminGateway['revokeUserSession']>[0]
  ): ReturnType<UserAdminGateway['revokeUserSession']> {
    return this.telemetry.startSpan(
      {
        attributes: {
          'auth.provider': 'better-auth',
          'operation.name': 'auth.revokeUserSession',
          'operation.type': 'provider_operation',
        },
        name: 'auth.revokeUserSession',
        op: 'auth.provider',
      },
      async () => {
        try {
          // Looking the session up in this user's own list is also the
          // ownership check: a session id belonging to someone else is simply
          // not found.
          const providerSessions = await this.readProviderSessions(input);
          const target = providerSessions.find(
            (session) => session.id === input.sessionId
          );
          if (!target || typeof target.token !== 'string') {
            return Result.Ok({ type: 'auth_user_session_not_found' });
          }

          const response = await this.auth.api.revokeUserSession({
            body: { sessionToken: target.token },
            headers: input.headers,
          });
          if (!response.success) {
            return Result.Error(
              new AppError({
                code: 'AUTH_USER_SESSION_REVOKE_FAILED',
                category: 'system',
                status: 500,
                message: 'Failed to revoke auth user session',
              })
            );
          }
          return Result.Ok({ type: 'auth_user_session_revoked' });
        } catch (error) {
          return Result.Error(
            new AppError({
              code: 'AUTH_USER_SESSION_REVOKE_FAILED',
              category: 'system',
              status: 500,
              message: 'Failed to revoke auth user session',
              cause: error,
            })
          );
        }
      }
    );
  }
}
