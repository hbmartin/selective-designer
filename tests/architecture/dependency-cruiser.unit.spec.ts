import { cruise } from 'dependency-cruiser';
import extractDepcruiseOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Dependency-cruiser walks the whole source tree. On a shared CI runner under
// coverage it has taken longer than 15 seconds, so leave generous room.
const DEPCRUISE_TEST_TIMEOUT_MS = 60_000;

describe('dependency-cruiser architecture rules', () => {
  it(
    'has zero dependency violations',
    async () => {
      const options = await extractDepcruiseOptions(
        path.resolve(process.cwd(), '.dependency-cruiser.cjs')
      );
      const result = await cruise(['src'], options);

      expect(result.exitCode).toBe(0);
    },
    DEPCRUISE_TEST_TIMEOUT_MS
  );

  it('scopes kernel module regex exceptions to the kernel path segment', () => {
    const config = readFileSync(
      path.resolve(process.cwd(), '.dependency-cruiser.cjs'),
      'utf8'
    );

    expect(config).not.toContain('(?!kernel)');
    expect(config).toContain('(?!kernel/)');
  });
});
