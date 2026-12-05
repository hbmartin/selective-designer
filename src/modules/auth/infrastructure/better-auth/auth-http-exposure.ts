/**
 * HTTP exposure policy for the Better Auth catch-all route (`/api/auth/$`).
 *
 * Better Auth's `admin` and `openAPI` plugins register HTTP endpoints under the
 * auth base path. The `admin` plugin must stay registered because the app calls
 * its *server-side* API (`auth.api.userHasPermission`, `removeUser`, …) directly
 * in-process — those calls bypass the HTTP `handler(request)` path entirely.
 *
 * This module decides, per inbound HTTP pathname, whether an endpoint group is
 * disabled and should be answered with a 404 before reaching Better Auth. The
 * server-side `auth.api.*` calls are unaffected by these flags.
 */

export const DEFAULT_BETTER_AUTH_BASE_PATH = '/api/auth';
export const BETTER_AUTH_CREATE_USER_PATH = '/admin/create-user';

export const OPERATOR_ONLY_AUTH_PATHS = [
  BETTER_AUTH_CREATE_USER_PATH,
  '/change-password',
  '/request-password-reset',
  '/reset-password',
  '/admin/set-user-password',
  '/admin/impersonate-user',
  '/admin/stop-impersonating',
] as const;

/**
 * Endpoints whose job the app does itself. Profile changes go through the
 * account use cases, which validate the name and keep server-managed fields
 * out of reach; Better Auth's own `/update-user` would skip both.
 */
export const APP_OWNED_AUTH_PATHS = ['/update-user'] as const;

export type AuthHttpExposureFlags = {
  /** Better Auth base path. Defaults to `/api/auth`. */
  basePath?: string;
  /**
   * Expose Better Auth admin endpoints. Account creation stays CLI-only
   * (`pnpm auth:password create`), including when this flag is enabled.
   */
  adminEndpointsEnabled: boolean;
  /** Expose `/open-api/generate-schema` and the `/reference` page. */
  openApiEnabled: boolean;
};

const trimTrailingSlash = (value: string) => value.replace(/\/+$/, '');
const normalizePathname = (value: string) => {
  let normalized = '';
  let previousWasSlash = false;

  for (const char of value) {
    if (char === '/') {
      if (!previousWasSlash) normalized += char;
      previousWasSlash = true;
      continue;
    }

    normalized += char;
    previousWasSlash = false;
  }

  return normalized;
};

/**
 * True when `pathname` is exactly `prefix` or sits directly beneath it
 * (next character is a `/`). Avoids matching unrelated siblings such as
 * `/api/auth/administrate` against the `/api/auth/admin` prefix.
 */
const isUnderPrefix = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

export const isOperatorOnlyAuthPath = (path: string) =>
  OPERATOR_ONLY_AUTH_PATHS.some((prefix) => isUnderPrefix(path, prefix));

const isAppOwnedAuthPath = (path: string) =>
  APP_OWNED_AUTH_PATHS.some((prefix) => isUnderPrefix(path, prefix));

export const isBlockedBetterAuthHttpPath = (
  pathname: string,
  flags: AuthHttpExposureFlags
): boolean => {
  const normalizedPathname = normalizePathname(pathname);
  const basePath = trimTrailingSlash(
    flags.basePath ?? DEFAULT_BETTER_AUTH_BASE_PATH
  );
  if (normalizedPathname.startsWith(`${basePath}/`)) {
    const authPath = normalizedPathname.slice(basePath.length);
    if (isOperatorOnlyAuthPath(authPath) || isAppOwnedAuthPath(authPath)) {
      return true;
    }
  }
  if (
    !flags.adminEndpointsEnabled &&
    isUnderPrefix(normalizedPathname, `${basePath}/admin`)
  ) {
    return true;
  }

  if (
    !flags.openApiEnabled &&
    (isUnderPrefix(normalizedPathname, `${basePath}/open-api`) ||
      isUnderPrefix(normalizedPathname, `${basePath}/reference`))
  ) {
    return true;
  }

  return false;
};
