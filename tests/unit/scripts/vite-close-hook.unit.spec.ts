import { expect, it, vi } from 'vitest';
import type { Plugin, ResolvedConfig } from 'vite';
import {
  observeViteCloseHooks,
  wrapViteCloseHook,
} from '@tests/server/vite-close-hook';
import { createViteResourceObserver } from '@tests/server/vite-resource-observer';
import { withE2EViteOwnership } from '@tests/server/vite-owned-config';

it('normalizes synchronous throws and reports each invocation once', async () => {
  const failure = new Error('Synchronous failure');
  const callback = vi.fn(function (this: object) {
    expect(this).toBe(receiver);
    throw failure;
  });
  const receiver = {};
  const wrapper = wrapViteCloseHook(callback) as () => Promise<void>;
  expect(wrapViteCloseHook(wrapper)).toBe(wrapper);
  expect(wrapViteCloseHook(callback)).toBe(wrapper);
  const notify = vi.fn();
  const result = observeViteCloseHooks(notify, () =>
    Reflect.apply(wrapper, receiver, [])
  );
  expect(notify).toHaveBeenCalledExactlyOnceWith(result);
  await expect(result).rejects.toBe(failure);
  expect(callback).toHaveBeenCalledOnce();
});
it('keeps close promises attached to the active observer rather than the first generation', async () => {
  const firstGate = Promise.withResolvers<void>();
  const secondGate = Promise.withResolvers<void>();
  const firstFailure = new Error('First scope');
  const secondFailure = new Error('Second scope');
  const callback = vi
    .fn()
    .mockReturnValueOnce(firstGate.promise)
    .mockReturnValueOnce(secondGate.promise);
  const source = Object.freeze({
    name: 'shared-observers',
    closeServer: callback,
  });
  const facade = withE2EViteOwnership({ plugins: [source] })
    .plugins![1] as Plugin;
  const one = createViteResourceObserver();
  const two = createViteResourceObserver();
  const first = {
    plugins: [facade],
    environments: {},
  } as unknown as ResolvedConfig;
  const second = {
    plugins: [facade],
    environments: {},
  } as unknown as ResolvedConfig;
  const invoke = () =>
    Reflect.apply(facade.closeServer as () => Promise<void>, {}, []);
  const taskOne = one.run(first, invoke);
  const taskTwo = two.run(second, invoke);
  void taskOne.catch(() => {});
  void taskTwo.catch(() => {});
  const settledOne = one.settle(first);
  const settledTwo = two.settle(second);
  let finishedTwo = false;
  void settledTwo.then(() => {
    finishedTwo = true;
  });
  firstGate.reject(firstFailure);
  expect(await settledOne).toEqual([firstFailure]);
  expect(finishedTwo).toBe(false);
  expect(one.release(first)).toBe(true);
  secondGate.reject(secondFailure);
  expect(await settledTwo).toEqual([secondFailure]);
  expect(callback).toHaveBeenCalledTimes(2);
});

it('shares close observation with another loaded copy of the config helper', async () => {
  const callback = vi.fn(async () => {});
  const wrapper = wrapViteCloseHook(callback) as () => Promise<void>;
  vi.resetModules();
  const other = await import('@tests/server/vite-close-hook');
  const notify = vi.fn();
  const result = other.observeViteCloseHooks(notify, wrapper);
  await result;
  expect(notify).toHaveBeenCalledExactlyOnceWith(result);
  expect(other.wrapViteCloseHook(wrapper)).toBe(wrapper);
  expect(callback).toHaveBeenCalledOnce();
});
