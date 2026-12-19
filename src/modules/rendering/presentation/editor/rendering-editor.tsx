import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BrushIcon,
  LassoIcon,
  MousePointer2Icon,
  MousePointerClickIcon,
  Redo2Icon,
  Trash2Icon,
  Undo2Icon,
} from 'lucide-react';
import {
  lazy,
  type ReactNode,
  type Ref,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';

import {
  neighboursInFocusOrder,
  useFocusAfterRemoval,
} from '@/platform/hooks/use-focus-after-removal';
import { useHydrated } from '@/platform/hooks/use-hydrated';

import { type MaskShape, rasterizeMask } from '@/platform/components/canvas';
import { Button } from '@/platform/components/ui/button';
import { Input } from '@/platform/components/ui/input';
import { LiveStatus } from '@/platform/components/ui/live-status';
import { Skeleton } from '@/platform/components/ui/skeleton';
import { Textarea } from '@/platform/components/ui/textarea';

import { useCurrentScopeKey } from '@/modules/auth/client';
import type { ImageId } from '@/modules/kernel/domain/ids';
import { frontendLogger } from '@/platform/telemetry/frontend-logger';

import { DraftNavigationGuard } from './draft-navigation-guard';
import { DraftRecovery, DraftReloadNotice } from './draft-recovery';
import { notifyDraftRecovery } from './draft-recovery-notifications';
import {
  addEdit,
  createDraftStore,
  type DraftSnapshot,
  type DraftStore,
  matchesDraftSnapshot,
  newEditId,
  removeEdit,
  setPrompt,
  updateEdit,
} from './draft-store';
import {
  type DraftReloadOutcome,
  type EditorItem,
  type EditorRegion,
  type EditorTool,
  type FractionalPoint,
  ITEM_DRAG_TYPE,
} from './editor-types';
import { RenderDialog } from './render-dialog';
import { canReachRenderingServer } from './rendering-connectivity';
import { type ApplyLoadedDraft, useDraftAutosave } from './use-draft-autosave';
import { useRenderReview } from './use-render-review';
import { renderingQueries } from '../wired-queries';
import type { RenderSourceView } from '../../application/use-cases/renders';
import {
  type Edit,
  type FractionalBox,
  PROMPT_MAX_LENGTH,
} from '../../domain/edit-set';
import type { Draft } from '../../domain/render';

const EditorCanvas = lazy(async () => ({
  default: (await import('./editor-canvas')).EditorCanvas,
}));

const nativeSelectClass =
  'h-8 w-full rounded-md border border-input bg-background px-2 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';
const DEFAULT_PLACEMENT_WIDTH = 0.2;

export type RenderingEditorProps = {
  imageId: ImageId;
  allowOfflineLoopback?: boolean;
  guardNavigation?: { baseImageId: ImageId };
  items: readonly EditorItem[];
  itemsUnavailable?:
    | { type: 'loading' }
    | {
        type: 'error';
        errorUpdateCount: number;
        retryAction: () => Promise<unknown>;
        retrying: boolean;
      };
  itemsQueryKey?: string;
  regions: readonly EditorRegion[];
  /** Create a region by clicking an object (segmentation). */
  onSegmentAt: (point: FractionalPoint) => Promise<void>;
  /** Save a drawn region (mask PNG at the source's native size). */
  createRegionAction: (input: {
    mask: Blob;
    box: FractionalBox;
    source: 'lasso' | 'brush';
  }) => Promise<{ type: 'region_saved' | 'region_save_failed' }>;
  onDiscardRegion?: () => void;
  onSubmitted: (renderIds: string[]) => void;
  /** Slot above the canvas (e.g. a back link). */
  header?: ReactNode;
};

/** The other Place buttons in the removed button's list, in focus order. */
const findPlaceTargets = (removed: HTMLButtonElement) =>
  neighboursInFocusOrder(
    [
      ...(removed
        .closest('ul')
        ?.querySelectorAll<HTMLButtonElement>(':scope > li > button') ?? []),
    ],
    removed
  );

/** Placement box centred on `point`, sized from the item's aspect ratio. */
const placementBox = (
  point: FractionalPoint,
  item: EditorItem,
  source: { width: number; height: number }
): FractionalBox => {
  const aspect = item.imageSize
    ? item.imageSize.width / item.imageSize.height
    : 1;
  const width = DEFAULT_PLACEMENT_WIDTH;
  const height = Math.min(1, (width * source.width) / aspect / source.height);
  return {
    x: Math.min(1 - width, Math.max(0, point.x - width / 2)),
    y: Math.min(1 - height, Math.max(0, point.y - height / 2)),
    width,
    height,
  };
};

const EditDescription = (props: {
  edit: Edit;
  items: ReadonlyMap<string, EditorItem>;
  regions: ReadonlyMap<string, EditorRegion>;
}) => {
  const { t } = useTranslation(['rendering']);
  const item = (id: string) =>
    props.items.get(id)?.name ?? t('rendering:edits.unknownItem');
  const region = (id: string) =>
    props.regions.get(id)?.label ?? t('rendering:edits.unknownRegion');
  const { edit } = props;
  switch (edit.kind) {
    case 'placement':
      return <>{t('rendering:edits.placement', { item: item(edit.itemId) })}</>;
    case 'replacement':
      return (
        <>
          {t('rendering:edits.replacement', {
            region: region(edit.regionId),
            item: item(edit.itemId),
          })}
        </>
      );
    case 'removal':
      return (
        <>{t('rendering:edits.removal', { region: region(edit.regionId) })}</>
      );
    case 'material':
      return (
        <>
          {t('rendering:edits.material', {
            region: region(edit.regionId),
            material: edit.swatchItemId ? item(edit.swatchItemId) : edit.text,
          })}
        </>
      );
  }
};

const RegionActions = (props: {
  region: EditorRegion;
  items: readonly EditorItem[];
  onAdd: (edit: Edit) => void;
}) => {
  const { t } = useTranslation(['rendering']);
  const [mode, setMode] = useState<'replace' | 'material' | null>(null);
  const [itemId, setItemId] = useState('');
  const [text, setText] = useState('');
  const placeable = props.items.filter(
    (item) => item.kind !== 'swatch' && item.ready
  );
  const swatches = props.items.filter((item) => item.kind === 'swatch');
  const reset = () => {
    setMode(null);
    setItemId('');
    setText('');
  };
  const base = { id: newEditId(), regionId: props.region.id };
  return (
    <div className="flex flex-col gap-2 rounded-md border bg-card p-2">
      <div className="flex flex-wrap gap-1">
        <Button
          size="xs"
          variant="secondary"
          onClick={() => props.onAdd({ kind: 'removal', ...base, note: '' })}
        >
          {t('rendering:regions.remove')}
        </Button>
        <Button
          size="xs"
          variant={mode === 'replace' ? 'secondary' : 'ghost'}
          onClick={() => setMode('replace')}
          disabled={placeable.length === 0}
        >
          {t('rendering:regions.replace')}
        </Button>
        <Button
          size="xs"
          variant={mode === 'material' ? 'secondary' : 'ghost'}
          onClick={() => setMode('material')}
        >
          {t('rendering:regions.material')}
        </Button>
      </div>
      {mode && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (mode === 'replace' && itemId) {
              props.onAdd({ kind: 'replacement', ...base, itemId, note: '' });
              reset();
            } else if (mode === 'material' && (itemId || text.trim())) {
              props.onAdd({
                kind: 'material',
                ...base,
                swatchItemId: itemId || null,
                text: text.trim(),
              });
              reset();
            }
          }}
        >
          <select
            className={nativeSelectClass}
            value={itemId}
            onChange={(event) => setItemId(event.target.value)}
            aria-label={
              mode === 'replace'
                ? t('rendering:regions.chooseItem')
                : t('rendering:regions.chooseSwatch')
            }
          >
            <option value="">
              {mode === 'replace'
                ? t('rendering:regions.chooseItem')
                : t('rendering:regions.chooseSwatch')}
            </option>
            {(mode === 'replace' ? placeable : swatches).map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          {mode === 'material' && (
            <Input
              size="sm"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('rendering:regions.materialPlaceholder')}
              aria-label={t('rendering:regions.materialText')}
            />
          )}
          <Button size="xs" type="submit">
            {t('rendering:regions.add')}
          </Button>
        </form>
      )}
    </div>
  );
};

const ToolButton = ({
  tool,
  active,
  icon,
  label,
  onSelect,
  ref,
}: {
  tool: EditorTool;
  active: EditorTool;
  icon: ReactNode;
  label: string;
  onSelect: (tool: EditorTool) => void;
  ref?: Ref<HTMLButtonElement>;
}) => (
  <Button
    ref={ref}
    size="sm"
    variant={active === tool ? 'secondary' : 'ghost'}
    aria-pressed={active === tool}
    onClick={() => onSelect(tool)}
  >
    {icon}
    {label}
  </Button>
);

type ManualSelection =
  | { source: 'brush'; strokes: MaskShape[] }
  | { source: 'lasso'; points: number[] };

type ManualSave =
  | { type: 'idle' | 'saved' }
  | { type: 'saving' | 'failed'; selection: ManualSelection };

const EditorBody = (
  props: RenderingEditorProps & {
    source: RenderSourceView;
    store: DraftStore;
    draft: Draft;
  }
) => {
  const { t } = useTranslation(['rendering']);
  const hydrated = useHydrated();
  const scopeKey = useCurrentScopeKey();
  const queryClient = useQueryClient();
  const { itemsUnavailable, store, source } = props;
  const itemLoadFailure =
    itemsUnavailable?.type === 'error' ? itemsUnavailable : undefined;
  const editSet = useStore(store, (state) => state.editSet);
  const committed = useRef(props.draft);
  const draftLoadVersion = useStore(store, (state) => state.loadVersion);
  const selectedEditId = useStore(store, (state) => state.selectedEditId);
  const canUndo = useStore(store, (state) => state.past.length > 0);
  const canRedo = useStore(store, (state) => state.future.length > 0);
  const [tool, setTool] = useState<EditorTool>('select');
  const [brushWidth, setBrushWidth] = useState(0.03);
  const [strokes, setStrokes] = useState<MaskShape[]>([]);
  const [manualSave, setManualSave] = useState<ManualSave>({ type: 'idle' });
  const pendingSelection =
    'selection' in manualSave ? manualSave.selection : null;
  const saveFailed = manualSave.type === 'failed';
  const [savingRegion, startRegionSave] = useTransition();
  const savingRegionRef = useRef(false);
  const preparedRegion =
    useRef<Awaited<ReturnType<typeof rasterizeMask>>>(null);
  const [activeRegionId, setActiveRegionId] = useState<string | null>(null);
  const [hoverRegionId, setHoverRegionId] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const conflict = useStore(store, (state) => state.conflict);
  const conflictButton = useRef<HTMLButtonElement>(null);
  const canReachServer = useCallback(
    () => canReachRenderingServer(props.allowOfflineLoopback),
    [props.allowOfflineLoopback]
  );
  const editorRoot = useRef<HTMLDivElement>(null);
  const attachEditorRoot = useCallback((root: HTMLDivElement | null) => {
    // Suspense can clear the ref while hiding a root that is still connected.
    if (root) editorRoot.current = root;
  }, []);
  const editorLifetime = useRef<AbortSignal>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    editorLifetime.current = lifetime.signal;
    return () => lifetime.abort();
  }, []);
  const getReloadSignal = useCallback(() => {
    const signal = editorLifetime.current;
    return signal && !signal.aborted && editorRoot.current?.isConnected
      ? signal
      : null;
  }, []);
  const moveTool = useRef<HTMLButtonElement>(null);
  const toolBar = useRef<HTMLDivElement>(null);
  const selectionControls = useRef<HTMLDivElement>(null);
  const [, rereadDraftStore] = useReducer((count: number) => count + 1, 0);
  const applyLoadedDraft = useCallback<ApplyLoadedDraft>(
    (draft, origin) => {
      const before = store.getState();
      try {
        before.load(draft);
      } catch (error) {
        const after = store.getState();
        // A throwing listener can prevent the editor's subscriptions from firing.
        if (after !== before) rereadDraftStore();

        let outcome: ReturnType<ApplyLoadedDraft> = { type: 'superseded' };
        if (matchesDraftSnapshot(after, before)) {
          outcome = { type: 'reload_failed' };
        } else if (
          after.loadVersion === before.loadVersion + 1 &&
          after.version === before.version + 1 &&
          after.savedVersion === after.version &&
          after.revision === draft.revision &&
          after.editSet === draft.editSet
        ) {
          outcome = { type: 'applied', loadVersion: after.loadVersion };
        }
        notifyDraftRecovery(() =>
          frontendLogger.error('rendering.draft.reload.error', {
            error,
            details: { outcome: outcome.type, source: origin },
          })
        );
        return outcome;
      }
      return { type: 'applied', loadVersion: store.getState().loadVersion };
    },
    [store]
  );

  const cacheCommittedDraft = useCallback(
    (draft: Draft) => {
      if (draft.revision >= committed.current.revision)
        committed.current = draft;
      try {
        const { queryKey } = renderingQueries.draft({
          scopeKey,
          imageId: props.imageId,
        });
        queryClient.setQueryData(queryKey, (cached) =>
          cached && cached.revision <= draft.revision ? draft : undefined
        );
      } catch (error) {
        // Cache notifications can fail after the draft has been committed.
        notifyDraftRecovery(() =>
          frontendLogger.error('rendering.draft.cache.error', { error })
        );
      }
    },
    [props.imageId, queryClient, scopeKey]
  );

  const reloadLatestDraftAction = async (
    snapshot: DraftSnapshot,
    origin: 'editor' | 'autosave',
    signal: AbortSignal | null,
    {
      refreshAfterRejection = false,
      canApply = () => true,
    }: {
      refreshAfterRejection?: boolean;
      canApply?: () => boolean;
    } = {}
  ): Promise<DraftReloadOutcome> => {
    const isActive = () => signal !== null && getReloadSignal() === signal;
    const isCurrent = () =>
      isActive() &&
      canApply() &&
      matchesDraftSnapshot(store.getState(), snapshot);
    const failed = (
      stage: 'fetch' | 'apply' | 'unexpected'
    ): DraftReloadOutcome =>
      isCurrent()
        ? { type: 'reload_failed', stage, revision: snapshot.revision }
        : { type: 'superseded' };
    const reportFailure = (error: unknown, outcome: DraftReloadOutcome) => {
      notifyDraftRecovery(() =>
        frontendLogger.error('rendering.draft.reload.error', {
          error,
          details: { outcome: outcome.type, source: origin },
        })
      );
    };

    const input = { scopeKey, imageId: props.imageId };
    const canonicalKey = renderingQueries.draft(input).queryKey;
    const readAndCacheDraft = async () => {
      if (!canReachServer()) return failed('fetch');
      let reading: Promise<Draft>;
      try {
        reading = queryClient.fetchQuery(renderingQueries.draftReload(input));
      } catch (error) {
        const outcome = failed('unexpected');
        reportFailure(error, outcome);
        return outcome;
      }
      let latest: Draft;
      try {
        latest = await reading;
      } catch {
        return failed('fetch');
      }
      try {
        const cached = queryClient.getQueryData(canonicalKey);
        if (cached && cached.revision > latest.revision) latest = cached;
        const draft = { ...latest };
        cacheCommittedDraft(draft);
        return { type: 'loaded', draft } as const;
      } catch (error) {
        const outcome = failed('apply');
        reportFailure(error, outcome);
        return outcome;
      }
    };
    if (!isCurrent()) {
      if (refreshAfterRejection && queryClient.getQueryData(canonicalKey)) {
        void readAndCacheDraft().catch((error: unknown) =>
          reportFailure(error, { type: 'superseded' })
        );
      }
      return { type: 'superseded' };
    }
    const result = await readAndCacheDraft();
    if (result.type !== 'loaded') return result;
    if (!isCurrent()) return { type: 'superseded' };
    const { editSet, revision } = result.draft;
    let changed: boolean;
    try {
      changed = hashKey([store.getState().editSet]) !== hashKey([editSet]);
    } catch (error) {
      const outcome = failed('apply');
      reportFailure(error, outcome);
      return outcome;
    }
    if (!isCurrent()) return { type: 'superseded' };
    if (store.getState().version !== store.getState().savedVersion) {
      store.getState().compare(result.draft);
      return { type: 'superseded' };
    }
    const outcome = applyLoadedDraft({ editSet, revision }, origin);
    if (outcome.type === 'reload_failed') return failed('apply');
    return outcome.type === 'applied' ? { ...outcome, changed } : outcome;
  };
  const autosave = useDraftAutosave(
    store,
    props.imageId,
    applyLoadedDraft,
    cacheCommittedDraft,
    getReloadSignal,
    (snapshot, signal, canApply) =>
      reloadLatestDraftAction(snapshot, 'autosave', signal, { canApply }),
    { canReachServer }
  );
  const review = useRenderReview({
    store,
    autosave,
    canReachServer,
    getSignal: getReloadSignal,
    getDraft: () => {
      const cached = queryClient.getQueryData(
        renderingQueries.draft({ scopeKey, imageId: props.imageId }).queryKey
      );
      return cached && cached.revision > committed.current.revision
        ? cached
        : committed.current;
    },
    adopt: (draft) => applyLoadedDraft(draft, 'editor'),
    refresh: (snapshot, signal) =>
      reloadLatestDraftAction(
        {
          version: snapshot.version,
          savedVersion: snapshot.version,
          revision: snapshot.draft.revision,
        },
        'editor',
        signal,
        { refreshAfterRejection: true }
      ),
  });
  const renderOpen = review.review !== null;
  const cancelReview = useRef(review.cancel);
  useEffect(() => {
    if (conflict && props.draft.revision > conflict.revision)
      store.getState().compare(props.draft);
  }, [props.draft, conflict, store]);
  const reloadButtonRef = useFocusAfterRemoval<HTMLButtonElement>(moveTool, {
    enabled: !renderOpen,
  });
  const itemsHeading = useRef<HTMLHeadingElement>(null);
  const retryItemsRef = useFocusAfterRemoval<HTMLButtonElement>(itemsHeading, {
    enabled: !renderOpen,
  });
  const placeItemRef = useFocusAfterRemoval<HTMLButtonElement>(itemsHeading, {
    enabled: !renderOpen,
    findTargets: findPlaceTargets,
  });
  const items = useMemo(
    () => new Map(props.items.map((item) => [item.id, item])),
    [props.items]
  );
  const regions = useMemo(
    () => new Map(props.regions.map((region) => [region.id, region])),
    [props.regions]
  );
  const apply = store.getState().apply;
  const size = { width: source.width, height: source.height };

  const place = (itemId: string, point: FractionalPoint) => {
    const item = items.get(itemId);
    if (!item || item.kind === 'swatch' || !item.ready) return;
    const id = newEditId();
    apply(
      addEdit({
        kind: 'placement',
        id,
        itemId,
        box: placementBox(point, item, size),
        rotationDeg: 0,
        note: '',
      })
    );
    store.getState().select(id);
    setTool('select');
  };

  const finishSelection = (
    selection: ManualSelection,
    type: 'saved' | 'idle'
  ) => {
    if (selectionControls.current?.contains(document.activeElement)) {
      toolBar.current
        ?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
        ?.focus();
    }
    preparedRegion.current = null;
    setManualSave({ type });
    if (selection.source === 'brush') setStrokes([]);
  };

  const saveRegion = (selection: ManualSelection) => {
    if (savingRegionRef.current) return;
    savingRegionRef.current = true;
    setManualSave((current) =>
      current.type === 'failed' ? current : { type: 'saving', selection }
    );
    startRegionSave(async () => {
      try {
        const shapes: MaskShape[] =
          selection.source === 'brush'
            ? selection.strokes
            : [{ kind: 'polygon', points: selection.points }];
        const mask =
          preparedRegion.current ?? (await rasterizeMask(shapes, size));
        if (!mask) {
          if (selection.source === 'lasso') finishSelection(selection, 'idle');
          else setManualSave({ type: 'failed', selection });
          return;
        }
        preparedRegion.current = mask;
        const outcome = await props.createRegionAction({
          mask: mask.blob,
          box: mask.box,
          source: selection.source,
        });
        if (outcome.type === 'region_saved')
          finishSelection(selection, 'saved');
        else setManualSave({ type: 'failed', selection });
      } catch {
        setManualSave({ type: 'failed', selection });
      } finally {
        savingRegionRef.current = false;
      }
    });
  };
  const showBrushControls = tool === 'brush' && !pendingSelection;
  const showSaveControl =
    showBrushControls || pendingSelection?.source === 'brush' || saveFailed;
  const selectionStatus =
    savingRegion || manualSave.type === 'saving'
      ? t('rendering:tools.savingSelection')
      : saveFailed
        ? t('rendering:tools.pendingSelection')
        : manualSave.type === 'saved'
          ? t('rendering:tools.selectionSaved')
          : '';

  const status = autosave.isSaving
    ? t('rendering:editor.saving')
    : autosave.isDirty
      ? t('rendering:editor.unsaved')
      : t('rendering:editor.saved');
  const hint = t(
    `rendering:tools.hint${tool[0]?.toUpperCase()}${tool.slice(1)}` as never
  );

  return (
    <div
      ref={attachEditorRoot}
      className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]"
    >
      {props.guardNavigation && (
        <DraftNavigationGuard
          store={store}
          imageId={props.imageId}
          baseImageId={props.guardNavigation.baseImageId}
          canReachServer={canReachServer}
          flushAction={autosave.flushAction}
          discardUnsent={autosave.discardUnsent}
          cancelReview={() => cancelReview.current()}
          focusRecovery={() => conflictButton.current?.focus()}
          isSaving={autosave.isSaving}
        />
      )}
      <div className="flex min-w-0 flex-col gap-2">
        {props.header}
        <div
          ref={toolBar}
          className="flex flex-wrap items-center gap-1"
          role="toolbar"
          aria-label={t('rendering:tools.title')}
        >
          <ToolButton
            ref={moveTool}
            tool="select"
            active={tool}
            onSelect={setTool}
            icon={<MousePointer2Icon />}
            label={t('rendering:tools.select')}
          />
          <ToolButton
            tool="click"
            active={tool}
            onSelect={setTool}
            icon={<MousePointerClickIcon />}
            label={t('rendering:tools.click')}
          />
          <ToolButton
            tool="lasso"
            active={tool}
            onSelect={setTool}
            icon={<LassoIcon />}
            label={t('rendering:tools.lasso')}
          />
          <ToolButton
            tool="brush"
            active={tool}
            onSelect={setTool}
            icon={<BrushIcon />}
            label={t('rendering:tools.brush')}
          />
          <span className="mx-1 h-5 w-px bg-border" aria-hidden />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('rendering:editor.undo')}
            disabled={!canUndo}
            onClick={() => store.getState().undo()}
          >
            <Undo2Icon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('rendering:editor.redo')}
            disabled={!canRedo}
            onClick={() => store.getState().redo()}
          >
            <Redo2Icon />
          </Button>
          <span
            className="ml-auto text-xs text-muted-foreground"
            aria-live="polite"
            data-testid="draft-status"
            data-hydrated={hydrated}
          >
            {status}
          </span>
          {autosave.hasFailedSave &&
            !conflict &&
            !autosave.conflictReloadFailure && (
              <Button
                size="sm"
                variant="secondary"
                loading={autosave.isSaving}
                onClick={() => void autosave.retrySaveAction()}
              >
                {t('rendering:editor.retrySave')}
              </Button>
            )}
        </div>
        {conflict && (
          <DraftRecovery
            ref={conflictButton}
            remote={conflict}
            local={editSet}
            version={autosave.version}
            items={items}
            regions={regions}
            busy={autosave.isSaving}
            failed={autosave.hasFailedSave}
            acceptSaved={autosave.acceptSaved}
            saveMineAction={autosave.saveMineAction}
          />
        )}
        {!renderOpen && !conflict && autosave.conflictReloadFailure && (
          <div className="flex flex-col items-start gap-2 text-sm">
            <DraftReloadNotice
              failure={autosave.conflictReloadFailure}
              loading={autosave.isReloadingConflict}
              onReload={() => void autosave.retryConflictReloadAction()}

              ref={reloadButtonRef}
            />
          </div>
        )}
        {!pendingSelection && (
          <p className="text-xs text-muted-foreground">{hint}</p>
        )}
        <p
          role="status"
          aria-atomic="true"
          data-testid="region-save-status"
          className={
            pendingSelection ? 'text-xs text-muted-foreground' : 'sr-only'
          }
        >
          {selectionStatus}
        </p>
        {showSaveControl && (
          <div
            ref={selectionControls}
            className="flex flex-wrap items-center gap-2 text-xs"
          >
            {showBrushControls && (
              <label className="flex items-center gap-2">
                {t('rendering:tools.brushSize')}
                <input
                  type="range"
                  min={0.005}
                  max={0.1}
                  step={0.005}
                  value={brushWidth}
                  onChange={(event) =>
                    setBrushWidth(Number(event.target.value))
                  }
                  className="w-32 accent-primary"
                />
              </label>
            )}
            <Button
              size="xs"
              focusableWhenDisabled
              disabled={
                pendingSelection
                  ? savingRegion || !saveFailed
                  : strokes.length === 0 || busy
              }
              loading={savingRegion}
              onClick={() =>
                saveRegion(pendingSelection ?? { source: 'brush', strokes })
              }
            >
              {t(
                saveFailed
                  ? 'rendering:tools.retrySelection'
                  : 'rendering:tools.saveBrush'
              )}
            </Button>
            {showBrushControls && (
              <Button
                size="xs"
                variant="ghost"
                disabled={strokes.length === 0}
                onClick={() => setStrokes([])}
              >
                {t('rendering:tools.clearBrush')}
              </Button>
            )}
            {saveFailed && pendingSelection && (
              <Button
                size="xs"
                variant="ghost"
                disabled={savingRegion}
                onClick={() => {
                  if (savingRegionRef.current) return;
                  finishSelection(pendingSelection, 'idle');
                  props.onDiscardRegion?.();
                }}
              >
                {t('rendering:tools.discardSelection')}
              </Button>
            )}
          </div>
        )}
        <Suspense
          fallback={
            <Skeleton
              className="w-full"
              style={{ aspectRatio: `${source.width} / ${source.height}` }}
            />
          }
        >
          <EditorCanvas
            source={source}
            editSet={editSet}
            items={items}
            regions={regions}
            selectedEditId={selectedEditId}
            highlightRegionId={hoverRegionId ?? activeRegionId}
            tool={tool}
            brushWidth={brushWidth}
            brushStrokes={strokes}
            manualDrawingDisabled={pendingSelection !== null}
            pendingLasso={
              pendingSelection?.source === 'lasso'
                ? pendingSelection.points
                : null
            }
            labels={{
              canvas: t('rendering:editor.canvasLabel'),
              loading: t('rendering:editor.loadingImage'),
              failed: t('rendering:editor.imageFailed'),
            }}
            onSelectEdit={(id) => store.getState().select(id)}
            onPlacementChange={(id, box, rotationDeg) =>
              apply(
                updateEdit(id, (edit) =>
                  edit.kind === 'placement'
                    ? { ...edit, box, rotationDeg }
                    : edit
                )
              )
            }
            onDropItem={place}
            onClickPoint={(point) => {
              setBusy(true);
              props
                .onSegmentAt(point)
                .finally(() => setBusy(false))
                .catch(() => undefined);
            }}
            onLasso={(points) => {
              if (pendingSelection) return;
              saveRegion({ source: 'lasso', points });
            }}
            onBrushStroke={(stroke) => {
              if (savingRegionRef.current || pendingSelection) return;
              setStrokes((current) => [...current, stroke]);
            }}
          />
        </Suspense>
      </div>

      <aside
        className="flex flex-col gap-6 self-start rounded-xl border bg-card p-4 shadow-soft"
        aria-label={t('rendering:edits.title')}
      >
        <section className="flex flex-col gap-2">
          <h2
            ref={itemsHeading}
            tabIndex={-1}
            className="rounded-sm text-xs font-semibold tracking-wide text-muted-foreground uppercase focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {t('rendering:items.title')}
          </h2>
          {itemsUnavailable?.type === 'loading' && (
            <div
              aria-busy="true"
              aria-label={t('rendering:items.loading')}
              role="group"
              className="grid grid-cols-4 gap-2"
            >
              {[0, 1, 2, 3].map((column) => (
                <div
                  key={column}
                  className="flex flex-col gap-1 rounded-lg border p-1"
                  aria-hidden
                >
                  <Skeleton className="aspect-square w-full rounded-md" />
                  <Skeleton className="h-4 w-full" />
                </div>
              ))}
            </div>
          )}
          <LiveStatus
            key={props.itemsQueryKey}
            message={t('rendering:items.loadFailed')}
            revision={itemLoadFailure?.errorUpdateCount}
          />
          {itemLoadFailure && (
            <div className="flex flex-wrap items-center gap-2">
              <p aria-hidden="true" className="text-xs text-muted-foreground">
                {t('rendering:items.loadFailed')}
              </p>
              <Button
                size="xs"
                variant="secondary"
                focusableWhenDisabled
                loading={itemLoadFailure.retrying}
                ref={retryItemsRef}
                onClick={() => void itemLoadFailure.retryAction()}
              >
                {t('rendering:items.retry')}
              </Button>
            </div>
          )}
          {!itemsUnavailable && props.items.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {t('rendering:items.empty')}
            </p>
          )}
          {props.items.length > 0 && (
            <ul className="grid grid-cols-4 gap-2">
              {props.items.map((item) => {
                const placeable = item.kind !== 'swatch' && item.ready;
                return (
                  <li key={item.id}>
                    <button
                      ref={placeItemRef}
                      type="button"
                      className="flex w-full flex-col items-center gap-1 rounded-lg border bg-card p-1 text-xs transition-colors hover:border-ring disabled:opacity-50"
                      draggable={placeable}
                      disabled={!placeable}
                      title={
                        item.kind === 'swatch'
                          ? t('rendering:items.swatchHint')
                          : item.ready
                            ? t('rendering:items.place', { name: item.name })
                            : t('rendering:items.notReady')
                      }
                      aria-label={t('rendering:items.place', {
                        name: item.name,
                      })}
                      data-testid="editor-item"
                      onDragStart={(event) => {
                        event.dataTransfer.setData(ITEM_DRAG_TYPE, item.id);
                        event.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => place(item.id, { x: 0.5, y: 0.5 })}
                    >
                      <img
                        src={item.imageUrl}
                        alt=""
                        draggable={false}
                        className="aspect-square w-full rounded-md bg-transparency-grid object-contain"
                      />
                      <span className="w-full truncate">{item.name}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {t('rendering:regions.title')}{' '}
            <span className="font-normal">({props.regions.length})</span>
          </h2>
          {props.regions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('rendering:regions.empty')}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-1">
              {props.regions.map((region) => (
                <li key={region.id}>
                  <Button
                    size="xs"
                    variant={
                      activeRegionId === region.id ? 'secondary' : 'ghost'
                    }
                    aria-pressed={activeRegionId === region.id}
                    data-testid="editor-region"
                    onMouseEnter={() => setHoverRegionId(region.id)}
                    onMouseLeave={() => setHoverRegionId(null)}
                    onClick={() =>
                      setActiveRegionId((id) =>
                        id === region.id ? null : region.id
                      )
                    }
                  >
                    {region.label}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {activeRegionId && regions.get(activeRegionId) && (
            <RegionActions
              key={activeRegionId}
              region={regions.get(activeRegionId) as EditorRegion}
              items={props.items}
              onAdd={(edit) => {
                apply(addEdit(edit));
                setActiveRegionId(null);
              }}
            />
          )}
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {t('rendering:edits.title')}
          </h2>
          {editSet.edits.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('rendering:edits.empty')}
            </p>
          ) : (
            <ol className="flex flex-col gap-2">
              {editSet.edits.map((edit) => (
                <li
                  key={edit.id}
                  data-testid="editor-edit"
                  data-kind={edit.kind}
                  className={`flex flex-col gap-1 rounded-md border p-2 text-sm ${selectedEditId === edit.id ? 'border-primary' : ''}`}
                  onClick={() => store.getState().select(edit.id)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      <EditDescription
                        edit={edit}
                        items={items}
                        regions={regions}
                      />
                    </span>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t('rendering:edits.delete')}
                      onClick={(event) => {
                        event.stopPropagation();
                        apply(removeEdit(edit.id));
                      }}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                  {edit.kind !== 'material' && (
                    <Input
                      size="sm"
                      value={edit.note}
                      placeholder={t('rendering:edits.notePlaceholder')}
                      aria-label={t('rendering:edits.note')}
                      onChange={(event) =>
                        apply(
                          updateEdit(edit.id, (current) =>
                            current.kind === 'material'
                              ? current
                              : { ...current, note: event.target.value }
                          )
                        )
                      }
                    />
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>

        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">{t('rendering:prompt.label')}</span>
          <Textarea
            value={editSet.prompt}
            rows={3}
            placeholder={t('rendering:prompt.placeholder')}
            onChange={(event) =>
              apply(setPrompt(event.target.value.slice(0, PROMPT_MAX_LENGTH)))
            }
          />
        </label>

        <div className="flex flex-col gap-1">
          <Button
            disabled={
              editSet.edits.length === 0 ||
              !!conflict ||
              !!autosave.conflictReloadFailure ||
              review.refreshing
            }
            loading={review.preparing}
            onClick={() => void review.requestReviewAction()}
            data-testid="open-render"
          >
            {review.preparing
              ? t('rendering:render.preparing')
              : t('rendering:render.open')}
          </Button>
          {review.preparing && (
            <Button variant="secondary" onClick={review.cancel}>
              {t('rendering:render.cancelReview')}
            </Button>
          )}
          {review.refreshing && (
            <p role="status">{t('rendering:render.refreshing')}</p>
          )}
          {editSet.edits.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {t('rendering:render.needsEdit')}
            </p>
          )}
        </div>
        <RenderDialog
          review={review.review}
          onClose={review.cancel}
          imageId={props.imageId}
          editSet={editSet}
          draftLoadVersion={draftLoadVersion}
          items={items}
          canReachServer={canReachServer}
          isCurrentReview={review.isCurrentReview}
          onRejected={review.onRejected}
          onSubmitted={props.onSubmitted}
        />
      </aside>
    </div>
  );
};

const EditorWithDraft = (
  props: RenderingEditorProps & { source: RenderSourceView; draft: Draft }
) => {
  const [store] = useState(() =>
    createDraftStore({
      editSet: props.draft.editSet,
      revision: props.draft.revision,
    })
  );
  return <EditorBody {...props} store={store} />;
};

/**
 * The edit surface for one render source: places mood-board items, turns
 * regions into edits, autosaves the draft and submits renders.
 */
export const RenderingEditor = (props: RenderingEditorProps) => {
  const scopeKey = useCurrentScopeKey();
  const source = useQuery(
    renderingQueries.source({ scopeKey, imageId: props.imageId })
  );
  const draft = useQuery({
    ...renderingQueries.draft({ scopeKey, imageId: props.imageId }),
    // The local store owns the draft after the first load.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  if (!source.data || !draft.data) {
    return <Skeleton className="aspect-video w-full" />;
  }
  return (
    <EditorWithDraft
      key={hashKey([scopeKey, source.data.designId, props.imageId])}
      {...props}
      source={source.data}
      draft={draft.data}
    />
  );
};
