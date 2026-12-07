import { useState } from 'react';

import { createDialogHandle } from '@/platform/components/ui/dialog-handle';

import type { ItemId } from '@/modules/kernel/domain/ids';

import type { ItemView } from '../application/use-cases/item-view';

/** The item an editing session is for, and the images it started from. */
export type CutoutSession = {
  itemId: ItemId;
  photoUrl: string;
  cutoutUrl: string | null;
};

/** An item's trigger keeps this DOM id in whichever group its card is. */
export const cutoutTriggerId = (itemId: ItemId) => `cutout-editor-${itemId}`;

/**
 * State for the one cut-out editor of a mood board. Keep it above the item
 * cards: a refresh that changes an item's category renders its card again in
 * another group, and an editor inside the card would close mid-edit, losing
 * its strokes and any save in progress.
 */
export const useCutoutEditor = () => {
  const [handle] = useState(() => createDialogHandle());
  // The session is set when the dialog opens. The item's signed URLs change
  // whenever the moodboard refetches; loading from the live item would then
  // reload the images mid-edit and discard the strokes. It outlives the close
  // so that focus can find the item's card afterwards.
  const [state, setState] = useState<{
    open: boolean;
    session: CutoutSession | null;
  }>({ open: false, session: null });
  return {
    handle,
    ...state,
    start: (item: ItemView) =>
      setState({
        open: true,
        session: {
          itemId: item.id,
          photoUrl: item.photoUrl,
          cutoutUrl: item.cutoutUrl,
        },
      }),
    /** Closes the editor, or only the given session if it is still open. */
    close: (session?: CutoutSession) =>
      setState((current) =>
        session && session !== current.session
          ? current
          : { ...current, open: false }
      ),
  };
};

export type CutoutEditor = ReturnType<typeof useCutoutEditor>;
