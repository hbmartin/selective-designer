import { isIP } from 'node:net';
import { z } from 'zod';

import {
  baseEnvSchema,
  isProdRuntimeEnvironment,
  parseEnv,
  unsetBlankServiceValue,
  zNonEmptyEnvString,
  zOptionalServiceString,
} from './env-schema';

/**
 * `filesystem` keeps objects in a local folder and serves them from the app
 * itself, so local work and tests need no storage server. It is the default
 * outside production and is refused in production.
 */
export const STORAGE_MODES = ['filesystem', 's3'] as const;
export type StorageMode = (typeof STORAGE_MODES)[number];

const DEFAULT_LOCAL_STORAGE_DIR = '.local-storage';

const storageModeEnvSchema = baseEnvSchema
  .extend({
    STORAGE_MODE: z.preprocess(
      unsetBlankServiceValue,
      z.enum(STORAGE_MODES).optional()
    ),
  })
  .superRefine((env, ctx) => {
    if (isProdRuntimeEnvironment(env) && env.STORAGE_MODE === 'filesystem') {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_MODE'],
        message: 'STORAGE_MODE=filesystem is not allowed in production',
      });
    }
  });

const filesystemStorageEnvSchema = baseEnvSchema.extend({
  LOCAL_STORAGE_DIR: zOptionalServiceString(z.string().trim().min(1)),
  // Both are needed only to issue signed URLs; plain reads and writes (for
  // example from a test fixture process) work without them.
  VITE_BASE_URL: zOptionalServiceString(z.string().trim().min(1)),
  AUTH_SECRET: zOptionalServiceString(z.string().trim().min(1)),
});

const PLACEHOLDER_STORAGE_SECRET_VALUES = new Set([
  'access-key',
  'changeme',
  'change-me',
  'change_me',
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
    S3_BUCKET_NAME: zNonEmptyEnvString()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u, 'Use a valid bucket name')
      .default('default'),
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
          'Set S3_FORCE_PATH_STYLE=true for IP addresses and single-label hosts such as localhost',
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

export type S3StorageConfig = {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  region: string;
  host: string;
  secure: boolean;
  forcePathStyle: boolean;
};

export type FilesystemStorageConfig = {
  /** Folder holding the objects; relative paths resolve from the working directory. */
  directory: string;
  /** App origin that serves the signed URLs. */
  baseUrl: string | undefined;
  /** Secret the URL-signing key is derived from. */
  signingSecret: string | undefined;
};

let cachedStorageMode: StorageMode | undefined;
let cachedS3StorageConfig: S3StorageConfig | undefined;
let cachedFilesystemStorageConfig: FilesystemStorageConfig | undefined;

export function getStorageMode(source?: Record<string, unknown>): StorageMode {
  if (cachedStorageMode && source === undefined) return cachedStorageMode;

  const env = parseEnv(storageModeEnvSchema, source);
  const mode =
    env.STORAGE_MODE ?? (isProdRuntimeEnvironment(env) ? 's3' : 'filesystem');
  if (source === undefined) cachedStorageMode = mode;
  return mode;
}

export function getS3StorageConfig(): S3StorageConfig {
  if (cachedS3StorageConfig) return cachedS3StorageConfig;

  const env = parseEnv(storageEnvSchema);
  cachedS3StorageConfig = {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    bucketName: env.S3_BUCKET_NAME,
    region: env.S3_REGION,
    host: env.S3_HOST,
    secure: env.S3_SECURE,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  };
  return cachedS3StorageConfig;
}

export function getFilesystemStorageConfig(): FilesystemStorageConfig {
  if (cachedFilesystemStorageConfig) return cachedFilesystemStorageConfig;

  const env = parseEnv(filesystemStorageEnvSchema);
  cachedFilesystemStorageConfig = {
    directory: env.LOCAL_STORAGE_DIR ?? DEFAULT_LOCAL_STORAGE_DIR,
    baseUrl: env.VITE_BASE_URL,
    signingSecret: env.AUTH_SECRET,
  };
  return cachedFilesystemStorageConfig;
}

/** Boot check: only the settings of the selected mode are required. */
export function validateStorageConfig(): void {
  if (getStorageMode() === 's3') getS3StorageConfig();
  else getFilesystemStorageConfig();
}
