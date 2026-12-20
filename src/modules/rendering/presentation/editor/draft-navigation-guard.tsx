import { type ShouldBlockFn, useBlocker } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { useTranslation } from 'react-i18next';
import { match } from 'ts-pattern';

import { Button } from '@/platform/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/platform/components/ui/dialog';

import type { ImageId } from '@/modules/kernel';

import type { DraftStore } from './draft-store';
import type { LeaveOutcome } from './use-draft-session';

type LeaveDecision = { resolve: (block: boolean) => void };
type LeaveFailure = Exclude<LeaveOutcome, 'ready' | 'conflict'>;

export const DraftNavigationGuard = ({
  store,
  imageId,
  baseImageId,
  requestLeaveAction,
  discardUnsent,
  cancel,
  focusRecovery,
  isSaving,
  checking,
}: {
  store: DraftStore;
  imageId: ImageId;
  baseImageId: ImageId;
  requestLeaveAction: () => Promise<LeaveOutcome>;
  discardUnsent: () => void;
  cancel: () => void;
  focusRecovery: () => void;
  isSaving: boolean;
  checking: boolean;
}) => {
  const { t } = useTranslation(['rendering']);
  const decision = useRef<LeaveDecision | null>(null);
  const stayButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<LeaveFailure | null>(null);
  const [isPending, startTransition] = useTransition();
  const isDirty = useCallback(() => {
    const { version, savedVersion } = store.getState();
    return version !== savedVersion;
  }, [store]);

  const shouldBlockFn = useCallback<ShouldBlockFn>(
    ({ current, next }) => {
      if (decision.current) return true;
      const source =
        'sourceImageId' in next.search ? next.search.sourceImageId : undefined;
      const nextImageId = typeof source === 'string' ? source.trim() : source;
      const keepsImage =
        nextImageId === imageId ||
        (nextImageId === undefined && imageId === baseImageId);
      if (
        (current.routeId === next.routeId &&
          current.pathname === next.pathname &&
          keepsImage) ||
        !isDirty()
      )
        return false;
      return new Promise<boolean>((resolve) => {
        decision.current = { resolve };
        cancel();
        setFailure(null);
        setOpen(true);
      });
    },
    [baseImageId, imageId, isDirty, cancel]
  );
  useBlocker({ enableBeforeUnload: isDirty, shouldBlockFn });

  useEffect(
    () => () => {
      decision.current?.resolve(true);
      decision.current = null;
    },
    []
  );

  const finish = (attempt: LeaveDecision, block: boolean) => {
    if (decision.current !== attempt) return;
    decision.current = null;

    setOpen(false);
    attempt.resolve(block);
  };

  const keepEditing = () => {
    if (decision.current) {
      cancel();
      finish(decision.current, true);
    }
  };

  const saveAndLeave = () => {
    const attempt = decision.current;
    if (!attempt || isPending) return;
    if (!isDirty()) {
      finish(attempt, false);
      return;
    }
    setFailure(null);
    startTransition(async () => {
      const result = await requestLeaveAction();
      if (decision.current !== attempt) return;
      if (result === 'conflict') {
        finish(attempt, true);
        requestAnimationFrame(focusRecovery);
        return;
      }
      if (result === 'ready' && !isDirty()) finish(attempt, false);
      else setFailure(result === 'ready' ? 'draft_changed' : result);
    });
  };

  const errorMessage = match(failure)
    .with('offline', () => t('rendering:editor.saveOffline'))
    .with('save_failed', () => t('rendering:editor.saveFailed'))
    .with('draft_changed', () => t('rendering:editor.leaveDraftChanged'))
    .with('reload_failed', () => t('rendering:editor.leaveReloadFailed'))
    .with(null, () => null)
    .exhaustive();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) keepEditing();
      }}
    >
      <DialogContent initialFocus={stayButton} hideCloseButton>
        <DialogHeader>
          <DialogTitle>{t('rendering:editor.leaveTitle')}</DialogTitle>
          <DialogDescription>
            {t('rendering:editor.leaveDescription')}
          </DialogDescription>
        </DialogHeader>
        {isSaving && <p>{t('rendering:editor.leaveSaving')}</p>}
        {checking && <p role="status">{t('rendering:render.refreshing')}</p>}
        {errorMessage && (
          <p className="text-destructive-text" role="alert">
            {errorMessage}
          </p>
        )}
        <DialogFooter className="flex-wrap">
          <Button ref={stayButton} variant="ghost" onClick={keepEditing}>
            {t('rendering:editor.leaveStay')}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              if (!decision.current) return;
              discardUnsent();
              finish(decision.current, false);
            }}
          >
            {t('rendering:editor.leaveDiscard')}
          </Button>
          <Button
            focusableWhenDisabled
            loading={isPending}
            onClick={saveAndLeave}
          >
            {t('rendering:editor.leaveSave')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
