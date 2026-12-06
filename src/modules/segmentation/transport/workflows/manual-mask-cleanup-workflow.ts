import { lazyModule } from '@/modules/kernel/transport/workflow/lazy-module';
import { unwrapStepResult } from '@/modules/kernel/transport/workflow/step-result-mapper';

import { runManualMaskSweep } from '../manual-mask-sweep';
import type { ManualMaskCleanupPageInput } from '../../application/use-cases/manual-mask-cleanup';

const loadModule = lazyModule(
  () => import('@/composition/manual-mask-cleanup')
);

async function cutoffStep() {
  'use step';
  return (await loadModule()).getManualMaskCleanup().cutoff();
}

async function pageStep(input: ManualMaskCleanupPageInput) {
  'use step';
  return unwrapStepResult(
    await (await loadModule()).getManualMaskCleanup().page(input)
  );
}

async function compactExpiredStep(input: { before: number; dryRun: boolean }) {
  'use step';
  return unwrapStepResult(
    await (await loadModule()).getManualMaskCleanup().compactExpired(input)
  );
}

export async function manualMaskCleanupWorkflow() {
  'use workflow';
  return runManualMaskSweep(
    { cutoff: cutoffStep, compactExpired: compactExpiredStep, page: pageStep },
    false
  );
}
