import { AppError } from '@/modules/kernel';

import type {
  ManualMaskCleanupPage,
  ManualMaskCleanupPageInput,
} from '../application/use-cases/manual-mask-cleanup';

export async function runManualMaskSweep(
  operations: {
    cutoff: () => Promise<number>;
    page: (input: ManualMaskCleanupPageInput) => Promise<ManualMaskCleanupPage>;
  },
  dryRun: boolean
) {
  const cutoff = await operations.cutoff();
  const summary = {
    dryRun,
    scanned: 0,
    completed: 0,
    failed: 0,
    unknown: 0,
    protected: 0,
  };
  for (const kind of ['staged', 'final'] as const) {
    const seen = new Set<string>();
    let after: string | undefined;
    do {
      // oxlint-disable-next-line no-await-in-loop -- a page supplies the next cursor.
      const page = await operations.page({ kind, cutoff, after, dryRun });
      summary.scanned += page.scanned;
      summary.completed += page.completed;
      summary.failed += page.failed;
      summary.unknown += page.unknown;
      summary.protected += page.protected;
      after = page.nextCursor;
      if (after && seen.has(after))
        throw new AppError({
          code: 'MANUAL_MASK_LIST_CURSOR_REPEATED',
          category: 'system',
          status: 502,
          message: 'Manual mask listing cursor repeated',
        });
      if (after) seen.add(after);
    } while (after);
  }
  return summary;
}
