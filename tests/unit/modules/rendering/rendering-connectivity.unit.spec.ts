import { afterEach, expect, it, vi } from 'vitest';

vi.unmock('@/platform/env/client');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  { dev: true, optIn: 'true', origin: 'http://localhost:3103', allowed: true },
  { dev: true, optIn: 'true', origin: 'http://[::1]:3103', allowed: true },
  {
    dev: true,
    optIn: undefined,
    origin: 'http://localhost:3103',
    allowed: false,
  },
  {
    dev: false,
    optIn: 'true',
    origin: 'http://localhost:3103',
    allowed: false,
  },
  {
    dev: true,
    optIn: 'true',
    origin: 'https://app.example.com',
    allowed: false,
  },
])(
  'requires a loopback development opt-in while offline ($dev, $optIn, $origin)',
  async ({ dev, optIn, origin, allowed }) => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', dev ? 'development' : 'production');
    vi.stubEnv('VITE_BASE_URL', 'http://localhost:3103');
    vi.stubEnv('VITE_S3_BUCKET_URL', 'http://localhost:9000/default');
    vi.stubEnv('VITE_RENDERING_ALLOW_OFFLINE_LOOPBACK', optIn);
    vi.stubGlobal('window', { location: { origin } });
    const { onlineManager } = await import('@tanstack/react-query');
    const { allowRenderingOfflineLoopback } =
      await import('@/composition/rendering-client');
    const { canReachRenderingServer } =
      await import('@/modules/rendering/presentation/editor/rendering-connectivity');
    const online = vi.spyOn(onlineManager, 'isOnline').mockReturnValue(false);

    try {
      expect(canReachRenderingServer(allowRenderingOfflineLoopback())).toBe(
        allowed
      );
      online.mockReturnValue(true);
      expect(canReachRenderingServer(allowRenderingOfflineLoopback())).toBe(
        true
      );
    } finally {
      online.mockRestore();
    }
  }
);
