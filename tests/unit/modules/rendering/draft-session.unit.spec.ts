import { fc, PROPERTY_DEFAULTS } from '@tests/support/property-testing';
import { assert, describe, expect, it } from 'vitest';

import {
  acknowledgeDraftSave,
  canDebounce,
  canDispatch,
  createDraftStore,
  type DraftEvent,
  initialDraftSession,
  setPrompt,
  transitionDraft,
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

const draft = (revision: number, prompt: string) => ({
  revision,
  editSet: {
    edits: [{ kind: 'removal' as const, id: 'a', regionId: 'door', note: '' }],
    prompt,
  },
});
const session = () => {
  let state = initialDraftSession(draft(7, 'original'));
  const send = (event: DraftEvent) => {
    const decision = transitionDraft(state, event);
    state = decision.state;
    return decision.effects;
  };
  const edit = (prompt: string) =>
    send({ type: 'edit', editSet: draft(7, prompt).editSet });
  const debounce = () => send({ type: 'debounce', version: state.version });
  const dispatch = () => {
    const { write } = state;
    assert(write && canDispatch(state, write));
    send({ type: 'dispatch', write });
    return write;
  };
  const reject = () => {
    send({ type: 'request', intent: { type: 'review' } });
    const { review } = state;
    assert(review);
    send({ type: 'rejected', review });
    assert(state.read);
    return state.read;
  };
  return { get: () => state, send, edit, debounce, dispatch, reject };
};

describe('draft session decisions', () => {
  it('finishes a joined leave once when the save completes before recovery', () => {
    const { get, send, edit, debounce, dispatch } = session();
    send({ type: 'request', intent: { type: 'review' } });
    const review = get().review;
    assert(review);
    send({ type: 'cancel' });
    edit('A');
    debounce();
    const write = dispatch();
    send({ type: 'rejected', review });
    const read = get().read;
    assert(read);
    const id = Symbol();
    send({ type: 'request', intent: { type: 'leave', id } });
    expect(
      send({ type: 'reply', write, result: 'saved', draft: draft(8, 'A') })
    ).toEqual([]);
    expect(get().permitLeave).toBeNull();
    expect(
      send({ type: 'readDone', read, draft: draft(7, 'original') })
    ).toEqual([]);
    expect(get()).toMatchObject({
      permitLeave: id,
      intent: null,
      revision: 8,
      savedVersion: 1,
    });
  });

  it.each([
    { intent: { type: 'review' }, outcome: 'success' },
    { intent: { type: 'review' }, outcome: 'failure' },
    { intent: { type: 'leave', id: Symbol() }, outcome: 'success' },
    { intent: { type: 'leave', id: Symbol() }, outcome: 'failure' },
  ] as const)(
    'disconnect cancels $intent.type but keeps queued B after A $outcome',
    ({ intent, outcome }) => {
      const { send, edit, debounce, dispatch, get } = session();
      edit('A');
      debounce();
      const write = dispatch();
      edit('B');
      debounce();
      send({ type: 'request', intent });
      send({ type: 'disconnect' });
      const effects =
        outcome === 'success'
          ? send({
              type: 'reply',
              write,
              result: 'saved',
              draft: draft(8, 'A'),
            })
          : send({
              type: 'writeFailed',
              write,
              transient: true,
              offline: true,
            });
      const revision = outcome === 'success' ? 8 : 7;
      const pending = get().write;
      expect(effects).toMatchObject([
        { type: 'write', write: { version: 2, revision } },
      ]);
      assert(pending);
      send({
        type: 'writeFailed',
        write: pending,
        transient: false,
        offline: true,
      });
      expect(send({ type: 'reconnect' })).toMatchObject([
        { type: 'write', write: { revision, editSet: { prompt: 'B' } } },
      ]);
      const retry = dispatch();
      expect(send({ type: 'reconnect' })).toEqual([]);
      send({
        type: 'reply',
        write: retry,
        result: 'saved',
        draft: draft(revision + 1, 'B'),
      });
      expect(get()).toMatchObject({
        savedVersion: 2,
        review: null,
        intent: null,
        permitLeave: null,
      });
    }
  );

  it.each(['before failure', 'after failure', 'recovery read'] as const)(
    'recognizes a lost save from a newer server observation (%s) without acknowledging B',
    (timing) => {
      const { get, send, edit, debounce, dispatch } = session();
      send({ type: 'request', intent: { type: 'review' } });
      const review = get().review;
      assert(review);
      send({ type: 'cancel' });
      edit(' A ');
      debounce();
      const write = dispatch();
      edit('B');
      const observed = draft(8, 'A');
      if (timing === 'before failure') {
        debounce();
        send({ type: 'head', draft: observed });
      }
      send({ type: 'writeFailed', write, offline: false, transient: true });
      if (timing === 'after failure') send({ type: 'head', draft: observed });
      if (timing === 'recovery read') {
        send({ type: 'rejected', review });
        const read = get().read;
        assert(read);
        send({ type: 'readDone', read, draft: observed });
      }
      expect(get()).toMatchObject({
        conflict: null,
        version: 2,
        savedVersion: 1,
        revision: 8,
        editSet: { prompt: 'B' },
      });
      debounce();
      expect(dispatch()).toMatchObject({ revision: 8, version: 2 });
    }
  );

  it('resumes the due save of B when A appears just before dispatch', () => {
    const { get, send, edit, debounce, dispatch } = session();
    edit('A');
    debounce();
    send({
      type: 'writeFailed',
      write: dispatch(),
      offline: false,
      transient: true,
    });
    edit('B');
    debounce();
    const pending = get().write;
    assert(pending);
    send({ type: 'head', draft: draft(8, 'A') });
    expect(canDispatch(get(), pending)).toBe(false);
    expect(
      send({
        type: 'writeFailed',
        write: pending,
        offline: false,
        transient: false,
      })
    ).toMatchObject([{ type: 'write', write: { version: 2, revision: 8 } }]);
    expect(get().savedVersion).toBe(1);
    expect(dispatch().editSet.prompt).toBe('B');
  });

  it('never infers a lost save across an intervening revision', () => {
    const { get, send, edit, debounce, dispatch } = session();
    edit('A');
    debounce();
    send({
      type: 'writeFailed',
      write: dispatch(),
      offline: false,
      transient: true,
    });
    edit('B');
    const remote = draft(9, 'A');
    expect(send({ type: 'head', draft: remote })).toEqual([]);
    expect(get()).toMatchObject({
      conflict: remote,
      savedVersion: 0,
      write: null,
    });
  });

  it('acknowledges only A and coalesces queued edits over revision 8', () => {
    const { send, edit, debounce, dispatch, get } = session();
    edit('A');
    debounce();
    const write = dispatch();
    edit('B');
    edit('B revised');
    expect(debounce()).toEqual([]);
    const effects = send({
      type: 'reply',
      result: 'saved',
      write,
      draft: draft(8, 'A'),
    });
    expect(get()).toMatchObject({
      version: 3,
      savedVersion: 1,
      revision: 8,
      editSet: { prompt: 'B revised' },
    });
    expect(get().past.map(({ prompt }) => prompt)).toEqual([
      'original',
      'A',
      'B',
    ]);
    expect(effects).toMatchObject([
      {
        type: 'write',
        write: { revision: 8, version: 3, editSet: { prompt: 'B revised' } },
      },
    ]);
    expect(
      send({ type: 'reply', result: 'saved', write, draft: draft(8, 'A') })
    ).toEqual([]);
    expect(dispatch().revision).toBe(8);
  });

  it.each([false, true])(
    'reconciles normalized A after losing its reply, with newer edits = %s',
    (newer) => {
      const { send, edit, debounce, dispatch, get } = session();
      edit('  A  ');
      debounce();
      const original = dispatch();
      send({
        type: 'writeFailed',
        write: original,
        offline: false,
        transient: true,
      });
      if (newer) edit('B');
      send({ type: 'retry' });
      const effects = send({
        type: 'reply',
        result: 'conflict',
        write: dispatch(),
        draft: draft(8, 'A'),
      });
      expect(get()).toMatchObject({
        savedVersion: 1,
        revision: 8,
        conflict: null,
        editSet: { prompt: newer ? 'B' : '  A  ' },
      });
      expect(effects).toMatchObject(
        newer ? [{ type: 'write', write: { revision: 8, version: 2 } }] : []
      );
    }
  );

  it('requires a fresh comparison when 9 overtakes A and 10 overtakes the comparison', () => {
    const { send, edit, debounce, dispatch, get } = session();
    edit('A');
    debounce();
    const write = dispatch();
    edit('B');
    debounce();
    const remote = draft(9, 'C');
    send({ type: 'head', draft: remote });
    expect(
      send({ type: 'reply', result: 'saved', write, draft: draft(8, 'A') })
    ).toEqual([]);
    expect(get()).toMatchObject({
      conflict: remote,
      editSet: { prompt: 'B' },
      savedVersion: 1,
    });
    const choice = {
      type: 'resolve',
      choice: 'mine',
      version: 2,
      remote,
    } as const;
    const before = get();
    expect(transitionDraft(before, choice).effects).toMatchObject([
      { type: 'write', write: { revision: 9, replace: true } },
    ]);
    const latest = draft(10, 'D');
    send({ type: 'head', draft: latest });
    expect(send(choice)).toEqual([]);
    expect(send({ ...choice, choice: 'saved' })).toEqual([]);
    expect(send({ ...choice, remote: latest })).toMatchObject([
      { type: 'write', write: { revision: 10 } },
    ]);
  });

  it('refreshes from 9 even when the independent read returned 8', () => {
    const { send, reject, get } = session();
    const read = reject();
    expect(get().review).toBeNull();
    const head = draft(9, 'C');
    send({ type: 'head', draft: head });
    expect(send({ type: 'readDone', read, draft: draft(8, 'A') })).toEqual([
      { type: 'adopt', draft: head, read },
    ]);
    send({ type: 'load', draft: head });
    expect(get()).toMatchObject({ revision: 9, review: null, read: null });
  });

  it('keeps a newer failed recovery visible and protects edits until reload succeeds', () => {
    const { send, reject, get, edit, debounce } = session();
    const read = reject();
    send({ type: 'readFailed', read, stage: 'fetch' });
    edit('local');
    send({ type: 'retryRead' });
    const retry = get().read;
    assert(retry);
    send({ type: 'readFailed', read: retry, stage: 'fetch' });
    expect(send({ type: 'readDone', read, draft: draft(8, 'old') })).toEqual(
      []
    );
    expect(get().failure).toEqual({
      stage: 'fetch',
      attempt: 2,
      repeated: true,
    });
    expect(debounce()).toEqual([]);
    expect(send({ type: 'request', intent: { type: 'review' } })).toEqual([]);
    expect(get().review).toBeNull();
    send({ type: 'retryRead' });
    const next = get().read;
    assert(next);
    const remote = draft(9, 'changed');
    expect(send({ type: 'readDone', read: next, draft: remote })).toEqual([]);
    expect(get()).toMatchObject({
      conflict: remote,
      failure: null,
      editSet: { prompt: 'local' },
    });
  });

  it('ignores a late failure after replacing the document and starting a new save', () => {
    const { send, reject, get, edit, debounce, dispatch } = session();
    const read = reject();
    send({ type: 'readFailed', read, stage: 'fetch' });
    send({ type: 'retryRead' });
    const retry = get().read;
    assert(retry);
    send({ type: 'load', draft: draft(9, 'new base') });
    edit('new draft');
    debounce();
    const write = dispatch();
    expect(send({ type: 'readFailed', read: retry, stage: 'fetch' })).toEqual(
      []
    );
    send({
      type: 'reply',
      write,
      result: 'saved',
      draft: draft(10, 'new draft'),
    });
    expect(get()).toMatchObject({
      revision: 10,
      failure: null,
      write: null,
      editSet: { prompt: 'new draft' },
    });
  });

  it.each(['saved', 'conflict'] as const)(
    'canceling a joined leave stays canceled after %s',
    (result) => {
      const { send, edit, debounce, dispatch, get } = session();
      edit('A');
      debounce();
      const write = dispatch();
      expect(
        send({ type: 'request', intent: { type: 'leave', id: Symbol() } })
      ).toEqual([]);
      send({ type: 'cancel' });
      const remote = draft(8, result === 'saved' ? 'A' : 'C');
      expect(send({ type: 'reply', write, result, draft: remote })).toEqual([]);
      expect(get()).toMatchObject({
        permitLeave: null,
        intent: null,
        conflict: result === 'saved' ? null : remote,
        editSet: { prompt: 'A' },
      });
    }
  );

  it('pauses queued B after discard even when A succeeds and the route stays mounted', () => {
    const { send, edit, debounce, dispatch, get } = session();
    edit('A');
    debounce();
    const write = dispatch();
    edit('B');
    debounce();
    send({ type: 'discard' });
    expect(
      send({ type: 'reply', write, result: 'saved', draft: draft(8, 'A') })
    ).toEqual([]);
    expect(canDebounce(get())).toBe(false);
    expect(send({ type: 'reconnect' })).toEqual([]);
    expect(debounce()).toEqual([]);
    expect(get()).toMatchObject({
      editSet: { prompt: 'B' },
      savedVersion: 1,
      version: 2,
    });
    edit('C');
    expect(debounce()).toMatchObject([
      { type: 'write', write: { revision: 8, editSet: { prompt: 'C' } } },
    ]);
  });

  it.each(['edit', 'cancel', 'disconnect'] as const)(
    'does not revive review after %s',
    (type) => {
      const { send, edit, dispatch, get } = session();
      edit('B');
      const request = { type: 'request', intent: { type: 'review' } } as const;
      send(request);
      const write = dispatch();
      expect(send(request)).toEqual([]);
      if (type === 'edit') edit('C');
      else send({ type });
      expect(
        send({ type: 'reply', write, result: 'saved', draft: draft(8, 'B') })
      ).toEqual([]);
      expect(send({ type: 'reconnect' })).toEqual([]);
      expect(get()).toMatchObject({ intent: null, review: null });
      send(request);
      expect(get().review?.draft.revision ?? get().write?.revision).toBe(8);
    }
  );

  it.each(['pending', 'failed'] as const)(
    'resumes a save deferred offline after reconnecting while recovery is %s',
    (recovery) => {
      const { send, edit, debounce, get } = session();
      send({ type: 'request', intent: { type: 'review' } });
      const { review } = get();
      assert(review);
      send({ type: 'cancel' });
      edit('B');
      debounce();
      const { write } = get();
      assert(write);
      send({ type: 'writeFailed', write, transient: false, offline: true });
      send({ type: 'rejected', review });
      if (recovery === 'failed') {
        const { read } = get();
        assert(read);
        send({ type: 'readFailed', read, stage: 'fetch' });
      }
      expect(send({ type: 'reconnect' })).toEqual([]);
      expect(canDebounce(get())).toBe(false);

      if (recovery === 'failed') send({ type: 'retryRead' });
      const { read } = get();
      assert(read);
      send({ type: 'readDone', read, draft: draft(7, 'original') });
      expect(canDebounce(get())).toBe(true);
      expect(debounce()).toMatchObject([
        { type: 'write', write: { revision: 7, editSet: { prompt: 'B' } } },
      ]);
    }
  );

  it('publishes one write even when a subscriber throws after the state changes', () => {
    const store = createDraftStore(draft(7, 'original'));
    const { send, apply } = store.getState();
    apply(setPrompt('A'));
    const error = new Error('listener');
    const unsubscribe = store.subscribe(() => {
      throw error;
    });
    const failures: unknown[] = [];
    const effects = send({ type: 'debounce', version: 1 }, (reason) =>
      failures.push(reason)
    );
    unsubscribe();
    expect(failures).toEqual([error]);
    expect(effects).toEqual([{ type: 'write', write: store.getState().write }]);
    expect(send({ type: 'debounce', version: 1 })).toEqual([]);
  });
});

const step = fc.constantFrom(
  'edit',
  'undo',
  'redo',
  'timer',
  'dispatch',
  'reply',
  'failure',
  'disconnect',
  'reconnect',
  'cancel',
  'review',
  'leave',
  'discard',
  'remote',
  'oldHead',
  'rejected',
  'readSame',
  'readNewer',
  'readFailed',
  'retryRead',
  'mine',
  'saved'
);
type Step = typeof step extends fc.Arbitrary<infer Value> ? Value : never;
// Single random steps rarely line up into a deferred save or a late rejection.
const flow = fc.constantFrom<Step[]>(
  ['edit', 'timer', 'dispatch', 'reply'],
  ['disconnect', 'edit', 'timer', 'failure'],
  ['reconnect', 'timer'],
  ['review', 'cancel'],
  ['rejected', 'readFailed'],
  ['retryRead', 'readSame']
);
const trace = fc
  .array(
    fc.oneof(
      { weight: 3, arbitrary: step.map((value) => [value]) },
      { weight: 2, arbitrary: flow }
    ),
    { minLength: 10, maxLength: 40 }
  )
  .map((parts) => parts.flat());
it('preserves revision, acknowledgment and cancellation boundaries across event sequences', () => {
  fc.assert(
    fc.property(trace, (steps) => {
      const { get, send, edit, debounce } = session();
      let canceled = false;
      let online = true;
      let highestHead = 7;
      // A rejection can arrive long after its review was dismissed.
      send({ type: 'request', intent: { type: 'review' } });
      const { review } = get();
      assert(review);
      let submitted = review;
      send({ type: 'cancel' });
      edit('A');
      debounce();
      for (const [index, action] of steps.entries()) {
        const before = get();
        const { write, read, conflict } = before;
        submitted = before.review ?? submitted;
        const run = () => {
          switch (action) {
            case 'edit':
              return edit('edit ' + index);
            case 'timer':
              return debounce();
            case 'dispatch':
              return online && write ? send({ type: 'dispatch', write }) : [];
            case 'failure':
              return write
                ? send({
                    type: 'writeFailed',
                    write,
                    offline: !online,
                    transient: true,
                  })
                : [];
            case 'reply':
              return write && before.dispatched
                ? send({
                    type: 'reply',
                    write,
                    result: 'saved',
                    draft: {
                      revision: write.revision + 1,
                      editSet: write.editSet,
                    },
                  })
                : [];
            case 'remote':
              return send({
                type: 'head',
                draft: draft(highestHead + 1, 'remote ' + index),
              });
            case 'oldHead':
              return send({ type: 'head', draft: draft(7, 'original') });
            case 'leave':
            case 'review':
              if (!online) return [];
              canceled = false;
              return send({
                type: 'request',
                intent:
                  action === 'leave'
                    ? { type: 'leave', id: Symbol() }
                    : { type: 'review' },
              });
            case 'cancel':
            case 'discard':
              canceled = true;
              return send({ type: action });
            case 'disconnect':
            case 'reconnect':
              online = action === 'reconnect';
              return send({ type: action });
            case 'rejected':
              return send({ type: 'rejected', review: submitted });
            case 'readSame':
            case 'readNewer':
              return read
                ? send({
                    type: 'readDone',
                    read,
                    draft:
                      action === 'readSame'
                        ? before.head
                        : draft(highestHead + 1, 'read ' + index),
                  })
                : [];
            case 'readFailed':
              return read
                ? send({ type: 'readFailed', read, stage: 'fetch' })
                : [];
            case 'mine':
            case 'saved':
              return conflict
                ? send({
                    type: 'resolve',
                    choice: action,
                    version: before.version,
                    remote: conflict,
                  })
                : [];
            default:
              return send({ type: action });
          }
        };
        const effects = run();
        const state = get();
        expect(state.head.revision).toBeGreaterThanOrEqual(highestHead);
        highestHead = state.head.revision;
        expect(state.savedVersion).toBeLessThanOrEqual(state.version);
        if (action === 'reply' && write && before.dispatched) {
          expect(state.savedVersion).toBeLessThanOrEqual(write.version);
          expect(state.editSet).toBe(before.editSet);
        }
        if (canceled)
          expect([state.intent, state.review, state.permitLeave]).toEqual([
            null,
            null,
            null,
          ]);
        // Unsaved edits may only wait on something that is running or shown to the user.
        const waiting =
          state.write ||
          state.read ||
          state.failure ||
          state.conflict ||
          state.issue?.type === 'failed' ||
          state.issue?.type === 'discarded';
        if (online && state.version !== state.savedVersion && !waiting)
          expect(canDebounce(state)).toBe(true);
        expect(
          effects.filter((effect) => effect.type === 'write').length
        ).toBeLessThanOrEqual(1);
        for (const effect of effects) {
          expect(['notice', 'adopt', 'write', 'read']).toContain(effect.type);
          if (effect.type === 'write') {
            expect(canDispatch(state, effect.write)).toBe(true);
            expect(effect.write.revision).toBe(highestHead);
          }
          if (effect.type === 'adopt') {
            expect(effect.draft.revision).toBe(highestHead);
            send({ type: 'load', draft: effect.draft });
          }
        }
      }
    }),
    { ...PROPERTY_DEFAULTS, numRuns: 1000 }
  );
});
