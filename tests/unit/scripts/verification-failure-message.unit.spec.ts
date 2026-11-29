import { expect, it } from 'vitest';
import { verificationFailureMessage } from '@tests/support/verification-failure-message';

it.each([
  { name: 'null prototype', create: () => Object.create(null) },
  {
    name: 'throwing coercion',
    create: () => ({
      toString() {
        throw new Error('coercion rejected');
      },
    }),
  },
  {
    name: 'throwing message',
    create: () =>
      Object.defineProperty(new Error(), 'message', {
        get() {
          throw new Error('message rejected');
        },
      }),
  },
  {
    name: 'revoked proxy',
    create: () => {
      const p = Proxy.revocable({}, {});
      p.revoke();
      return p.proxy;
    },
  },
])('uses a stable fallback for $name without throwing', ({ create }) => {
  expect(verificationFailureMessage(create())).toBe('Unprintable failure');
});
it.each([
  [new Error('original'), 'original'],
  ['original', 'original'],
  [undefined, 'undefined'],
  [null, 'null'],
  [42, '42'],
])('retains ordinary diagnostic %s', (value, expected) => {
  expect(verificationFailureMessage(value)).toBe(expected);
});
