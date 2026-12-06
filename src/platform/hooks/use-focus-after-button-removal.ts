import {
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';

export const useFocusAfterButtonRemoval = (
  fallback: RefObject<HTMLElement | null>,
  {
    enabled,
    container,
    scopeKey,
  }: {
    enabled: boolean;
    container?: RefObject<HTMLElement | null>;
    scopeKey?: string;
  }
) => {
  const removedFocus = useRef<{ scopeKey: string | undefined }>(null);
  const buttonRef = useCallback<RefCallback<HTMLButtonElement>>(
    (button) => {
      if (!button) return;
      return () => {
        removedFocus.current =
          button.ownerDocument.activeElement === button ? { scopeKey } : null;
      };
    },
    [scopeKey]
  );

  useLayoutEffect(() => {
    const removal = removedFocus.current;
    removedFocus.current = null;
    const target = fallback.current;
    if (
      !removal ||
      removal.scopeKey !== scopeKey ||
      !enabled ||
      !target?.isConnected
    )
      return;
    const { activeElement, body } = target.ownerDocument;
    if (activeElement === body || activeElement === container?.current) {
      target.focus();
    }
  });

  return buttonRef;
};
