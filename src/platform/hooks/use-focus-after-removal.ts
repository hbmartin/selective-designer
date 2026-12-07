import {
  type FocusEvent,
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';

/** Last focused target in each tracked React tree, including portals. */
const focusedTargets = new WeakMap<Element, EventTarget>();

/**
 * Spread on an element so that focus inside content it portals elsewhere,
 * such as a dialog opened from a trigger inside it, counts as its own. React
 * focus events bubble through portals, so the element sees that focus even
 * though the DOM puts it outside. This holds while a dialog closes, too.
 */
export const trackFocusThroughPortals = {
  onFocus: (event: FocusEvent<HTMLElement>) => {
    focusedTargets.set(event.currentTarget, event.target);
  },
  onBlur: (event: FocusEvent<HTMLElement>) => {
    if (focusedTargets.get(event.currentTarget) === event.target) {
      focusedTargets.delete(event.currentTarget);
    }
  },
};

/**
 * Whether focus is inside `element`, or inside content it portals when it
 * spreads `trackFocusThroughPortals`.
 */
const holdsFocus = (element: HTMLElement) => {
  const { activeElement, body } = element.ownerDocument;
  if (!activeElement || activeElement === body) return false;
  // Unmounting a focused portal can leave the record behind without a blur.
  return (
    element.contains(activeElement) ||
    focusedTargets.get(element) === activeElement
  );
};

/**
 * Orders `elements` for focus after `removed` leaves: the ones after it first,
 * then the ones before it, nearest first. Empty when `removed` is not listed.
 */
export const neighboursInFocusOrder = <T extends HTMLElement>(
  elements: readonly T[],
  removed: T
): T[] => {
  const index = elements.indexOf(removed);
  if (index < 0) return [];
  return [...elements.slice(index + 1), ...elements.slice(0, index).reverse()];
};

/**
 * Recovers keyboard focus when an element holding focus leaves the document.
 * The element holds focus when focus is inside it, or inside content it
 * portals when it spreads `trackFocusThroughPortals`.
 *
 * Attach the returned ref to one element or share it across multiple elements.
 * Focus moves to the first of these that takes focus: the replacement, each
 * candidate in order, then `fallback`. One removed or disabled in the same
 * commit does not take focus. An element that remains connected may have been
 * hidden by Suspense or reattached.
 *
 * `findTargets` runs before the element is detached and returns candidates in
 * focus order. Keep the callback stable between renders. `findReplacement`
 * runs after the commit, so it can find the element that took the removed
 * one's place, such as the same record rendered in another list.
 */
export const useFocusAfterRemoval = <T extends HTMLElement>(
  fallback: RefObject<HTMLElement | null>,
  {
    enabled = true,
    container,
    findTargets,
    findReplacement,
  }: {
    enabled?: boolean;
    container?: RefObject<HTMLElement | null>;
    findTargets?: (element: T) => readonly HTMLElement[];
    findReplacement?: (element: T) => HTMLElement | null | undefined;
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
        if (!holdsFocus(element)) return;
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
    const doc = removal.element.ownerDocument;
    const { activeElement, body } = doc;
    if (activeElement !== body && activeElement !== container?.current) return;
    const targets = [
      findReplacement?.(removal.element),
      ...removal.candidates,
      fallback.current,
    ];
    for (const target of targets) {
      if (!target) continue;
      target.focus();
      if (doc.activeElement === target) return;
    }
  });

  return elementRef;
};
