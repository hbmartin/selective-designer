import { start } from 'workflow/api';

import { manualMaskCleanupWorkflow } from '@/modules/segmentation/workflows/backend';

export const scheduleManualMaskCleanup = async () => {
  await start(manualMaskCleanupWorkflow, []);
};
