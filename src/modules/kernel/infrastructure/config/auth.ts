import { filter, isTruthy, map, pipe, unique } from 'remeda';
import { z } from 'zod';

import { baseEnvSchema, parseEnv, shouldSkipEnvValidation } from './env-schema';
import { ConfigurationError } from '../../domain/errors/configuration-error';

const AUTH_SECRET_MIN_LENGTH = 32;
const previewHostFields = ['VERCEL_BRANCH_URL', 'VERCEL_URL'] as const;
const exactHostname = z.hostname();
const ipOrCidr = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);
const AUTH_SECRET_PLACEHOLDERS = new Set([
  'changeme',
  'change-me',
  'change_me',
  'password',
  'replace me',
  'secret',
  'test-auth-key',
]);

const splitCsv = (value?: string) =>
  value === undefined
    ? undefined
    : pipe(
        value.split(','),
        map((item) => item.trim()),
        filter(isTruthy)
      );

const nonEmpty = (values?: string[]) =>
  values && values.length > 0 ? values : undefined;

const isPlaceholderAuthSecret = (value: string) =>
  AUTH_SECRET_PLACEHOLDERS.has(value.trim().toLowerCase());

const authProviderEnvSchema = baseEnvSchema.extend({
  AUTH_PROVIDER: z.enum(['better-auth', 'workos']).prefault('better-auth'),
});

const betterAuthEnvSchema = baseEnvSchema
  .extend({
    AUTH_SECRET: z.string().trim(),
    AUTH_SESSION_EXPIRATION_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .prefault(604_800),
    AUTH_SESSION_UPDATE_AGE_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .prefault(86_400),
    AUTH_SESSION_FRESH_AGE_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .prefault(900),
    AUTH_SESSION_ABSOLUTE_MAX_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .prefault(2_592_000),
    AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).prefault(60),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).prefault(100),
    AUTH_ALLOWED_HOSTS: z.string().optional(),
    VERCEL_BRANCH_URL: z.string().optional(),
    VERCEL_URL: z.string().optional(),
    AUTH_TRUSTED_ORIGINS: z.string().optional(),
    AUTH_TRUSTED_PROXIES: z.string().optional(),
    AUTH_ADMIN_ENDPOINTS_ENABLED: z.stringbool().default(false),
    AUTH_OPENAPI_ENABLED: z.stringbool().default(false),
  })
  .superRefine((env, ctx) => {
    if (env.VERCEL_ENV === 'preview') {
      for (const field of previewHostFields) {
        const host = env[field]?.trim();
        if (host && !exactHostname.safeParse(host).success) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'Preview metadata must contain an exact bare hostname',
          });
        }
      }
    }
    for (const proxy of splitCsv(env.AUTH_TRUSTED_PROXIES) ?? []) {
      if (!ipOrCidr.safeParse(proxy).success) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_TRUSTED_PROXIES'],
          message: `"${proxy}" is not an IP address or CIDR range`,
        });
      }
    }
    if (!shouldSkipEnvValidation(env)) {
      if (env.AUTH_SECRET.length < AUTH_SECRET_MIN_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_SECRET'],
          message: `AUTH_SECRET must be at least ${AUTH_SECRET_MIN_LENGTH} characters`,
        });
      }

      if (isPlaceholderAuthSecret(env.AUTH_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_SECRET'],
          message: 'AUTH_SECRET must not use a placeholder value',
        });
      }
    }
  });

export type AuthProvider = 'better-auth' | 'workos';

export type AuthProviderConfig = {
  provider: AuthProvider;
};

export type BetterAuthConfig = {
  secret: string;
  sessionExpirationInSeconds: number;
  sessionUpdateAgeInSeconds: number;
  sessionFreshAgeInSeconds: number;
  sessionAbsoluteMaxInSeconds: number;
  rateLimitWindowSeconds: number;
  rateLimitMax: number;
  allowedHosts?: string[];
  trustedOrigins?: string[];
  /** Reverse-proxy IPs or CIDR ranges whose forwarded-for entries are trusted. */
  trustedProxies?: string[];
  adminEndpointsEnabled: boolean;
  openApiEnabled: boolean;
};

export type AuthConfig = BetterAuthConfig;

let cachedAuthProviderConfig: AuthProviderConfig | undefined;
let cachedBetterAuthConfig: BetterAuthConfig | undefined;

export function getAuthProviderConfig(): AuthProviderConfig {
  if (cachedAuthProviderConfig) return cachedAuthProviderConfig;

  const env = parseEnv(authProviderEnvSchema);
  cachedAuthProviderConfig = {
    provider: env.AUTH_PROVIDER,
  };
  return cachedAuthProviderConfig;
}

export function getBetterAuthConfig(): BetterAuthConfig {
  if (cachedBetterAuthConfig) return cachedBetterAuthConfig;

  const env = parseEnv(betterAuthEnvSchema);
  cachedBetterAuthConfig = {
    secret: env.AUTH_SECRET,
    sessionExpirationInSeconds: env.AUTH_SESSION_EXPIRATION_IN_SECONDS,
    sessionUpdateAgeInSeconds: env.AUTH_SESSION_UPDATE_AGE_IN_SECONDS,
    sessionFreshAgeInSeconds: env.AUTH_SESSION_FRESH_AGE_IN_SECONDS,
    sessionAbsoluteMaxInSeconds: env.AUTH_SESSION_ABSOLUTE_MAX_IN_SECONDS,
    rateLimitWindowSeconds: env.AUTH_RATE_LIMIT_WINDOW_SECONDS,
    rateLimitMax: env.AUTH_RATE_LIMIT_MAX,
    allowedHosts: unique([
      ...(splitCsv(env.AUTH_ALLOWED_HOSTS) ?? []),
      ...(env.VERCEL_ENV === 'preview'
        ? previewHostFields.flatMap((field) => {
            const host = env[field]?.trim().toLowerCase();
            return host ? [host] : [];
          })
        : []),
    ]),
    trustedOrigins: splitCsv(env.AUTH_TRUSTED_ORIGINS),
    trustedProxies: nonEmpty(splitCsv(env.AUTH_TRUSTED_PROXIES)),
    adminEndpointsEnabled: env.AUTH_ADMIN_ENDPOINTS_ENABLED,
    openApiEnabled: env.AUTH_OPENAPI_ENABLED,
  };
  return cachedBetterAuthConfig;
}

export function getAuthConfig(): AuthConfig {
  const { provider } = getAuthProviderConfig();
  if (provider !== 'better-auth') {
    throw new ConfigurationError(
      `AUTH_PROVIDER=${provider} is not implemented in this build.`
    );
  }
  return getBetterAuthConfig();
}
