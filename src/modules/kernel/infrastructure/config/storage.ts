import { isIP } from 'node:net';
import { z } from 'zod';

import {
  baseEnvSchema,
  isProdRuntimeEnvironment,
  parseEnv,
  zNonEmptyEnvString,
} from './env-schema';

const PLACEHOLDER_STORAGE_SECRET_VALUES = new Set([
  'access-key',
  'changeme',
  'change-me',
  'change_me',
  'minioadmin',
  'replace me',
  'secret',
  'secret-key',
  'startui-access-key',
  'startui-secret-key',
]);
const LOCAL_STORAGE_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const isPlaceholderStorageSecret = (value: string) =>
  PLACEHOLDER_STORAGE_SECRET_VALUES.has(value.trim().toLowerCase());

const stripIpv6Brackets = (value: string) =>
  value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;

const hostnameFromStorageHost = (value: string) => {
  const [authority] = value.split('/', 1);
  // Check the authority before URL parsing can reinterpret delimiters or ports.
  if (
    !authority ||
    /[\s\\?#]/u.test(value) ||
    value.includes('://') ||
    !/^(?:\[[^\]]+\]|[^@:[\]]+)(?::\d+)?$/u.test(authority)
  ) {
    return undefined;
  }
  try {
    return stripIpv6Brackets(new URL(`http://${value}`).hostname);
  } catch {
    return undefined;
  }
};

export const isLocalStorageHost = (value: string) => {
  const hostname = hostnameFromStorageHost(value);
  return hostname !== undefined && LOCAL_STORAGE_HOSTS.has(hostname);
};

const requiresPathStyle = (hostname: string) =>
  isIP(hostname) !== 0 || !hostname.replace(/\.$/u, '').includes('.');

const storageEnvSchema = baseEnvSchema
  .extend({
    S3_ACCESS_KEY_ID: zNonEmptyEnvString(),
    S3_SECRET_ACCESS_KEY: zNonEmptyEnvString(),
    S3_BUCKET_NAME: zNonEmptyEnvString().default('default'),
    S3_REGION: zNonEmptyEnvString().default('auto'),
    S3_HOST: zNonEmptyEnvString().transform((host) => {
      let end = host.length;
      while (host[end - 1] === '/') end -= 1;
      return host.slice(0, end);
    }),
    S3_SECURE: z.stringbool().default(true),
    S3_FORCE_PATH_STYLE: z.stringbool().default(false),
  })
  .superRefine((env, ctx) => {
    const hostname = hostnameFromStorageHost(env.S3_HOST);
    if (!hostname) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_HOST'],
        message:
          'Use an endpoint such as storage.example.com/uploads. Use localhost:9000 or [::1]:9000 with S3_FORCE_PATH_STYLE=true. Set the protocol with S3_SECURE.',
      });
    } else if (env.S3_HOST.includes('//')) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_HOST'],
        message:
          'Use a single slash between endpoint path segments, such as storage.example.com/uploads/images.',
      });
    } else if (requiresPathStyle(hostname) && !env.S3_FORCE_PATH_STYLE) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_FORCE_PATH_STYLE'],
        message:
          'Set S3_FORCE_PATH_STYLE=true for IP addresses and single-label hosts such as localhost or minio',
      });
    }

    if (!isProdRuntimeEnvironment(env)) return;

    if (hostname && !env.S3_SECURE && !LOCAL_STORAGE_HOSTS.has(hostname)) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_SECURE'],
        message: 'S3_SECURE=false is only allowed for local storage hosts',
      });
    }

    for (const field of ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (isPlaceholderStorageSecret(env[field])) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} must not use a placeholder value in production`,
        });
      }
    }
  });

export type StorageConfig = {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  region: string;
  host: string;
  secure: boolean;
  forcePathStyle: boolean;
};

let cachedStorageConfig: StorageConfig | undefined;

export function getStorageConfig(): StorageConfig {
  if (cachedStorageConfig) return cachedStorageConfig;

  const env = parseEnv(storageEnvSchema);
  cachedStorageConfig = {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    bucketName: env.S3_BUCKET_NAME,
    region: env.S3_REGION,
    host: env.S3_HOST,
    secure: env.S3_SECURE,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  };
  return cachedStorageConfig;
}
