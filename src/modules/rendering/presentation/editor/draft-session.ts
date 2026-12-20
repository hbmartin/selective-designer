import { type EditSet, zEditSet } from '../../domain/edit-set';
import type { Draft } from '../../domain/render';

type DraftBase = {
  revision: number;
  loadVersion: number;
};

type DraftSaveAcknowledgment = {
  base: DraftBase;
  /** The local version whose contents were confirmed, possibly from an earlier attempt. */
  version: number;
  revision: number;
};

const matchesDraftBase = (current: DraftBase, base: DraftBase) =>
  current.revision === base.revision &&
  current.loadVersion === base.loadVersion;

/** A reload invalidates old writes even when it loads the same server revision. */
export const acknowledgeDraftSave = (
  current: DraftBase & { version: number; savedVersion: number },
  saved: DraftSaveAcknowledgment
) => {
  if (!matchesDraftBase(current, saved.base) || saved.version > current.version)
    return current;

  return {
    revision: saved.revision,
    savedVersion: Math.max(current.savedVersion, saved.version),
  };
};

type Contents = Pick<Draft, 'revision' | 'editSet'>;
export type ComparedDraft = {
  version: number;
  remote: Contents;
};

export type RenderReview = {
  draft: Contents;
  version: number;
  loadVersion: number;
};
export type SubmissionRejection =
  | 'draft_out_of_date'
  | 'batch_placement_missing';
export type ReadFailure = {
  stage: 'fetch' | 'apply' | 'unexpected';
  attempt: number;
  repeated: boolean;
};
export type ReadRequest = {
  revision: number;
  version: number;
  loadVersion: number;
  trigger: 'submission' | 'retry' | 'verifySaved';
};
export type WriteRequest = {
  revision: number;
  version: number;
  loadVersion: number;
  editSet: EditSet;
  replace: boolean;
  retryOnReconnect: boolean;
};

type Intent = { type: 'review' } | { type: 'leave'; id: symbol };
type SaveIssue =
  | { type: 'offline' }
  | { type: 'failed'; dispatched: boolean; retryOnReconnect: boolean }
  | { type: 'discarded' };

export type DraftSession = {
  editSet: EditSet;
  revision: number;
  version: number;
  savedVersion: number;
  loadVersion: number;
  past: EditSet[];
  future: EditSet[];
  selectedEditId: string | null;
  confirmed: Contents;
  head: Contents;
  conflict: Contents | null;
  write: WriteRequest | null;
  dispatched: boolean;
  queued: boolean;
  // Only the next revision after a dispatched write can confirm its contents.
  unconfirmed: { base: number; versions: ReadonlyMap<string, number> } | null;
  issue: SaveIssue | null;
  read: ReadRequest | null;
  failure: ReadFailure | null;
  intent: Intent | null;
  permitLeave: symbol | null;
  review: RenderReview | null;
};

export const initialDraftSession = (draft: Contents): DraftSession => ({
  revision: draft.revision,
  editSet: draft.editSet,
  confirmed: draft,
  head: draft,
  version: 0,
  savedVersion: 0,
  loadVersion: 0,
  past: [],
  future: [],
  selectedEditId: null,
  conflict: null,
  write: null,
  dispatched: false,
  queued: false,
  unconfirmed: null,
  issue: null,
  read: null,
  failure: null,
  intent: null,
  permitLeave: null,
  review: null,
});

export type DraftEvent =
  | { type: 'edit'; editSet: EditSet }
  | {
      type:
        | 'undo'
        | 'redo'
        | 'cancel'
        | 'discard'
        | 'disconnect'
        | 'reconnect'
        | 'retry'
        | 'retryRead';
    }
  | { type: 'select'; id: string | null }
  | { type: 'load'; draft: Contents }
  | { type: 'head'; draft: Contents }
  | { type: 'debounce'; version: number }
  | { type: 'request'; intent: Intent }
  | {
      type: 'resolve';
      choice: 'mine' | 'saved';
      version: number;
      remote: Contents;
    }
  | { type: 'dispatch'; write: WriteRequest }
  | {
      type: 'writeFailed';
      write: WriteRequest;
      transient: boolean;
      offline: boolean;
    }
  | {
      type: 'reply';
      write: WriteRequest;
      result: 'saved' | 'conflict';
      draft: Contents;
    }
  | { type: 'rejected'; review: RenderReview }
  | { type: 'readFailed'; read: ReadRequest; stage: ReadFailure['stage'] }
  | { type: 'readDone'; read: ReadRequest; draft: Contents };

export type DraftEffect =
  | { type: 'write'; write: WriteRequest }
  | { type: 'read'; read: ReadRequest }
  | { type: 'adopt'; draft: Contents; read?: ReadRequest }
  | {
      type: 'notice';
      reason: 'changed' | 'offline' | 'saveFailed' | 'connectionLost';
    };

type Decision = { state: DraftSession; effects: DraftEffect[] };
const next = (state: DraftSession, ...effects: DraftEffect[]): Decision => ({
  state,
  effects,
});

const cancel = (s: DraftSession): DraftSession => ({
  ...s,
  review: null,
  intent: null,
  permitLeave: null,
});
const change = (
  s: DraftSession,
  editSet: EditSet,
  past: EditSet[],
  future: EditSet[]
) =>
  next({
    ...cancel(s),
    version: s.version + 1,
    editSet,
    past: past.slice(-100),
    future,
    issue: null,
    queued: false,
  });

const schema = zEditSet();
const fingerprint = (edits: EditSet) => {
  const normalized = schema.safeParse(edits);
  return normalized.success ? JSON.stringify(normalized.data) : undefined;
};
const sameContents = (a: EditSet, b: EditSet) => {
  const key = fingerprint(a);
  return key !== undefined && key === fingerprint(b);
};

const newest = (left: Contents, right: Contents) =>
  left.revision > right.revision ? left : right;

// Another blocker can keep this editor mounted. Discard suppresses writes,
// but an existing comparison must still track the latest saved version.
const pausedAfterDiscard = (s: DraftSession, head: Contents) =>
  next({ ...s, head, conflict: s.conflict ? head : null });

export const canDebounce = (s: DraftSession) =>
  s.savedVersion !== s.version &&
  !s.issue &&
  !s.failure &&
  !s.conflict &&
  !s.read;
export const canDispatch = (s: DraftSession, write: WriteRequest) =>
  s.write === write &&
  !s.dispatched &&
  s.issue?.type !== 'discarded' &&
  s.loadVersion === write.loadVersion &&
  s.version === write.version &&
  s.head.revision <= write.revision &&
  (!write.replace || s.conflict?.revision === write.revision);

const finish = (s: DraftSession): Decision => {
  if (s.intent?.type === 'review' && s.editSet.edits.length)
    return next({
      ...s,
      intent: null,
      review: {
        draft: s.confirmed,
        version: s.version,
        loadVersion: s.loadVersion,
      },
    });
  return next({
    ...s,
    permitLeave: s.intent?.type === 'leave' ? s.intent.id : null,
    intent: null,
  });
};

const diverged = (s: DraftSession, head: Contents) =>
  next({
    ...cancel(s),
    head,
    conflict: head,
    unconfirmed: s.unconfirmed?.base === head.revision ? s.unconfirmed : null,
    queued: false,
    issue: null,
    failure: null,
  });

const recordAttempt = (s: DraftSession, write: WriteRequest) => {
  if (!s.dispatched) return s.unconfirmed;
  const versions = new Map(
    s.unconfirmed?.base === write.revision ? s.unconfirmed.versions : undefined
  );
  const key = fingerprint(write.editSet);
  if (key !== undefined) versions.set(key, write.version);
  return { base: write.revision, versions };
};

const recoveredVersion = (s: DraftSession, draft: Contents) => {
  if (!s.unconfirmed || draft.revision !== s.unconfirmed.base + 1) return;
  const key = fingerprint(draft.editSet);
  if (key !== undefined) return s.unconfirmed.versions.get(key);
};

const reconcile = (
  s: DraftSession,
  head: Contents,
  resume = s.queued
): Decision => {
  if (head.revision <= s.revision) return next(s);
  if (s.version === s.savedVersion)
    return next(
      { ...cancel(s), head },
      { type: 'adopt', draft: head },
      { type: 'notice', reason: 'changed' }
    );
  const version = sameContents(s.editSet, head.editSet)
    ? s.version
    : recoveredVersion(s, head);
  if (version === undefined) return diverged(s, head);
  const acknowledged = {
    ...s,
    revision: head.revision,
    confirmed: head,
    head,
    savedVersion: version,
    queued: false,
    issue: null,
    conflict: null,
    unconfirmed: null,
    failure: null,
  };
  if (version === s.version) return finish(acknowledged);
  return resume || s.intent ? save(acknowledged) : next(acknowledged);
};

const save = (
  s: DraftSession,
  replace = false,
  reconnect = false
): Decision => {
  // The blocker can still withdraw this request while the refresh is in flight.
  if (s.read && s.intent?.type === 'leave' && !s.conflict) return next(s);
  if (s.read || s.failure || (s.conflict && !replace)) return next(cancel(s));
  if (s.write) return next({ ...s, queued: s.version !== s.write.version });
  if (!replace && s.head.revision > s.revision)
    return reconcile(s, s.head, true);
  if (s.version === s.savedVersion) return finish(s);
  const write: WriteRequest = {
    version: s.version,
    loadVersion: s.loadVersion,
    revision: replace ? s.head.revision : s.revision,
    editSet: s.editSet,
    replace,
    retryOnReconnect: !reconnect || s.issue?.type !== 'failed',
  };
  return next(
    { ...s, write, issue: null, queued: false, dispatched: false },
    { type: 'write', write }
  );
};

const failWrite = (
  s: DraftSession,
  event: Extract<DraftEvent, { type: 'writeFailed' }>
): Decision => {
  if (s.write !== event.write) return next(s);
  const released = { ...s, write: null, dispatched: false, queued: false };
  const state = { ...released, unconfirmed: recordAttempt(s, event.write) };
  if (s.issue?.type === 'discarded') return next(state);
  if (s.head.revision > event.write.revision)
    return reconcile(
      state,
      s.head,
      s.queued || s.version === event.write.version
    );
  if (s.version !== event.write.version) {
    if (s.queued || s.intent) return save(state);
    return next(state);
  }
  const issue: SaveIssue = event.offline
    ? { type: 'offline' }
    : {
        type: 'failed',
        dispatched: s.dispatched,
        retryOnReconnect: event.transient && event.write.retryOnReconnect,
      };
  const failed = { ...cancel(state), issue };
  if (event.offline && !s.intent) return next(failed);
  return next(failed, {
    type: 'notice',
    reason: event.offline ? 'offline' : 'saveFailed',
  });
};

// A retry can encounter the committed contents of an earlier, unconfirmed write.
// That receipt advances the base, but can never acknowledge the newer edit.
const receive = (
  s: DraftSession,
  event: Extract<DraftEvent, { type: 'reply' }>
): Decision => {
  const { write, draft, result } = event;
  if (s.write !== write) return next(s);
  const head = newest(s.head, draft);
  const state = { ...s, head, write: null, dispatched: false, queued: false };
  const discarded = s.issue?.type === 'discarded';
  if (discarded && result === 'conflict')
    return pausedAfterDiscard(state, head);
  const same = result === 'saved' || sameContents(draft.editSet, write.editSet);
  const version = same ? write.version : recoveredVersion(s, draft);
  if (version === undefined) return reconcile(state, head);
  const progress = acknowledgeDraftSave(state, {
    base: { revision: state.revision, loadVersion: write.loadVersion },
    version,
    revision: draft.revision,
  });
  const acknowledged = {
    ...state,
    ...progress,
    confirmed: draft,
    unconfirmed: null,
    conflict: null,
  };
  if (discarded) return next(acknowledged);
  if (head.revision > draft.revision) return reconcile(acknowledged, head);
  if (s.intent || s.queued || !same) return save(acknowledged);
  return next(acknowledged);
};

const beginRead = (
  s: DraftSession,
  trigger: ReadRequest['trigger'],
  origin?: RenderReview
) => {
  if (s.read) return next(s);
  const read = {
    version: origin?.version ?? s.version,
    revision: origin?.draft.revision ?? s.revision,
    loadVersion: origin?.loadVersion ?? s.loadVersion,
    trigger,
  };
  return next({ ...s, read }, { type: 'read', read });
};

const readDone = (s: DraftSession, read: ReadRequest, draft: Contents) => {
  if (s.read !== read) return next(s);
  const head = newest(s.head, draft);
  const settled = { ...s, head, read: null, failure: null };
  if (s.write) return next(settled);
  if (s.intent?.type === 'leave') return save(settled);
  if (
    read.trigger === 'verifySaved' &&
    s.conflict?.revision === head.revision &&
    s.version === read.version &&
    s.loadVersion === read.loadVersion
  )
    return next({ ...s, head }, { type: 'adopt', draft: head, read });
  if (s.loadVersion !== read.loadVersion || s.revision !== read.revision)
    return reconcile(settled, head);
  if (s.review && read.trigger === 'submission' && head.revision <= s.revision)
    return next(settled);
  if (s.version !== s.savedVersion || s.version !== read.version)
    return reconcile(settled, head);
  // The binding applies a clean load synchronously and can still report an apply failure.
  return next({ ...s, head }, { type: 'adopt', draft: head, read });
};

const readFailed = (
  s: DraftSession,
  event: Extract<DraftEvent, { type: 'readFailed' }>
): Decision => {
  if (s.read !== event.read) return next(s);
  const settled = { ...s, read: null };
  if (s.write) return next(settled);
  if (
    s.revision !== event.read.revision ||
    s.loadVersion !== event.read.loadVersion
  )
    return s.intent?.type === 'leave' ? save(settled) : next(settled);
  const failure = {
    stage: event.stage,
    attempt: (s.failure?.attempt ?? 0) + 1,
    repeated: s.failure?.stage === event.stage,
  };
  return next({ ...settled, intent: null, failure });
};

const resolveComparison = (
  s: DraftSession,
  event: Extract<DraftEvent, { type: 'resolve' }>
): Decision => {
  if (
    s.write ||
    s.read ||
    s.failure ||
    s.version !== event.version ||
    s.conflict !== event.remote ||
    s.head.revision !== event.remote.revision
  )
    return next(s);
  if (event.choice === 'mine') return save(s, true);
  if (s.unconfirmed?.base !== event.remote.revision)
    return next(s, { type: 'adopt', draft: event.remote });
  // Choosing the saved side withdraws permission to rebase newer edits
  // on a lost write. Retain the uncertain base until it is verified, even
  // across a failed read. A different saved version requires a new choice.
  return beginRead(
    {
      ...s,
      unconfirmed: { base: event.remote.revision, versions: new Map() },
    },
    'verifySaved'
  );
};

/** All document and ordering decisions are synchronous. Effects are executed after publication. */
export const transitionDraft = (
  s: DraftSession,
  event: DraftEvent
): Decision => {
  switch (event.type) {
    case 'edit':
      return s.editSet === event.editSet
        ? next(s)
        : change(s, event.editSet, [...s.past, s.editSet], []);
    case 'undo': {
      const previous = s.past.at(-1);
      return previous
        ? change(s, previous, s.past.slice(0, -1), [s.editSet, ...s.future])
        : next(s);
    }
    case 'redo': {
      const [value, ...future] = s.future;
      return value ? change(s, value, [...s.past, s.editSet], future) : next(s);
    }
    case 'select':
      return next({ ...s, selectedEditId: event.id });
    case 'load': {
      const { draft } = event;
      if (draft.revision < s.head.revision) return next(s);
      return next({
        ...initialDraftSession(draft),
        version: s.version + 1,
        savedVersion: s.version + 1,
        loadVersion: s.loadVersion + 1,
        selectedEditId: draft.editSet.edits.some(
          (e) => e.id === s.selectedEditId
        )
          ? s.selectedEditId
          : null,
      });
    }
    case 'head': {
      if (event.draft.revision <= s.head.revision) return next(s);
      const head = event.draft;
      if (s.issue?.type === 'discarded') return pausedAfterDiscard(s, head);
      if (s.write || s.read) return next({ ...s, head });
      return reconcile(s, head);
    }
    case 'resolve':
      return resolveComparison(s, event);
    case 'request':
      if (
        event.intent.type === 'review' &&
        (s.review || s.intent || !s.editSet.edits.length)
      )
        return next(s);
      return save({ ...cancel(s), intent: event.intent, issue: null });
    case 'cancel':
      if (s.read?.trigger === 'verifySaved')
        return diverged({ ...s, read: null }, s.head);
      return next(cancel(s));
    case 'discard':
      return pausedAfterDiscard(
        {
          ...cancel(s),
          issue: { type: 'discarded' },
          queued: false,
          write: s.dispatched ? s.write : null,
          read: null,
        },
        s.head
      );
    case 'debounce':
      return event.version === s.version && canDebounce(s) ? save(s) : next(s);
    case 'retry':
      return save({ ...s, issue: null });
    case 'disconnect': {
      if (!s.intent) return next(s);
      // Losing the requested action does not cancel an edit whose timer already fired.
      const state = { ...s, intent: null, permitLeave: null };
      return s.intent.type === 'review'
        ? next(state, { type: 'notice', reason: 'connectionLost' })
        : next(state);
    }
    case 'reconnect':
      // Recovery can block this save. Clear the pause anyway so that autosave
      // resumes once the draft has been checked.
      if (s.issue?.type === 'offline')
        return save({ ...s, issue: null }, false, true);
      return s.issue?.type === 'failed' && s.issue.retryOnReconnect
        ? save(s, false, true)
        : next(s);
    case 'dispatch':
      return canDispatch(s, event.write)
        ? next({ ...s, dispatched: true })
        : next(s);
    case 'writeFailed':
      return failWrite(s, event);
    case 'reply':
      return receive(s, event);
    case 'rejected':
      return beginRead(
        s.review === event.review ? cancel(s) : s,
        'submission',
        event.review
      );
    case 'retryRead':
      return s.failure ? beginRead(s, 'retry') : next(s);
    case 'readDone':
      return readDone(s, event.read, event.draft);
    case 'readFailed':
      return readFailed(s, event);
    default:
      return event satisfies never;
  }
};
