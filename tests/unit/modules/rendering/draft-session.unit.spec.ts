import { assert, describe, expect, it } from 'vitest';

import {
  acknowledgeDraftSave,
  createDraftStore,
  setPrompt,
} from '@/modules/rendering/testing';

describe('draft save acknowledgments', () => {
  const base = { revision: 7, loadVersion: 0 };
  const firstSave = { base, version: 1, revision: 8 };

  it.each([
    {
      scenario: 'the sent edit is still current',
      version: 1,
      savedVersion: 0,
      expected: 1,
    },
    {
      scenario: 'a newer edit is pending',
      version: 2,
      savedVersion: 0,
      expected: 1,
    },
    {
      scenario: 'an earlier save is confirmed late',
      version: 3,
      savedVersion: 2,
      expected: 2,
    },
  ])(
    'records only confirmed progress when $scenario',
    ({ version, savedVersion, expected }) => {
      const current = Object.freeze({ ...base, version, savedVersion });
      expect(acknowledgeDraftSave(current, firstSave)).toEqual({
        revision: 8,
        savedVersion: expected,
      });
    }
  );

  it.each([
    {
      scenario: 'a new server revision',
      revision: 9,
      loadVersion: 0,
      version: 2,
    },
    {
      scenario: 'a reload of the same revision',
      revision: 7,
      loadVersion: 1,
      version: 2,
    },
    {
      scenario: 'a version that has never existed',
      revision: 7,
      loadVersion: 0,
      version: 0,
    },
  ])(
    'ignores a result invalidated by $scenario',
    ({ revision, loadVersion, version }) => {
      const current = { revision, loadVersion, version, savedVersion: 0 };
      expect(acknowledgeDraftSave(current, firstSave)).toBe(current);
    }
  );

  it.each(['edit', 'undo', 'redo'] as const)(
    'keeps the document and history after an intervening %s',
    (action) => {
      const store = createDraftStore({
        editSet: { edits: [], prompt: '' },
        revision: 7,
      });
      const { apply, undo, redo, send } = store.getState();
      apply(setPrompt('A'));
      const sent = store.getState();
      send({ type: 'debounce', version: sent.version });
      const write = store.getState().write;
      assert(write);
      send({ type: 'dispatch', write });
      const changes = {
        edit: () => apply(setPrompt('B')),
        undo,
        redo: () => {
          undo();
          redo();
        },
      };
      changes[action]();

      const current = store.getState();
      const draft = { editSet: sent.editSet, revision: 8 };
      send({ type: 'reply', write, result: 'saved', draft });
      expect(store.getState()).toEqual({
        ...current,
        confirmed: draft,
        head: draft,
        dispatched: false,
        write: null,
        revision: 8,
        savedVersion: sent.version,
      });
      expect(store.getState().savedVersion).toBeLessThan(current.version);
    }
  );
});
