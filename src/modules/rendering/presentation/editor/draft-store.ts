import { createStore } from 'zustand/vanilla';

import {
  acknowledgeDraftSave,
  type DraftSaveAcknowledgment,
} from './draft-session';
import type { Edit, EditSet } from '../../domain/edit-set';
import type { Draft } from '../../domain/render';

const HISTORY_LIMIT = 100;

export type DraftStoreState = {
  editSet: EditSet;
  conflict: Draft | null;
  compare: (draft: Draft) => void;
  /** Server revision the local edit set is based on. */
  revision: number;
  past: EditSet[];
  future: EditSet[];
  /** Increments on every local change; autosave compares it with `savedVersion`. */
  version: number;
  savedVersion: number;
  loadVersion: number;
  selectedEditId: string | null;
  load: (draft: { editSet: EditSet; revision: number }) => void;
  apply: (update: (editSet: EditSet) => EditSet) => void;
  undo: () => void;
  redo: () => void;
  markSaved: (saved: DraftSaveAcknowledgment) => void;
  select: (editId: string | null) => void;
};

export type DraftStore = ReturnType<typeof createDraftStore>;
export type DraftSnapshot = Pick<
  DraftStoreState,
  'version' | 'savedVersion' | 'revision'
>;

export const matchesDraftSnapshot = (
  current: DraftSnapshot,
  snapshot: DraftSnapshot
) =>
  current.version === snapshot.version &&
  current.savedVersion === snapshot.savedVersion &&
  current.revision === snapshot.revision;

/** Local draft with undo/redo; one store per editor instance. */
export const createDraftStore = (initial: {
  editSet: EditSet;
  revision: number;
}) =>
  createStore<DraftStoreState>()((set, get) => ({
    editSet: initial.editSet,
    conflict: null,
    compare: (draft) =>
      set((state) =>
        draft.revision > (state.conflict?.revision ?? state.revision)
          ? { conflict: draft }
          : state
      ),
    revision: initial.revision,
    past: [],
    future: [],
    version: 0,
    savedVersion: 0,
    loadVersion: 0,
    selectedEditId: null,
    load: (draft) =>
      set((state) => ({
        editSet: draft.editSet,
        conflict: null,
        revision: draft.revision,
        past: [],
        future: [],
        version: state.version + 1,
        savedVersion: state.version + 1,
        loadVersion: state.loadVersion + 1,
        selectedEditId: draft.editSet.edits.some(
          (e) => e.id === state.selectedEditId
        )
          ? state.selectedEditId
          : null,
      })),
    apply: (update) => {
      const current = get().editSet;
      const next = update(current);
      if (next === current) return;
      set((state) => ({
        editSet: next,
        past: [...state.past, current].slice(-HISTORY_LIMIT),
        future: [],
        version: state.version + 1,
      }));
    },
    undo: () => {
      const { past, editSet } = get();
      const previous = past.at(-1);
      if (!previous) return;
      set((state) => ({
        editSet: previous,
        past: past.slice(0, -1),
        future: [editSet, ...state.future],
        version: state.version + 1,
      }));
    },
    redo: () => {
      const { future, editSet } = get();
      const [next, ...rest] = future;
      if (!next) return;
      set((state) => ({
        editSet: next,
        past: [...state.past, editSet],
        future: rest,
        version: state.version + 1,
      }));
    },
    markSaved: (saved) =>
      set((state) => {
        const next = acknowledgeDraftSave(state, saved);
        if (next === state) return state;
        return {
          ...next,
          conflict:
            state.conflict && state.conflict.revision > next.revision
              ? state.conflict
              : null,
        };
      }),
    select: (editId) => set({ selectedEditId: editId }),
  }));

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
