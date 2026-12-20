import { type Ref, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isDeepEqual } from 'remeda';
import { match } from 'ts-pattern';

import { useFocusAfterRemoval } from '@/platform/hooks/use-focus-after-removal';

import { Button } from '@/platform/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/platform/components/ui/dialog';

import type { ComparedDraft, ReadFailure } from './draft-session';
import type { EditorItem, EditorRegion } from './editor-types';
import { type Edit, type EditSet, zEdit } from '../../domain/edit-set';

type Labels = {
  items: ReadonlyMap<string, EditorItem>;
  regions: ReadonlyMap<string, EditorRegion>;
};

const EditDetail = ({ edit, items, regions }: Labels & { edit: Edit }) => {
  const { t } = useTranslation(['rendering']);
  const item = (id: string) => items.get(id)?.name ?? id;
  const region = (id: string) => regions.get(id)?.label ?? id;
  const percent = (n: number) => Number((n * 100).toFixed(2));
  const description = match(edit)
    .with({ kind: 'placement' }, ({ itemId, box, rotationDeg }) =>
      t('rendering:editor.comparePlacement', {
        item: item(itemId),
        x: percent(box.x),
        y: percent(box.y),
        w: percent(box.width),
        h: percent(box.height),
        angle: rotationDeg,
      })
    )
    .with({ kind: 'removal' }, ({ regionId }) =>
      t('rendering:edits.removal', { region: region(regionId) })
    )
    .with({ kind: 'replacement' }, ({ regionId, itemId }) =>
      t('rendering:edits.replacement', {
        region: region(regionId),
        item: item(itemId),
      })
    )
    .with({ kind: 'material' }, ({ regionId, swatchItemId, text }) =>
      t('rendering:edits.material', {
        region: region(regionId),
        material: [swatchItemId && item(swatchItemId), text]
          .filter(Boolean)
          .join(' · '),
      })
    )
    .exhaustive();
  return (
    <>
      {description}
      {'note' in edit && edit.note && (
        <p className="whitespace-pre-wrap text-muted-foreground">{edit.note}</p>
      )}
    </>
  );
};

const editSchema = zEdit();
const matchesEdit = (left: Edit, right: Edit) => {
  const a = editSchema.safeParse(left);
  const b = editSchema.safeParse(right);
  return a.success && b.success && isDeepEqual(a.data, b.data);
};

const Version = ({
  title,
  value,
  other,
  items,
  regions,
}: Labels & { title: string; value: EditSet; other: EditSet }) => {
  const { t } = useTranslation(['rendering']);
  const previousById = new Map(other.edits.map((edit) => [edit.id, edit]));
  const ids = new Set(value.edits.map((edit) => edit.id));
  // Insertions and removals do not change the order of the surviving edits.
  const shared = value.edits.filter((edit) => previousById.has(edit.id));
  const previousOrder = other.edits.filter((edit) => ids.has(edit.id));
  return (
    <section className="min-w-0 space-y-2 rounded-lg border p-3 text-sm [overflow-wrap:anywhere]">
      <h3 className="font-semibold">{title}</h3>
      <p className="whitespace-pre-wrap">
        {value.prompt || t('rendering:editor.noPrompt')}
      </p>
      <ol className="list-decimal space-y-2 ps-4">
        {value.edits.map((edit) => {
          const previous = previousById.get(edit.id);
          return (
            <li key={edit.id}>
              {!previous ? (
                <strong>{t('rendering:editor.onlyHere')} </strong>
              ) : !matchesEdit(previous, edit) ||
                previousOrder[shared.indexOf(edit)]?.id !== edit.id ? (
                <strong>{t('rendering:editor.changedEdit')} </strong>
              ) : null}
              <EditDetail edit={edit} items={items} regions={regions} />
            </li>
          );
        })}
      </ol>
    </section>
  );
};

export const DraftRecovery = ({
  ref,
  local,
  version,
  remote,
  items,
  regions,
  busy,
  failed,
  checking,
  failure,
  retryReadAction,
  cancelChoice,
  acceptSaved,
  saveMineAction,
}: Labels &
  ComparedDraft & {
    ref?: Ref<HTMLButtonElement>;
    local: EditSet;
    busy: boolean;
    failed: boolean;
    checking: boolean;
    failure: ReadFailure | null;
    retryReadAction: () => void;
    cancelChoice: () => void;
    acceptSaved: (comparison: ComparedDraft) => void;
    saveMineAction: (comparison: ComparedDraft) => Promise<void>;
  }) => {
  const { t } = useTranslation(['rendering']);
  const [opened, setOpened] = useState<ComparedDraft | null>(null);
  const comparison = { version, remote };
  const close = () => {
    cancelChoice();
    setOpened(null);
  };
  const stay = useRef<HTMLButtonElement>(null);
  const retry = useFocusAfterRemoval<HTMLButtonElement>(stay);
  const changed =
    !!opened &&
    (version !== opened.version || remote.revision !== opened.remote.revision);
  const blocked = busy || checking || !!failure || changed;
  useLayoutEffect(() => {
    if (changed) stay.current?.focus({ preventScroll: true });
  }, [changed, version, remote.revision]);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-status-warning p-3 text-sm text-status-warning-foreground">
      <p role="alert">{t('rendering:editor.pausedConflict')}</p>
      <Button
        ref={ref}
        size="sm"
        variant="secondary"
        onClick={() => setOpened(comparison)}
      >
        {t('rendering:editor.reviewChanges')}
      </Button>
      <Dialog
        open={!!opened}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          initialFocus={stay}
          className="grid-rows-[auto_minmax(0,1fr)_auto] gap-3 p-4 sm:max-w-2xl sm:p-6"
        >
          <DialogHeader>
            <DialogTitle>{t('rendering:editor.reviewChanges')}</DialogTitle>
            <DialogDescription>
              {t('rendering:editor.replaceWarning')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody
            key={`${version}-${remote.revision}`}
            className="space-y-3 overflow-y-auto"
          >
            {failure ? (
              <DraftReloadNotice
                ref={retry}
                failure={failure}
                loading={checking}
                onReload={retryReadAction}
              />
            ) : checking ? (
              <p role="status">{t('rendering:render.refreshing')}</p>
            ) : (
              failed &&
              !busy && (
                <p role="alert" className="text-destructive-text">
                  {t('rendering:editor.saveFailed')}
                </p>
              )
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Version
                title={t('rendering:editor.mine')}
                value={local}
                other={remote.editSet}
                items={items}
                regions={regions}
              />
              <Version
                title={t('rendering:editor.theirs', {
                  revision: remote.revision,
                })}
                value={remote.editSet}
                other={local}
                items={items}
                regions={regions}
              />
            </div>
          </DialogBody>
          <div className="space-y-3">
            {changed && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-status-warning p-2 text-status-warning-foreground">
                <p
                  key={`${version}-${remote.revision}`}
                  role="alert"
                  className="min-w-40 flex-1 font-medium"
                >
                  {t('rendering:editor.comparisonChanged')}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setOpened(comparison);
                    stay.current?.focus();
                  }}
                >
                  {t('rendering:editor.confirmComparison')}
                </Button>
              </div>
            )}
            <DialogFooter>
              <Button ref={stay} variant="ghost" onClick={close}>
                {t('rendering:editor.leaveStay')}
              </Button>
              <Button
                variant="secondary"
                focusableWhenDisabled={checking}
                disabled={blocked}
                onClick={() => acceptSaved(comparison)}
              >
                {t('rendering:editor.useSaved')}
              </Button>
              <Button
                focusableWhenDisabled={busy}
                loading={busy}
                disabled={blocked}
                onClick={() => void saveMineAction(comparison)}
              >
                {t('rendering:editor.saveMine')}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};

const reloadFailureMessages = {
  fetch: { initial: 'reloadFailed', repeated: 'retryReloadFailed' },
  apply: { initial: 'applyReloadFailed', repeated: 'retryApplyReloadFailed' },
  unexpected: {
    initial: 'unexpectedReloadFailed',
    repeated: 'retryUnexpectedReloadFailed',
  },
} as const;

export const DraftReloadNotice = ({
  failure,
  loading,
  onReload,

  ref,
}: {
  failure: ReadFailure;
  loading: boolean;
  onReload: () => void;

  ref?: Ref<HTMLButtonElement>;
}) => {
  const { t } = useTranslation(['rendering']);

  const { stage, attempt, repeated } = failure;

  return (
    <>
      <div
        key={attempt}
        className="space-y-1 text-destructive-text"
        role="alert"
      >
        <p>
          {t(
            `rendering:render.${reloadFailureMessages[stage][repeated ? 'repeated' : 'initial']}`
          )}
        </p>
      </div>
      <p>{t('rendering:editor.pausedReload')}</p>
      <Button
        ref={ref}
        size="sm"
        variant="secondary"
        focusableWhenDisabled

        loading={loading}
        onClick={onReload}
      >
        {t('rendering:render.reloadDraft')}
      </Button>
    </>
  );
};
