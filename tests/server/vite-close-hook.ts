import { AsyncLocalStorage } from 'node:async_hooks';
import type { Plugin } from 'vite';

type Hook = NonNullable<Plugin['closeServer']>;
type Callback = Extract<Hook, Function>;
type LifecycleHook = { active: boolean };
type CloseHookState = {
  context: AsyncLocalStorage<(promise: Promise<unknown>) => void>;
  lifecycle: AsyncLocalStorage<LifecycleHook>;
  wrappers: WeakMap<Callback, Callback>;
  wrapped: WeakSet<Callback>;
};
// Vite bundles config imports separately from the launcher's module graph.
// Keep only weak handler caches and an async notification context across copies.
const stateKey = Symbol.for('selective-designer.e2e-vite-close-hooks');
const registry = globalThis as typeof globalThis & {
  [stateKey]?: CloseHookState;
};
const { context, lifecycle, wrappers, wrapped } = (registry[stateKey] ??= {
  context: new AsyncLocalStorage<(promise: Promise<unknown>) => void>(),
  lifecycle: new AsyncLocalStorage<LifecycleHook>(),
  wrappers: new WeakMap<Callback, Callback>(),
  wrapped: new WeakSet<Callback>(),
});

export function inViteLifecycleHook() {
  return lifecycle.getStore()?.active === true;
}

export function runViteLifecycleHook<T>(action: (finish: () => void) => T): T {
  const hook = { active: true };
  return lifecycle.run(hook, () =>
    action(() => {
      hook.active = false;
    })
  );
}

export function observeViteCloseHooks<T>(
  notify: (promise: Promise<unknown>) => void,
  action: () => T
): T {
  return context.run(notify, action);
}
export function wrapViteCloseHook(
  hook: Plugin['closeServer']
): Plugin['closeServer'] {
  if (!hook) return hook;
  const callback = typeof hook === 'function' ? hook : hook.handler;
  if (wrapped.has(callback)) return hook;
  let handler = wrappers.get(callback);
  if (!handler) {
    handler = function (
      this: ThisParameterType<Callback>,
      ...args: Parameters<Callback>
    ) {
      const promise = runViteLifecycleHook((finish) =>
        Promise.resolve()
          .then(() => callback.apply(this, args))
          .finally(finish)
      );
      void promise.catch(() => {});
      context.getStore()?.(promise);
      return promise;
    };
    wrapped.add(handler);
    wrappers.set(callback, handler);
  }
  return typeof hook === 'function' ? handler : { ...hook, handler };
}
