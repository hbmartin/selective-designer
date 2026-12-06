import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  scheduleRender: vi.fn(async () => {}),
  scheduleMasks: vi.fn(async () => {}),
  secret: 'synthetic-cron-authority-secret', // pragma: allowlist secret
}));
vi.mock('@/composition/render-output-cleanup-scheduler', () => ({
  scheduleRenderOutputCleanup: state.scheduleRender,
}));
vi.mock('@/composition/manual-mask-cleanup-scheduler', () => ({
  scheduleManualMaskCleanup: state.scheduleMasks,
}));
vi.mock('@/modules/kernel/backend', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAccountingConfig: () => ({ cronSecret: state.secret }),
}));
import { Route as renderCleanup } from '@/routes/api/internal.rendering.cleanup';
import { Route as maskCleanup } from '@/routes/api/internal.segmentation.cleanup';

const cleanupRoutes = [
  {
    url: 'http://localhost/api/internal/rendering/cleanup',
    handlers: renderCleanup.options.server!.handlers,
    outcome: 'render_cleanup_scheduled',
    schedule: state.scheduleRender,
  },
  {
    url: 'http://localhost/api/internal/segmentation/cleanup',
    handlers: maskCleanup.options.server!.handlers,
    outcome: 'mask_cleanup_scheduled',
    schedule: state.scheduleMasks,
  },
];

describe.each(cleanupRoutes)(
  'cleanup cron endpoint $url',
  ({ url, handlers, outcome, schedule }) => {
    const handler = (
      handlers as {
        GET: (context: { request: Request }) => Promise<Response>;
      }
    ).GET;
    beforeEach(() => vi.clearAllMocks());
    it('owns its scheduled response after common cron authority validation', async () => {
      const response = await handler({
        request: new Request(url, {
          headers: { authorization: `Bearer ${state.secret}` },
        }),
      });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ type: outcome });
      expect(schedule).toHaveBeenCalledOnce();
    });
    it('rejects missing authority without dispatching', async () => {
      const response = await handler({ request: new Request(url) });
      expect(response.status).toBe(401);
      expect(schedule).not.toHaveBeenCalled();
    });
  }
);
