import { createStore } from 'zustand/vanilla';

import {
  type DraftEffect,
  type DraftEvent,
  type DraftSession,
  initialDraftSession,
  transitionDraft,
} from './draft-session';
import type { Edit, EditSet } from '../../domain/edit-set';

export type DraftStoreState = DraftSession & {
  send: (
    event: DraftEvent,
    observerFailed?: (error: unknown) => void
  ) => DraftEffect[];
  load: (draft: DraftSession['confirmed']) => void;
  apply: (update: (value: EditSet) => EditSet) => void;
  undo: () => void;
  redo: () => void;
  select: (id: string | null) => void;
};
export type DraftStore = ReturnType<typeof createDraftStore>;

/** One session per mounted editor. Subscribers see the decision before any effect runs. */
export const createDraftStore = (initial: DraftSession['confirmed']) =>
  createStore<DraftStoreState>()((set, get) => {
    const send = (
      event: DraftEvent,
      observerFailed?: (error: unknown) => void
    ) => {
      const current = get();
      const { state, effects } = transitionDraft(current, event);
      if (state !== current) {
        try {
          set(state);
        } catch (error) {
          if (!observerFailed || get() === current) throw error;
          observerFailed(error);
        }
      }
      return effects;
    };
    return {
      ...initialDraftSession(initial),
      send,
      load: (draft) => send({ type: 'load', draft }),
      apply: (update) => send({ type: 'edit', editSet: update(get().editSet) }),
      undo: () => send({ type: 'undo' }),
      redo: () => send({ type: 'redo' }),
      select: (id) => send({ type: 'select', id }),
    };
  });

// ---- Pure edit-set helpers ---------------------------------------------

export const newEditId = () => `e_${crypto.randomUUID().slice(0, 8)}`;

export const addEdit =
  (edit: Edit) =>
  (editSet: EditSet): EditSet => ({
    ...editSet,
    edits: [...editSet.edits, edit],
  });

export const updateEdit =
  (editId: string, update: (edit: Edit) => Edit) =>
  (editSet: EditSet): EditSet => ({
    ...editSet,
    edits: editSet.edits.map((edit) =>
      edit.id === editId ? update(edit) : edit
    ),
  });

export const removeEdit =
  (editId: string) =>
  (editSet: EditSet): EditSet => ({
    ...editSet,
    edits: editSet.edits.filter((edit) => edit.id !== editId),
  });

export const setPrompt =
  (prompt: string) =>
  (editSet: EditSet): EditSet =>
    editSet.prompt === prompt ? editSet : { ...editSet, prompt };
