import { getManualMaskCleanup } from '../src/composition/manual-mask-cleanup';
import { getDefaultDbClient } from '../src/modules/kernel/backend';
import { unwrapStepResult } from '../src/modules/kernel/transport/workflow/step-result-mapper';
import { runManualMaskSweep } from '../src/modules/segmentation/backend';

const args = process.argv.slice(3);
if (args.length > 1 || (args.length === 1 && args[0] !== '--dry-run')) {
  console.error('Usage: pnpm segmentation:cleanup [--dry-run]');
  process.exitCode = 1;
} else {
  const cleanup = getManualMaskCleanup();
  try {
    const summary = await runManualMaskSweep(
      {
        cutoff: async () => cleanup.cutoff(),
        compactExpired: async (input) =>
          unwrapStepResult(await cleanup.compactExpired(input)),
        page: async (input) => {
          const result = await cleanup.page(input);
          if (result.isError()) throw result.getError();
          return result.get();
        },
      },
      args[0] === '--dry-run'
    );
    console.log(JSON.stringify(summary));
    if (summary.failed) process.exitCode = 1;
  } catch (error) {
    console.error(
      'Manual mask cleanup failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exitCode = 1;
  } finally {
    await getDefaultDbClient().$close();
  }
}
