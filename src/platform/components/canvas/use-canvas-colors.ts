import { useSyncExternalStore } from 'react';

export type CanvasColors = {
  /** Selection and active outlines. */
  accent: string;
  /** Region highlights. */
  highlight: string;
  /** Removal and destructive marks. */
  danger: string;
  /** Text on top of the image; drawn on `labelBackground`. */
  label: string;
  /** Solid tag behind label text, so it reads on any image. */
  labelBackground: string;
};

const FALLBACK: CanvasColors = {
  accent: 'dodgerblue',
  highlight: 'orange',
  danger: 'crimson',
  label: 'white',
  labelBackground: 'black',
};

const read = (style: CSSStyleDeclaration, name: string, fallback: string) =>
  style.getPropertyValue(name).trim() || fallback;

const readColors = (): CanvasColors => {
  const style = window.getComputedStyle(document.documentElement);
  return {
    accent: read(style, '--chart-2', FALLBACK.accent),
    highlight: read(style, '--chart-1', FALLBACK.highlight),
    danger: read(style, '--destructive', FALLBACK.danger),
    label: read(style, '--background', FALLBACK.label),
    labelBackground: read(style, '--foreground', FALLBACK.labelBackground),
  };
};

const sameColors = (a: CanvasColors, b: CanvasColors) =>
  a.accent === b.accent &&
  a.highlight === b.highlight &&
  a.danger === b.danger &&
  a.label === b.label &&
  a.labelBackground === b.labelBackground;

// Tokens are read once and again only after the theme may have changed:
// reading computed style on every render of a canvas being drawn on is waste.
let current: CanvasColors | null = null;
let stale = true;

const getSnapshot = (): CanvasColors => {
  if (!current || stale) {
    const next = readColors();
    // Keep the same object when nothing changed, so consumers do not re-render.
    if (!current || !sameColors(current, next)) current = next;
    stale = false;
  }
  return current;
};

const subscribe = (notify: () => void) => {
  const changed = () => {
    stale = true;
    notify();
  };
  // The theme is a class (or attribute, or inline tokens) on the root element.
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme'],
  });
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  systemTheme.addEventListener('change', changed);
  // Anything that changed before this subscription started.
  stale = true;
  return () => {
    observer.disconnect();
    systemTheme.removeEventListener('change', changed);
  };
};

/**
 * Canvas drawing needs concrete color strings; read them from the design
 * tokens (custom properties resolve to concrete values when computed), and
 * read them again when the theme changes.
 */
export const useCanvasColors = (): CanvasColors =>
  useSyncExternalStore(subscribe, getSnapshot, () => FALLBACK);
