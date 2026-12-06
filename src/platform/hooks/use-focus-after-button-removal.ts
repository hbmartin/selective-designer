import {
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';

/**
 * Keeps keyboard focus in place when a focused button leaves the document.
 *
 * Attach the returned ref to one button or to many. When the focused one is
 * removed, focus moves to `findTarget`'s result, or to `fallback`. A button
 * that is still connected was only hidden (by Suspense) or re-attached, so
 * focus stays where the browser left it.
 *
 * `findTarget` runs while the removed button is still in the document. It
 * must keep the same identity between renders.
 */
export const useFocusAfterButtonRemoval = (
  fallback: RefObject<HTMLElement | null>,
  {
    enabled,
    container,
    findTarget,
  }: {
    enabled: boolean;
    container?: RefObject<HTMLElement | null>;
    findTarget?: (button: HTMLButtonElement) => HTMLElement | null;
  }
) => {
  const removedFocus = useRef<{
    button: HTMLButtonElement;
    target: HTMLElement | null;
  }>(null);
  const buttonRef = useCallback<RefCallback<HTMLButtonElement>>(
    (button) => {
      if (!button) return;
      return () => {
        if (button.ownerDocument.activeElement !== button) return;
        removedFocus.current = {
          button,
          target: findTarget?.(button) ?? null,
        };
      };
    },
    [findTarget]
  );

  useLayoutEffect(() => {
    const removal = removedFocus.current;
    removedFocus.current = null;
    if (!removal || removal.button.isConnected || !enabled) return;
    const target = removal.target?.isConnected
      ? removal.target
      : fallback.current;
    if (!target?.isConnected) return;
    const { activeElement, body } = target.ownerDocument;
    if (activeElement === body || activeElement === container?.current) {
      target.focus();
    }
  });

  return buttonRef;
};
