import { type Ref, useId } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/platform/components/ui/button';

import type { DraftReloadFeedback } from './editor-types';

const reloadFailureMessages = {
  conflict: { initial: 'saveConflict', repeated: 'saveConflict' },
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
  replacesUnsavedChanges,
  ref,
}: {
  failure: DraftReloadFeedback;
  loading: boolean;
  onReload: () => void;
  replacesUnsavedChanges?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) => {
  const { t } = useTranslation(['rendering']);
  const warningId = useId();
  const { stage, attempt, repeated, retrySuperseded } = failure;

  return (
    <>
      <div
        key={attempt}
        className="space-y-1 text-destructive-text"
        role="alert"
      >
        <p>
          {retrySuperseded
            ? t('rendering:editor.reloadSuperseded')
            : t(
                `rendering:render.${reloadFailureMessages[stage][repeated ? 'repeated' : 'initial']}`
              )}
        </p>
        {replacesUnsavedChanges && (
          <p id={warningId}>
            {t('rendering:editor.reloadReplacesUnsavedChanges')}
          </p>
        )}
      </div>
      <Button
        ref={ref}
        size="sm"
        variant="secondary"
        focusableWhenDisabled
        aria-describedby={replacesUnsavedChanges ? warningId : undefined}
        loading={loading}
        onClick={onReload}
      >
        {t('rendering:render.reloadDraft')}
      </Button>
    </>
  );
};
