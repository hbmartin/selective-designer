import { okValue } from '@tests/support/result';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Auth } from '@/modules/auth/infrastructure/better-auth/auth';
import { UserAdminGatewayBetterAuth } from '@/modules/auth/infrastructure/better-auth/user-admin-gateway-better-auth';
import { toSessionId, toUserId } from '@/modules/kernel/domain/ids';
import { unwrapParseResult } from '@/modules/kernel/testing';
import type { TelemetryAdapter } from '@/platform/telemetry';

const startSpan = vi.fn((_options: unknown, fn: () => unknown) => fn());
const telemetry = { startSpan } as unknown as Pick<
  TelemetryAdapter,
  'startSpan'
>;

const NOW = new Date('2026-12-05T12:00:00.000Z');
const clock = { now: () => NOW };
const userId = unwrapParseResult(toUserId('user-1'));
const headers = new Headers();

type StoredSession = Record<string, unknown>;

/** What the session store returns: dates are text, the token is present. */
const storedSession = (overrides: StoredSession = {}): StoredSession => ({
  id: 'session-1',
  token: 'session-token-1',
  userId: 'user-1',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  expiresAt: '2026-12-09T10:00:00.000Z',
  ipAddress: '203.0.113.7',
  userAgent: 'Test Browser',
  ...overrides,
});

const makeAuth = (sessions: StoredSession[] = [storedSession()]) => ({
  api: {
    listUserSessions: vi.fn(async () => ({ sessions })),
    revokeUserSession: vi.fn(async () => ({ success: true })),
  },
});

const makeGateway = (auth: ReturnType<typeof makeAuth>) =>
  new UserAdminGatewayBetterAuth(
    auth as unknown as Auth,
    telemetry,
    clock,
    async (id) => id
  );

describe('UserAdminGatewayBetterAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('listUserSessions', () => {
    it('reads the session store and returns dates without the token', async () => {
      const auth = makeAuth();

      const listed = okValue(
        await makeGateway(auth).listUserSessions({ userId, headers })
      );

      expect(auth.api.listUserSessions).toHaveBeenCalledWith({
        body: { userId: 'user-1' },
        headers,
      });
      expect(listed).toEqual({
        type: 'auth_user_sessions_listed',
        sessions: [
          {
            id: 'session-1',
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            updatedAt: new Date('2026-12-02T10:00:00.000Z'),
            expiresAt: new Date('2026-12-09T10:00:00.000Z'),
            ipAddress: '203.0.113.7',
            userAgent: 'Test Browser',
          },
        ],
      });
      expect(JSON.stringify(listed)).not.toContain('session-token-1');
      expect(startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          attributes: expect.objectContaining({
            'auth.provider': 'better-auth',
            'operation.name': 'auth.listUserSessions',
          }),
          name: 'auth.listUserSessions',
          op: 'auth.provider',
        }),
        expect.any(Function)
      );
    });

    it('orders sessions newest first, breaking ties by id', async () => {
      const auth = makeAuth([
        storedSession({ id: 'older', createdAt: '2026-11-20T00:00:00.000Z' }),
        storedSession({ id: 'tie-b', createdAt: '2026-12-03T00:00:00.000Z' }),
        storedSession({ id: 'newest', createdAt: '2026-12-04T00:00:00.000Z' }),
        storedSession({ id: 'tie-a', createdAt: '2026-12-03T00:00:00.000Z' }),
      ]);

      const listed = okValue(
        await makeGateway(auth).listUserSessions({ userId, headers })
      );

      expect(listed.sessions.map((session) => session.id)).toEqual([
        'newest',
        'tie-a',
        'tie-b',
        'older',
      ]);
    });

    it('hides sessions past the absolute limit or with no usable sign-in time', async () => {
      const auth = makeAuth([
        storedSession({ id: 'live' }),
        // 31 days old: refreshed forever, but past the 30-day hard limit.
        storedSession({ id: 'too-old', createdAt: '2026-11-04T11:00:00.000Z' }),
        storedSession({ id: 'no-date', createdAt: undefined }),
        storedSession({ id: 'bad-date', createdAt: 'not a date' }),
      ]);

      const listed = okValue(
        await makeGateway(auth).listUserSessions({ userId, headers })
      );

      expect(listed.sessions.map((session) => session.id)).toEqual(['live']);
    });

    it('accepts Date values and missing optional fields', async () => {
      const createdAt = new Date('2026-12-03T00:00:00.000Z');
      const auth = makeAuth([
        storedSession({
          createdAt,
          updatedAt: undefined,
          expiresAt: new Date('2026-12-10T00:00:00.000Z'),
          ipAddress: '',
          userAgent: null,
        }),
      ]);

      const listed = okValue(
        await makeGateway(auth).listUserSessions({ userId, headers })
      );

      expect(listed.sessions[0]).toMatchObject({
        createdAt,
        updatedAt: createdAt,
        ipAddress: null,
        userAgent: null,
      });
    });

    it.each([
      ['a missing id', { id: undefined }],
      ['a missing expiry', { expiresAt: undefined }],
    ])('fails on a live session with %s', async (_label, overrides) => {
      const auth = makeAuth([storedSession(overrides)]);

      const result = await makeGateway(auth).listUserSessions({
        userId,
        headers,
      });

      expect(result.isError()).toBe(true);
      expect(result).toMatchObject({
        tag: 'Error',
        error: { code: 'AUTH_PROVIDER_RESPONSE_INVALID' },
      });
    });

    it('maps a provider failure to an app error', async () => {
      const auth = makeAuth();
      auth.api.listUserSessions.mockRejectedValueOnce(new Error('forbidden'));

      const result = await makeGateway(auth).listUserSessions({
        userId,
        headers,
      });

      expect(result).toMatchObject({
        tag: 'Error',
        error: { code: 'AUTH_USER_SESSIONS_LIST_FAILED' },
      });
    });
  });

  describe('revokeUserSession', () => {
    it('finds the token by session id in the user’s own sessions', async () => {
      const auth = makeAuth([
        storedSession({ id: 'session-1', token: 'session-token-1' }),
        storedSession({ id: 'session-2', token: 'session-token-2' }),
      ]);

      const result = await makeGateway(auth).revokeUserSession({
        userId,
        sessionId: unwrapParseResult(toSessionId('session-2')),
        headers,
      });

      expect(okValue(result)).toEqual({ type: 'auth_user_session_revoked' });
      expect(auth.api.listUserSessions).toHaveBeenCalledWith({
        body: { userId: 'user-1' },
        headers,
      });
      expect(auth.api.revokeUserSession).toHaveBeenCalledWith({
        body: { sessionToken: 'session-token-2' },
        headers,
      });
      expect(startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          attributes: expect.objectContaining({
            'auth.provider': 'better-auth',
            'operation.name': 'auth.revokeUserSession',
          }),
          name: 'auth.revokeUserSession',
          op: 'auth.provider',
        }),
        expect.any(Function)
      );
    });

    it('reports not found for a session that is not one of the user’s', async () => {
      const auth = makeAuth([storedSession({ id: 'session-1' })]);

      const result = await makeGateway(auth).revokeUserSession({
        userId,
        sessionId: unwrapParseResult(toSessionId('someone-elses-session')),
        headers,
      });

      expect(okValue(result)).toEqual({ type: 'auth_user_session_not_found' });
      expect(auth.api.revokeUserSession).not.toHaveBeenCalled();
    });

    it('fails when the provider reports the session was not revoked', async () => {
      const auth = makeAuth();
      auth.api.revokeUserSession.mockResolvedValueOnce({ success: false });

      const result = await makeGateway(auth).revokeUserSession({
        userId,
        sessionId: unwrapParseResult(toSessionId('session-1')),
        headers,
      });

      expect(result).toMatchObject({
        tag: 'Error',
        error: { code: 'AUTH_USER_SESSION_REVOKE_FAILED' },
      });
    });

    it('maps a provider failure to an app error', async () => {
      const auth = makeAuth();
      auth.api.listUserSessions.mockRejectedValueOnce(new Error('store down'));

      const result = await makeGateway(auth).revokeUserSession({
        userId,
        sessionId: unwrapParseResult(toSessionId('session-1')),
        headers,
      });

      expect(result).toMatchObject({
        tag: 'Error',
        error: { code: 'AUTH_USER_SESSION_REVOKE_FAILED' },
      });
    });
  });
});
