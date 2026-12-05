export const LOCAL_DATABASE_HOST: string;
export const LOCAL_DATABASE_PORT: number;
export const LOCAL_DATABASE_DIRECTORY: string;
export const LOCAL_DATABASE_URL: string;
export function isLocalDatabaseUrl(value: unknown): boolean;
export function usesLocalDatabase(
  env: Record<string, string | undefined>
): boolean;
