import { getAccountingConfig } from './accounting';
import {
  getAiProvidersConfig,
  validateAiProvidersBuildConfig,
} from './ai-providers';
import { getAuthConfig } from './auth';
import { getDatabaseConfig, getMigrationDatabaseConfig } from './database';
import { getEmailConfig, getResendWebhookConfig } from './email';
import { shouldSkipEnvValidation } from './env-schema';
import { getHttpConfig } from './http';
import { getLoggerConfig } from './logger';
import { getRedisConfig, validateSessionStoreConfig } from './redis';
import { getStorageMode, validateStorageConfig } from './storage';
import { getTelemetryConfig } from './telemetry';
import { getBrowserObjectStorageOrigin } from '../storage/create-object-storage';
import { ConfigurationError } from '../../domain/errors/configuration-error';

function validateInfrastructureConfig() {
  getAccountingConfig();
  getAuthConfig();
  getDatabaseConfig();
  getEmailConfig();
  getResendWebhookConfig();
  getHttpConfig();
  getLoggerConfig();
  getRedisConfig();
  validateStorageConfig();
  getTelemetryConfig();
}

/**
 * Live providers download request inputs from signed URLs, and the filesystem
 * store only issues URLs on this machine.
 */
export function validateProviderStoragePairing(
  source?: Record<string, unknown>
) {
  if (
    getAiProvidersConfig(source).mode === 'live' &&
    getStorageMode(source) !== 's3'
  ) {
    throw new ConfigurationError(
      'Invalid environment configuration: STORAGE_MODE',
      {
        details: {
          issues: [
            {
              field: 'STORAGE_MODE',
              message: 'PROVIDER_MODE=live requires STORAGE_MODE=s3',
            },
          ],
        },
      }
    );
  }
}

export function validateServerConfig() {
  if (shouldSkipEnvValidation()) return;
  validateInfrastructureConfig();
  validateProviderStoragePairing();
  validateSessionStoreConfig();
  getBrowserObjectStorageOrigin();
}

/** Check hosted runtime prerequisites before a build can change the database. */
export function validateHostedRuntimeConfig() {
  validateSessionStoreConfig();
  getBrowserObjectStorageOrigin();
}

export function validateServerBuildConfig() {
  if (shouldSkipEnvValidation()) return;
  validateInfrastructureConfig();
  validateAiProvidersBuildConfig();
}

/** Validate maintenance connection settings without opening a connection. */
export function validateMigrationConfig(): void {
  getMigrationDatabaseConfig();
}
