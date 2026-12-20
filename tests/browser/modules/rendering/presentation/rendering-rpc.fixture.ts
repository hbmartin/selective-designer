import { vi } from 'vitest';

export const rpc = {
  source: vi.fn(),
  draft: vi.fn(),
  save: vi.fn(),
  preview: vi.fn(),
  single: vi.fn(),
  batch: vi.fn(),
};

export const server = {
  renderSourceGet: rpc.source,
  renderDraftGet: rpc.draft,
  renderDraftSave: rpc.save,
  renderPlanPreview: rpc.preview,
  renderSubmit: rpc.single,
  renderSubmitBatch: rpc.batch,
  renderDraftFromOriginal: vi.fn(),
  renderGet: vi.fn(),
  renderResultNameScheme: vi.fn(),
  renderResultPrefer: vi.fn(),
  renderResultRetry: vi.fn(),
  renderScorecardGet: vi.fn(),
  rendersGet: vi.fn(),
};
