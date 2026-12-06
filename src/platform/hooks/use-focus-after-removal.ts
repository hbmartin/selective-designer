import {
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';

/**
 * Recovers keyboard focus when an element containing focus leaves the document.
 *
 * Attach the returned ref to one element or share it across multiple elements.
 * Focus moves to the first connected candidate or to `fallback`. An element
 * that remains connected may have been hidden by Suspense or reattached.
 *
 * `findTargets` runs before the element is detached and returns candidates in
 * focus order. Keep the callback stable between renders.
 */
export const useFocusAfterRemoval = <T extends HTMLElement>(
  fallback: RefObject<HTMLElement | null>,
  {
    enabled = true,
    container,
    findTargets,
  }: {
    enabled?: boolean;
    container?: RefObject<HTMLElement | null>;
    findTargets?: (element: T) => readonly HTMLElement[];
  } = {}
): RefCallback<T> => {
  const removedFocus = useRef<{
    element: T;
    candidates: readonly HTMLElement[];
  }>(null);
  const elementRef = useCallback<RefCallback<T>>(
    (element) => {
      if (!element) return;
      return () => {
        if (!element.contains(element.ownerDocument.activeElement)) return;
        removedFocus.current = {
          element,
          candidates: findTargets?.(element) ?? [],
        };
      };
    },
    [findTargets]
  );

  useLayoutEffect(() => {
    const removal = removedFocus.current;
    removedFocus.current = null;
    if (!removal || removal.element.isConnected || !enabled) return;
    const target =
      removal.candidates.find((candidate) => candidate.isConnected) ??
      fallback.current;
    if (!target?.isConnected) return;
    const { activeElement, body } = target.ownerDocument;
    if (activeElement === body || activeElement === container?.current) {
      target.focus();
    }
  });

  return elementRef;
};
