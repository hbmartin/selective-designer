import type { FractionalBox } from '../../domain/edit-set';

/** A mood-board item as the editor needs it (supplied by the composer). */
export type EditorItem = {
  id: string;
  name: string;
  kind: 'product' | 'extract' | 'swatch';
  category: string;
  /** Cut-out for products/extracts, photo for swatches. */
  imageUrl: string;
  imageSize: { width: number; height: number } | null;
  ready: boolean;
};

/** A region on the render source (supplied by the composer). */
export type EditorRegion = {
  id: string;
  label: string;
  box: FractionalBox;
  isSuggestion: boolean;
};

export type EditorTool = 'select' | 'click' | 'lasso' | 'brush';

export type FractionalPoint = { x: number; y: number };

export type DraftReloadFailure = {
  type: 'reload_failed';
  stage: 'fetch' | 'apply' | 'unexpected';
  revision: number;
};

export type DraftReloadOutcome =
  | { type: 'applied'; loadVersion: number; changed: boolean }
  | { type: 'superseded' }
  | DraftReloadFailure;

export type DraftReloadFeedback = Omit<DraftReloadFailure, 'stage'> & {
  stage: DraftReloadFailure['stage'] | 'conflict';
  attempt: number;
  repeated: boolean;
  retrySuperseded?: true;
};

export const ITEM_DRAG_TYPE = 'application/x-selective-designer-item';
