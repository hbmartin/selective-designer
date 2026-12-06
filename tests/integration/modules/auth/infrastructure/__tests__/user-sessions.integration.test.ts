import { createPgliteTestDatabase } from '@tests/server/pglite';
import { okValue } from '@tests/support/result';
import { randomBytes } from 'node:crypto';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  type Auth,
  createAuth,
} from '@/modules/auth/infrastructure/better-auth/auth';
import { writeOperatorPassword } from '@/modules/auth/infrastructure/better-auth/password-credentials';
import {
  resolveBetterAuthProviderUserId,
  UserAdminGatewayBetterAuth,
} from '@/modules/auth/infrastructure/better-auth/user-admin-gateway-better-auth';
import { authIdentity } from '@/modules/auth/infrastructure/drizzle/schema';
import { InMemorySecondaryStore } from '@/modules/auth/infrastructure/secondary-store/in-memory-secondary-store';
import { toSessionId, toUserId } from '@/modules/kernel/domain/ids';
import { unwrapParseResult } from '@/modules/kernel/testing';
import { envClient } from '@/platform/env/client';
import { createNoOpTelemetry } from '@/platform/telemetry';

const DAY_MS = 24 * 60 * 60 * 1000;

const authHeaders = () =>
  new Headers({ host: new URL(envClient.VITE_BASE_URL).host });

/**
 * The real Better Auth instance with sessions kept only in the session store,
 * as in production. The manager's session list and single revoke must read
 * that store: Postgres never sees a session.
 */
describe('manager session list and revoke against the session store', () => {
  let database: Awaited<ReturnType<typeof createPgliteTestDatabase>>;
  let auth: Auth;
  let now: number;

  const provision = async (input: {
    email: string;
    role: 'admin' | 'user';
  }) => {
    const password = randomBytes(24).toString('hex');
    const created = await writeOperatorPassword(database.db, {
      type: 'create',
      email: input.email,
      name: input.email,
      role: input.role,
      password,
    });
    if (created.type !== 'password_set') throw new Error('Provisioning failed');
    return {
      email: input.email,
      password,
      userId: unwrapParseResult(toUserId(created.userId)),
    };
  };

  const signIn = async (account: { email: string; password: string }) => {
    const response = await auth.api.signInEmail({
      asResponse: true,
      headers: authHeaders(),
      body: { email: account.email, password: account.password },
    });
    expect(response.status).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .find((entry) => entry.startsWith('better-auth.session_token='))
      ?.split(';')[0];
    if (!cookie) throw new Error('Expected a session cookie');
    const headers = authHeaders();
    headers.set('cookie', cookie);
    return headers;
  };

  const createGateway = () =>
    new UserAdminGatewayBetterAuth(
      auth,
      createNoOpTelemetry(),
      { now: () => new Date(now) },
      (id) => resolveBetterAuthProviderUserId(id, database.db)
    );

  beforeAll(async () => {
    vi.stubEnv('AUTH_SECRET', randomBytes(32).toString('hex'));
    database = await createPgliteTestDatabase();
  });

  beforeEach(async () => {
    await database.truncate();
    auth = createAuth({
      database: database.db,
      secondaryStore: new InMemorySecondaryStore(),
    });
    now = Date.now();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await database?.close();
  });

  it('only lists and revokes through the explicitly linked profile', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const provider = await provision({
      email: 'provider@example.com',
      role: 'user',
    });
    const profile = await provision({
      email: 'profile@example.com',
      role: 'user',
    });
    const headers = await signIn(manager);
    await signIn(provider);
    await database.db.insert(authIdentity).values({
      provider: 'better-auth',
      providerUserId: provider.userId,
      userId: profile.userId,
    });
    const gateway = createGateway();
    const listed = okValue(
      await gateway.listUserSessions({ userId: profile.userId, headers })
    );
    const [session] = listed.sessions;
    expect(listed.sessions).toHaveLength(1);
    if (!session) throw new Error('Missing linked session');
    expect(
      okValue(
        await gateway.listUserSessions({ userId: provider.userId, headers })
      ).sessions
    ).toEqual([]);
    expect(
      okValue(
        await gateway.revokeUserSession({
          userId: provider.userId,
          sessionId: session.id,
          headers,
        })
      ).type
    ).toBe('auth_user_session_not_found');
    await gateway.revokeUserSessions({ userId: provider.userId, headers });
    expect(
      okValue(
        await gateway.listUserSessions({ userId: profile.userId, headers })
      ).sessions
    ).toHaveLength(1);
    expect(
      okValue(
        await gateway.revokeUserSessions({ userId: profile.userId, headers })
      ).type
    ).toBe('auth_user_sessions_revoked');
    expect(
      okValue(
        await gateway.listUserSessions({ userId: profile.userId, headers })
      ).sessions
    ).toEqual([]);
  });

  it('lists a user’s sessions newest first without exposing their tokens', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const managerHeaders = await signIn(manager);
    await signIn(member);
    await signIn(member);
    const gateway = createGateway();

    const listed = okValue(
      await gateway.listUserSessions({
        userId: member.userId,
        headers: managerHeaders,
      })
    );

    expect(listed.sessions).toHaveLength(2);
    const [newest, oldest] = listed.sessions;
    expect(newest!.createdAt.getTime()).toBeGreaterThanOrEqual(
      oldest!.createdAt.getTime()
    );
    for (const session of listed.sessions) {
      expect(session.createdAt).toBeInstanceOf(Date);
      expect(session.updatedAt).toBeInstanceOf(Date);
      expect(session.expiresAt).toBeInstanceOf(Date);
      expect(Object.keys(session).sort()).toEqual([
        'createdAt',
        'expiresAt',
        'id',
        'ipAddress',
        'updatedAt',
        'userAgent',
      ]);
    }
    // The manager's own session is not in someone else's list.
    expect(
      okValue(
        await gateway.listUserSessions({
          userId: manager.userId,
          headers: managerHeaders,
        })
      ).sessions
    ).toHaveLength(1);
  });

  it('revokes one session and leaves the user’s other session signed in', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const managerHeaders = await signIn(manager);
    const firstBrowser = await signIn(member);
    const secondBrowser = await signIn(member);
    const gateway = createGateway();
    const firstSession = await auth.api.getSession({ headers: firstBrowser });
    const firstSessionId = unwrapParseResult(
      toSessionId(firstSession!.session.id)
    );

    expect(
      okValue(
        await gateway.revokeUserSession({
          userId: member.userId,
          sessionId: firstSessionId,
          headers: managerHeaders,
        })
      )
    ).toEqual({ type: 'auth_user_session_revoked' });

    expect(await auth.api.getSession({ headers: firstBrowser })).toBeNull();
    expect(
      await auth.api.getSession({ headers: secondBrowser })
    ).not.toBeNull();
    const remaining = okValue(
      await gateway.listUserSessions({
        userId: member.userId,
        headers: managerHeaders,
      })
    ).sessions;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).not.toBe(firstSessionId);

    // Revoking it again finds nothing.
    expect(
      okValue(
        await gateway.revokeUserSession({
          userId: member.userId,
          sessionId: firstSessionId,
          headers: managerHeaders,
        })
      )
    ).toEqual({ type: 'auth_user_session_not_found' });
  });

  it('does not revoke a session through another user’s id', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const other = await provision({ email: 'other@example.com', role: 'user' });
    const managerHeaders = await signIn(manager);
    const memberBrowser = await signIn(member);
    const memberSession = await auth.api.getSession({ headers: memberBrowser });
    const gateway = createGateway();

    expect(
      okValue(
        await gateway.revokeUserSession({
          userId: other.userId,
          sessionId: unwrapParseResult(toSessionId(memberSession!.session.id)),
          headers: managerHeaders,
        })
      )
    ).toEqual({ type: 'auth_user_session_not_found' });
    expect(
      await auth.api.getSession({ headers: memberBrowser })
    ).not.toBeNull();
  });

  it('revokes every session of a user', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const managerHeaders = await signIn(manager);
    const firstBrowser = await signIn(member);
    const secondBrowser = await signIn(member);
    const gateway = createGateway();

    expect(
      okValue(
        await gateway.revokeUserSessions({
          userId: member.userId,
          headers: managerHeaders,
        })
      )
    ).toEqual({ type: 'auth_user_sessions_revoked' });

    expect(await auth.api.getSession({ headers: firstBrowser })).toBeNull();
    expect(await auth.api.getSession({ headers: secondBrowser })).toBeNull();
    expect(
      okValue(
        await gateway.listUserSessions({
          userId: member.userId,
          headers: managerHeaders,
        })
      ).sessions
    ).toEqual([]);
    expect(
      await auth.api.getSession({ headers: managerHeaders })
    ).not.toBeNull();
  });

  it('hides sessions that have passed the absolute 30-day limit', async () => {
    const manager = await provision({
      email: 'manager@example.com',
      role: 'admin',
    });
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const managerHeaders = await signIn(manager);
    await signIn(member);
    const gateway = createGateway();

    now += 31 * DAY_MS;

    expect(
      okValue(
        await gateway.listUserSessions({
          userId: member.userId,
          headers: managerHeaders,
        })
      ).sessions
    ).toEqual([]);
  });

  it('refuses a caller who may not list sessions', async () => {
    const member = await provision({
      email: 'member@example.com',
      role: 'user',
    });
    const other = await provision({ email: 'other@example.com', role: 'user' });
    const memberHeaders = await signIn(member);
    await signIn(other);

    const result = await createGateway().listUserSessions({
      userId: other.userId,
      headers: memberHeaders,
    });

    expect(result.isError()).toBe(true);
  });
});
