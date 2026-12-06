import { createFileRoute } from '@tanstack/react-router';

import { scheduleManualMaskCleanup } from '@/composition/manual-mask-cleanup-scheduler';
import {
  getAccountingConfig,
  hasCronAuthority,
} from '@/modules/kernel/backend';

export const Route = createFileRoute('/api/internal/segmentation/cleanup')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!hasCronAuthority(request, getAccountingConfig().cronSecret))
          return new Response('Unauthorized', { status: 401 });
        await scheduleManualMaskCleanup();
        return Response.json(
          { type: 'mask_cleanup_scheduled' },
          { status: 202 }
        );
      },
    },
  },
});
