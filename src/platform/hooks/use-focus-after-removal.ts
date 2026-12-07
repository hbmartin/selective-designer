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
 * though the DOM puts it outside.
 *
 * This holds while a dialog closes, too, except on WebKit when a text field
 * in it has focus: Base UI blurs that field as the popup closes, which ends
 * the record. Call `holdFocusThroughClose` before such a close when the
 * element may unmount in the same update.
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

// Both copied from Base UI 1.9.0, which blurs a focused text field inside a
// closing popup on WebKit only (`FloatingFocusManager`): its engine check from
// `@base-ui/utils/platform` and its `TYPEABLE_SELECTOR`.
const isWebKit = () =>
  typeof CSS !== 'undefined' && CSS.supports('-webkit-backdrop-filter:none');
const TYPEABLE_SELECTOR =
  "input:not([type='hidden']):not([disabled])," +
  "[contenteditable]:not([contenteditable='false']),textarea:not([disabled])";

/**
 * Call just before closing an open `popup` whose owner may unmount in the same
 * update. On WebKit, Base UI blurs a text field focused inside a closing popup,
 * so `trackFocusThroughPortals` loses track of it; this moves focus from such
 * a field to the popup itself, which stays tracked. Elsewhere, and when no text
 * field in the popup has focus, it does nothing, so a screen reader does not
 * announce the dialog again.
 */
export const holdFocusThroughClose = (popup: HTMLElement | null) => {
  if (!popup || !isWebKit() || !popup.hasAttribute('data-open')) return;
  const { activeElement } = popup.ownerDocument;
  if (
    activeElement instanceof HTMLElement &&
    activeElement.matches(TYPEABLE_SELECTOR) &&
    popup.contains(activeElement)
  ) {
    popup.focus({ preventScroll: true });
  }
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
