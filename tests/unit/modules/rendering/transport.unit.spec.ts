import { describe, expect, it } from 'vitest';

import { zSubmitBatchInput } from '@/modules/rendering/testing';

const batch = (overrides: Record<string, unknown> = {}) => ({
  imageId: 'base-1',
  revision: 1,
  placementEditId: 'e1',
  optionItemIds: ['chair-a', 'chair-b'],
  ...overrides,
});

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
