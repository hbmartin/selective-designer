import {
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';

export const useDraftReloadFocus = (
  fallback: RefObject<HTMLElement | null>,
  active: boolean,
  container?: RefObject<HTMLElement | null>
) => {
  const focusedButtonRemoved = useRef(false);
  const reloadButtonRef = useCallback<RefCallback<HTMLButtonElement>>(
    (button) => {
      if (!button) return;
      return () => {
        focusedButtonRemoved.current =
          button.ownerDocument.activeElement === button;
      };
    },
    []
  );

  useLayoutEffect(() => {
    if (!focusedButtonRemoved.current) return;
    focusedButtonRemoved.current = false;
    const target = fallback.current;
    if (!active || !target) return;
    const { activeElement, body } = target.ownerDocument;
    if (activeElement === body || activeElement === container?.current) {
      target.focus();
    }
  });

  return reloadButtonRef;
};
