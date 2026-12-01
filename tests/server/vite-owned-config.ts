import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  InlineConfig,
  Plugin,
  PluginOption,
  ResolvedConfig,
  UserConfig,
  ViteDevServer,
  Logger,
} from 'vite';
import { createLogger } from 'vite';
import { runViteLifecycleHook, wrapViteCloseHook } from './vite-close-hook';

const ownerName = 'e2e-owned-database';
export type ViteOwnerApi = {
  prepare(config: ResolvedConfig): void;
  register(server: ViteDevServer): void;
  checkConfiguration?(server: ViteDevServer): void;
  isFinalClose?: () => boolean;
};
function owner(config: ResolvedConfig): ViteOwnerApi {
  const api = config.plugins.find((plugin) => plugin.name === ownerName)
    ?.api as ViteOwnerApi | undefined;
  if (!api) throw new Error('E2E Vite configuration has no resource owner');
  return api;
}
type FacadeState = {
  facades: WeakMap<Plugin, Plugin>;
  facadeMarker: symbol;
  facadeTokens: WeakMap<object, Plugin>;
  resolvedWrappers: WeakMap<Function, Function>;
  configureWrappers: WeakMap<Function, Function>;
};
// Config bundles and the launcher must recognize each other's protected views.
const facadeStateKey = Symbol.for('selective-designer.e2e-vite-plugin-facades');
const facadeRegistry = globalThis as typeof globalThis & {
  [facadeStateKey]?: FacadeState;
};
const {
  facades,
  facadeMarker,
  facadeTokens,
  resolvedWrappers,
  configureWrappers,
} = (facadeRegistry[facadeStateKey] ??= {
  facades: new WeakMap<Plugin, Plugin>(),
  facadeMarker: Symbol('e2e-plugin-facade'),
  facadeTokens: new WeakMap<object, Plugin>(),
  resolvedWrappers: new WeakMap<Function, Function>(),
  configureWrappers: new WeakMap<Function, Function>(),
});
const lifecycleKeys = [
  'configResolved',
  'configureServer',
  'closeServer',
] as const;
/** Resolve raw callbacks through a protected view, without rewriting frozen plugins. */
function writablePlugin(source: Plugin): Plugin {
  const previous = facades.get(source);
  if (previous) return previous;
  const token = Reflect.getOwnPropertyDescriptor(source, facadeMarker)
    ?.value as object | undefined;
  const alias = token && facadeTokens.get(token);
  if (alias) return alias;
  const target = Object.create(Object.getPrototypeOf(source)) as Plugin;
  const aliasKey = facadeMarker;
  const aliasToken = {};
  const localLifecycle = new Set<PropertyKey>();
  Object.defineProperty(target, aliasKey, {
    value: aliasToken,
    configurable: true,
  });
  function isLifecycle(
    key: PropertyKey
  ): key is (typeof lifecycleKeys)[number] {
    return lifecycleKeys.some((lifecycle) => lifecycle === key);
  }
  function descriptorFor(key: PropertyKey) {
    for (
      let object: object | null = source;
      object;
      object = Object.getPrototypeOf(object)
    ) {
      const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
      if (descriptor) return { descriptor, own: object === source };
    }
    return undefined;
  }
  function isAlias(receiver: unknown): boolean {
    if (receiver === facade) return true;
    if (
      (typeof receiver !== 'object' || receiver === null) &&
      typeof receiver !== 'function'
    )
      return false;
    try {
      return (
        Reflect.getOwnPropertyDescriptor(receiver, aliasKey)?.value ===
        aliasToken
      );
    } catch {
      return false;
    }
  }
  const facade: Plugin = new Proxy(target, {
    get(object, key, receiver) {
      const value = Object.hasOwn(object, key)
        ? Reflect.get(object, key, receiver)
        : Reflect.get(source, key, isAlias(receiver) ? source : receiver);
      return isLifecycle(key) ? decorateLifecycle(key, value) : value;
    },
    set(object, key, value: unknown, receiver): boolean {
      const lifecycle = isLifecycle(key);
      if (
        Object.hasOwn(object, key) &&
        (!lifecycle || localLifecycle.has(key))
      ) {
        const descriptor = Reflect.getOwnPropertyDescriptor(object, key)!;
        return Reflect.set(
          object,
          key,
          value,
          lifecycle && 'value' in descriptor ? object : receiver
        );
      }
      const found = descriptorFor(key);
      const descriptor = found?.descriptor;
      const direct = lifecycle || isAlias(receiver);
      if (descriptor?.set && !(lifecycle && Object.isFrozen(source)))
        return Reflect.set(source, key, value, direct ? source : receiver);
      const canWrite = descriptor
        ? 'value' in descriptor &&
          descriptor.writable &&
          (found!.own || Object.isExtensible(source))
        : Object.isExtensible(source);
      if (direct && canWrite) return Reflect.set(source, key, value, source);
      if (lifecycle) {
        const accepted = Reflect.defineProperty(object, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        if (accepted) localLifecycle.add(key);
        return accepted;
      }
      const destination = receiver === facade ? object : receiver;
      if (
        (typeof destination !== 'object' || destination === null) &&
        typeof destination !== 'function'
      )
        return false;
      const own = isAlias(receiver)
        ? undefined
        : Reflect.getOwnPropertyDescriptor(destination, key);
      if (own) {
        if (!('value' in own) || !own.writable) return false;
        return Reflect.defineProperty(destination, key, { value });
      }
      return Reflect.defineProperty(destination, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
    has: (object, key) => key in object || key in source,
    ownKeys: (object) => [
      ...new Set(
        [...Reflect.ownKeys(source), ...Reflect.ownKeys(object)].filter(
          (key) => key !== aliasKey
        )
      ),
    ],
    getOwnPropertyDescriptor(object, key) {
      const own = Object.getOwnPropertyDescriptor(object, key);
      if (own) return own;
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      return descriptor && { ...descriptor, configurable: true };
    },
    defineProperty(object, key, descriptor) {
      if (
        key === aliasKey ||
        (isLifecycle(key) && descriptor.configurable === false)
      )
        return false;
      const accepted = Reflect.defineProperty(object, key, descriptor);
      if (accepted && isLifecycle(key)) localLifecycle.add(key);
      return accepted;
    },
    deleteProperty(object, key) {
      if (
        key === aliasKey ||
        lifecycleKeys.some((lifecycle) => lifecycle === key)
      )
        return false;
      if (Object.hasOwn(object, key))
        return Reflect.deleteProperty(object, key);
      return !Object.hasOwn(source, key);
    },
    preventExtensions: () => false,
  });
  for (const key of lifecycleKeys) {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get: () => Reflect.get(source, key, source),
      set: (value: unknown) => {
        Reflect.set(facade, key, value);
      },
    });
  }
  facades.set(source, facade);
  facades.set(facade, facade);
  facadeTokens.set(aliasToken, facade);
  return facade;
}
function decorateLifecycle(
  key: (typeof lifecycleKeys)[number],
  value: unknown
): unknown {
  if (!value) return value;
  if (key === 'closeServer')
    return wrapViteCloseHook(value as Plugin['closeServer']);
  const hook = value as NonNullable<
    Plugin['configResolved'] | Plugin['configureServer']
  >;
  const callback = typeof hook === 'function' ? hook : hook.handler;
  const cache = key === 'configResolved' ? resolvedWrappers : configureWrappers;
  let handler = cache.get(callback);
  if (!handler) {
    handler =
      key === 'configResolved'
        ? async function (this: unknown, config: ResolvedConfig) {
            try {
              await (callback as Function).call(this, config);
            } finally {
              owner(config).prepare(config);
            }
          }
        : async function (this: unknown, server: ViteDevServer) {
            const api = owner(server.config);
            api.register(server);
            try {
              const post = await runViteLifecycleHook(async (finish) => {
                try {
                  return (await (callback as Function).call(this, server)) as
                    | (() => void)
                    | undefined;
                } finally {
                  finish();
                }
              });
              api.checkConfiguration?.(server);
              if (post)
                return () =>
                  runViteLifecycleHook((finish) => {
                    try {
                      post();
                    } finally {
                      finish();
                      api.prepare(server.config);
                      api.register(server);
                    }
                    api.checkConfiguration?.(server);
                  });
            } finally {
              api.prepare(server.config);
              api.register(server);
            }
          };
    cache.set(callback, handler);
    cache.set(handler, handler);
  }
  return typeof hook === 'function' ? handler : { ...hook, handler };
}
function wrapPlugin(input: PluginOption): PluginOption {
  if (!input) return input;
  if (Array.isArray(input)) return input.map(wrapPlugin);
  if ('then' in input) return input.then(wrapPlugin);
  return writablePlugin(input);
}
function registrar(): Plugin {
  return {
    name: 'e2e-config-resource-registrar',
    enforce: 'pre',
    configResolved: {
      order: 'pre',
      handler(config) {
        owner(config).prepare(config);
      },
    },
    configureServer: {
      order: 'pre',
      handler(server) {
        owner(server.config).register(server);
      },
    },
  };
}
/** Runs at the raw config boundary; resolved configuration remains read-only. */
export function withE2EViteOwnership(config: UserConfig): UserConfig {
  return {
    ...config,
    plugins: [registrar(), ...(config.plugins ?? []).map(wrapPlugin)],
  };
}
export async function createOwnedViteConfig(
  inline: InlineConfig,
  ownerPlugin: Plugin,
  decorateLogger?: (logger: Logger) => Logger
) {
  const config = {
    ...inline,
    plugins: [
      ownerPlugin,
      ...(inline.plugins ?? []).map(wrapPlugin),
      ...(decorateLogger
        ? [
            {
              name: 'e2e-restart-diagnostics',
              enforce: 'post' as const,
              config: {
                order: 'post' as const,
                handler(raw: UserConfig) {
                  raw.customLogger = decorateLogger(
                    raw.customLogger ??
                      createLogger(raw.logLevel, {
                        allowClearScreen: raw.clearScreen,
                      })
                  );
                },
              },
            },
          ]
        : []),
    ],
  };
  if (inline.configFile === false)
    return {
      config,
      refresh: async () => {},
      ignoreBridge: (_server: ViteDevServer) => {},
      remove: async () => {},
    };
  const allocated = await mkdtemp(path.join(os.tmpdir(), 'e2e-vite-config-'));
  let directory = allocated;
  let bridge: string;
  let previous: string | undefined;
  async function refresh() {
    const selected = inline.configFile
      ? path.resolve(inline.configFile)
      : ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts']
          .map((extension) =>
            path.resolve(
              inline.root ?? process.cwd(),
              `vite.config.${extension}`
            )
          )
          .find(existsSync);
    const content = `${selected ? `import source from ${JSON.stringify(selected)};` : 'const source = {};'}\nimport { withE2EViteOwnership } from ${JSON.stringify(path.resolve('tests/server/vite-owned-config.ts'))};\nexport default async env => withE2EViteOwnership(await (typeof source === 'function' ? source(env) : source));\n`;
    if (content === previous) return;
    await writeFile(bridge, content);
    previous = content;
  }
  try {
    directory = await realpath(allocated);
    bridge = path.join(directory, 'vite.config.mjs');
    await refresh();
  } catch (error) {
    try {
      await rm(allocated, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'E2E config bridge creation failed',
        { cause: error }
      );
    }
    throw error;
  }
  return {
    config: { ...config, configFile: bridge },
    refresh,
    // Native config dependencies remain watched; only our generated file is inert.
    ignoreBridge: (server: ViteDevServer) => {
      server.watcher.unwatch(bridge);
    },
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}
