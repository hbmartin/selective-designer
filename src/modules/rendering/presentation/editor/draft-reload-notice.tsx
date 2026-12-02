import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/platform/components/ui/button';

import type { DraftReloadFeedback } from './editor-types';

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
  const { stage, attempt, repeated } = failure;

  return (
    <>
      <p key={attempt} className="text-destructive-text" role="alert">
        {t(
          `rendering:render.${reloadFailureMessages[stage][repeated ? 'repeated' : 'initial']}`
        )}
        {replacesUnsavedChanges &&
          ` ${t('rendering:editor.reloadReplacesUnsavedChanges')}`}
      </p>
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
