import { Result } from '@bloodyowl/boxed';
import { createAuthenticatedContext } from '@tests/server/test-utils';
import { describe, expect, it } from 'vitest';

import type { RenderingUseCases } from '@/modules/rendering';
import {
  createRenderingHandlers,
  zSubmitBatchInput,
} from '@/modules/rendering/testing';

const batch = (overrides: Record<string, unknown> = {}) => ({
  imageId: 'base-1',
  revision: 1,
  placementEditId: 'e1',
  optionItemIds: ['chair-a', 'chair-b'],
  ...overrides,
});

it.each(['batch_placement_missing', 'draft_out_of_date'] as const)(
  'preserves the %s batch response',
  async (type) => {
    const submitBatch: RenderingUseCases['submitBatch'] = async () =>
      Result.Ok({ type });
    const handlers = createRenderingHandlers({
      getUseCases: () => ({ submitBatch }) as RenderingUseCases,
    });
    await expect(
      handlers.submitBatch(
        createAuthenticatedContext(),
        zSubmitBatchInput().parse(batch())
      )
    ).resolves.toEqual({ type });
  }
);

describe('submit batch input', () => {
  it('trims the placement edit id like draft edit ids', () => {
    const parsed = zSubmitBatchInput().parse(
      batch({ placementEditId: '  e1  ' })
    );
    expect(parsed.placementEditId).toBe('e1');
  });

  it('rejects duplicate options, which would bill identical renders', () => {
    const parsed = zSubmitBatchInput().safeParse(
      batch({ optionItemIds: ['chair-a', 'chair-b', 'chair-a'] })
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
      'duplicate_batch_options',
    ]);
  });

  it('rejects options that only differ by surrounding whitespace', () => {
    expect(
      zSubmitBatchInput().safeParse(
        batch({ optionItemIds: ['chair-a', ' chair-a '] })
      ).success
    ).toBe(false);
  });
});
