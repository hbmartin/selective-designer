import { makeTestSecret } from '@tests/support/test-secrets';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const importStorageConfig = () =>
  import('@/modules/kernel/infrastructure/config/storage');

describe('storage mode', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    for (const name of [
      'STORAGE_MODE',
      'LOCAL_STORAGE_DIR',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_HOST',
    ]) {
      vi.stubEnv(name, undefined);
    }
  });

  it.each([
    ['development', 'filesystem'],
    ['test', 'filesystem'],
    ['production', 's3'],
  ])('defaults to the right store in %s', async (nodeEnv, mode) => {
    const { getStorageMode } = await importStorageConfig();
    expect(getStorageMode({ NODE_ENV: nodeEnv })).toBe(mode);
  });

  it('treats a blank setting as unset', async () => {
    const { getStorageMode } = await importStorageConfig();
    expect(getStorageMode({ NODE_ENV: 'development', STORAGE_MODE: ' ' })).toBe(
      'filesystem'
    );
  });

  it('lets development opt in to a real bucket', async () => {
    const { getStorageMode } = await importStorageConfig();
    expect(
      getStorageMode({ NODE_ENV: 'development', STORAGE_MODE: 's3' })
    ).toBe('s3');
  });

  it('refuses the filesystem store in production', async () => {
    const { getStorageMode } = await importStorageConfig();
    expect(() =>
      getStorageMode({ NODE_ENV: 'production', STORAGE_MODE: 'filesystem' })
    ).toThrow(/STORAGE_MODE/u);
  });

  it('rejects an unknown mode', async () => {
    const { getStorageMode } = await importStorageConfig();
    expect(() =>
      getStorageMode({ NODE_ENV: 'development', STORAGE_MODE: 'minio' })
    ).toThrow(/STORAGE_MODE/u);
  });

  it('boots the filesystem store without any bucket settings', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { getFilesystemStorageConfig, validateStorageConfig } =
      await importStorageConfig();
    expect(() => validateStorageConfig()).not.toThrow();
    expect(getFilesystemStorageConfig().directory).toBe('.local-storage');
  });

  it('reads the store folder from LOCAL_STORAGE_DIR', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('LOCAL_STORAGE_DIR', '/tmp/selective-designer-objects');
    const { getFilesystemStorageConfig } = await importStorageConfig();
    expect(getFilesystemStorageConfig().directory).toBe(
      '/tmp/selective-designer-objects'
    );
  });

  it('still requires bucket settings when the bucket is selected', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('STORAGE_MODE', 's3');
    const { validateStorageConfig } = await importStorageConfig();
    expect(() => validateStorageConfig()).toThrow(/S3_ACCESS_KEY_ID/u);
  });
});

describe('provider and storage pairing', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  const live = {
    PROVIDER_MODE: 'live',
    FAL_KEY: makeTestSecret('fal-key'),
    BFL_API_KEY: makeTestSecret('bfl-key'),
  };

  it('refuses live providers with the filesystem store', async () => {
    const { validateProviderStoragePairing } =
      await import('@/modules/kernel/infrastructure/config/server');
    expect(() =>
      validateProviderStoragePairing({ NODE_ENV: 'development', ...live })
    ).toThrow(/STORAGE_MODE/u);
  });

  it.each([
    ['live providers with a bucket', { ...live, STORAGE_MODE: 's3' }],
    ['fake providers with the filesystem store', { PROVIDER_MODE: 'fake' }],
    ['fake providers with a bucket', { STORAGE_MODE: 's3' }],
  ])('accepts %s', async (_label, env) => {
    const { validateProviderStoragePairing } =
      await import('@/modules/kernel/infrastructure/config/server');
    expect(() =>
      validateProviderStoragePairing({ NODE_ENV: 'development', ...env })
    ).not.toThrow();
  });
});
