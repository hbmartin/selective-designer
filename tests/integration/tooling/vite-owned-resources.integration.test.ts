import { verificationFailureMessage } from '@tests/support/verification-failure-message';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createServer,
  DevEnvironment,
  createLogger,
  type Logger,
  type InlineConfig,
  type ResolvedConfig,
  type ViteDevServer,
} from 'vite';
import { createOwnedViteConfig } from '@tests/server/vite-owned-config';
import { createViteResourceObserver } from '@tests/server/vite-resource-observer';

async function withVerificationCleanup(
  run: () => Promise<void>,
  actions: (() => unknown)[]
) {
  const failures: unknown[] = [];
  try {
    await run();
  } catch (error) {
    failures.push(error);
  }
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      verificationFailureMessage(failures[0]),
      { cause: failures[0] }
    );
}

async function harness(
  run: (h: {
    root: string;
    observer: ReturnType<typeof createViteResourceObserver>;
    captured: ViteDevServer[];
    emergency: (() => Promise<unknown>)[];
    create: (
      config: InlineConfig,
      decorateLogger?: (logger: Logger) => Logger
    ) => Promise<ViteDevServer>;
  }) => Promise<void>
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'vite-owned-integration-'))
  );
  const observer = createViteResourceObserver();
  const captured: ViteDevServer[] = [];
  const closers: { config: ResolvedConfig; close: () => Promise<void> }[] = [];
  const emergency: (() => Promise<unknown>)[] = [];
  const bridges: Awaited<ReturnType<typeof createOwnedViteConfig>>[] = [];
  try {
    await writeFile(path.join(root, 'index.html'), '<h1>Owned Vite</h1>');
    await run({
      root,
      observer,
      captured,
      emergency,
      async create(options, decorateLogger) {
        let prepared!: Awaited<ReturnType<typeof createOwnedViteConfig>>;
        function register(server: ViteDevServer) {
          prepared.ignoreBridge(server);
          if (captured.includes(server)) return;
          observer.register(server.config);
          captured.push(server);
          closers.push({
            config: server.config,
            close: server.close.bind(server),
          });
          const restart = server.restart.bind(server);
          server.restart = async (...args) => {
            await prepared.refresh();
            return observer.run(server.config, () => restart(...args));
          };
        }
        prepared = await createOwnedViteConfig(
          {
            root,
            envDir: false,
            configFile: false,
            server: { host: '127.0.0.1', port: 0, strictPort: true },
            ...options,
          },
          {
            name: 'e2e-owned-database',
            api: {
              prepare: observer.prepare,
              register,
            },
            configResolved: observer.prepare,
            configureServer: register,
          },
          decorateLogger
        );
        bridges.push(prepared);
        return createServer(prepared.config);
      },
    });
  } finally {
    await Promise.allSettled(
      closers.map((record) => observer.run(record.config, record.close))
    );
    await Promise.allSettled(emergency.map((close) => close()));
    await observer.settleAll();
    await Promise.all(bridges.map((bridge) => bridge.remove()));
    await rm(root, { recursive: true, force: true });
  }
}
it('owns a config-file plugin with both pre priorities before its failure', async () => {
  await harness(async ({ root, create, captured }) => {
    const file = path.join(root, 'application.config.mjs');
    await writeFile(
      file,
      `export default {plugins:[{name:'first-app-plugin',enforce:'pre',configureServer:{order:'pre',handler(){throw new Error('Early app failure');}}}]};`
    );
    await expect(create({ configFile: file })).rejects.toThrow(
      'Early app failure'
    );
    expect(captured).toHaveLength(1);
  });
});
it('owns the watcher before an environment factory rejects and drains peer init', async () => {
  await harness(async ({ observer, create, captured }) => {
    const failure = new Error('Factory failed');
    let watcher!: { close(): Promise<void> };
    const closed = vi.fn();
    await expect(
      create({
        environments: {
          client: {
            dev: {
              createEnvironment(name, config) {
                const env = new DevEnvironment(name, config, { hot: false });
                const init = env.init.bind(env);
                env.init = (input) => {
                  watcher = input!.watcher!;
                  const close = watcher.close.bind(watcher);
                  watcher.close = async () => {
                    await close();
                    closed();
                  };
                  return init(input);
                };
                return env;
              },
            },
          },
          ssr: {
            dev: {
              createEnvironment() {
                throw failure;
              },
            },
          },
        },
      })
    ).rejects.toBe(failure);
    expect(captured).toHaveLength(0);
    expect(await observer.settleAll()).toEqual([]);
    expect(closed).toHaveBeenCalledOnce();
  });
});
it('preserves the original error when every factory rejects', async () => {
  await harness(async ({ create, observer, captured }) => {
    const failure = new Error('Every factory failed');
    const createEnvironment = () => {
      throw failure;
    };
    await expect(
      create({
        environments: {
          client: { dev: { createEnvironment } },
          ssr: { dev: { createEnvironment } },
        },
      })
    ).rejects.toBe(failure);
    expect(captured).toHaveLength(0);
    expect(await observer.settleAll()).toEqual([]);
  });
});
it('surfaces watcher rejection discarded by native Vite close', async () => {
  await harness(async ({ create, observer, emergency }) => {
    const failure = new Error('Native watcher failure');
    const server = await create({
      plugins: [
        {
          name: 'faulty-watcher',
          configureServer(server) {
            emergency.push(server.watcher.close.bind(server.watcher));
            server.watcher.close = async () => {
              throw failure;
            };
          },
        },
      ],
    });
    await observer.run(server.config, () => server.close());
    expect(await observer.settle(server.config)).toEqual([failure]);
  });
});
it.each(['mutable', 'frozen'] as const)(
  'protects %s lifecycle overlays and joins sibling hooks after native Vite rejects early',
  async (kind) => {
    await harness(async ({ create, observer }) => {
      const first = new Error('First hook failed');
      const second = new Error('Late sibling failed');
      const delayed = Promise.withResolvers<void>();
      void delayed.promise.catch(() => {});
      const siblingStarted = Promise.withResolvers<void>();
      const originalPlugin = {
        name: 'delayed-close',
        closeServer() {
          siblingStarted.resolve();
          return delayed.promise;
        },
      };
      const immutable =
        kind === 'frozen' ? Object.freeze(originalPlugin) : originalPlugin;
      try {
        const server = await create({
          plugins: [
            {
              name: 'first-close',
              closeServer() {
                throw first;
              },
            },
            immutable,
          ],
        });
        const facade = server.config.plugins.find(
          (plugin) => plugin.name === immutable.name
        )!;
        const alias = new Proxy(new Proxy(facade, {}), {});
        for (const key of [
          'configResolved',
          'configureServer',
          'closeServer',
        ] as const) {
          const wrapper = facade[key];
          expect(Reflect.deleteProperty(alias, key)).toBe(false);
          // Check before observer.run prepares again, which could hide lost tracking.
          expect(facade[key]).toBe(wrapper);
        }
        expect(facade.closeServer).not.toBe(immutable.closeServer);
        await expect(
          observer.run(server.config, () => server.close())
        ).rejects.toBe(first);
        await siblingStarted.promise;
        let settled = false;
        const draining = observer.settle(server.config).then((errors) => {
          settled = true;
          return errors;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        delayed.reject(second);
        expect(await draining).toEqual([first, second]);
      } finally {
        delayed.reject(second);
      }
    });
  }
);
it('retains a transient outer failure without replaying its wrapper', async () => {
  await harness(async ({ create, observer, emergency }) => {
    const failure = Object.assign(new Error('Watcher temporarily busy'), {
      code: 'EBUSY',
    });
    const server = await create({
      plugins: [
        {
          name: 'transient-watcher',
          configureServer(server) {
            const close = server.watcher.close.bind(server.watcher);
            emergency.push(close);
            let attempts = 0;
            server.watcher.close = async () => {
              if (++attempts === 1) throw failure;
              await close();
            };
          },
        },
      ],
    });
    await observer.run(server.config, () => server.close());
    expect(await observer.settle(server.config)).toEqual([failure]);
  });
});

it('observes a close hook installed during a later configResolved callback', async () => {
  await harness(async ({ create, observer }) => {
    const closed = vi.fn(async () => {});
    const plugin: import('vite').Plugin = {
      name: 'late-hook',
      configResolved() {
        plugin.closeServer = closed;
      },
    };
    const server = await create({ plugins: [plugin] });
    await observer.run(server.config, () => server.close());
    expect(await observer.settle(server.config)).toEqual([]);
    expect(closed).toHaveBeenCalledOnce();
  });
});
it.each(['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'])(
  'discovers the native default %s config',
  async (extension) => {
    await harness(async ({ root, create }) => {
      const source =
        extension === 'cjs'
          ? 'module.exports = {base:"/selected/"};'
          : 'export default {base:"/selected/"};';
      await writeFile(path.join(root, `vite.config.${extension}`), source);
      const server = await create({ configFile: undefined });
      expect(server.config.base).toBe('/selected/');
    });
  }
);
it('preserves native config precedence and the no-config case', async () => {
  await harness(async ({ root, create }) => {
    expect(
      (await create({ configFile: undefined })).config.inlineConfig.configFile
    ).toMatch(/e2e-vite-config-/);
    await writeFile(
      path.join(root, 'vite.config.js'),
      'export default {base:"/first/"};'
    );
    await writeFile(
      path.join(root, 'vite.config.ts'),
      'export default {base:"/second/"};'
    );
    expect((await create({ configFile: undefined })).config.base).toBe(
      '/first/'
    );
  });
});
it('drains exposed parts after failed initialization when native close succeeds', async () => {
  await harness(async ({ create, observer }) => {
    const failure = new Error('Original init failure');
    const hotClose = vi.fn(async () => {});
    await expect(
      create({
        environments: {
          client: {
            dev: {
              createEnvironment(name, config) {
                const env = new DevEnvironment(name, config, { hot: false });
                env.hot.close = hotClose;
                env.init = async () => {
                  throw failure;
                };
                return env;
              },
            },
          },
        },
      })
    ).rejects.toBe(failure);
    expect(await observer.settleAll()).toEqual([]);
    expect(hotClose).toHaveBeenCalledOnce();
  });
});
it('retains genuine custom environment cleanup failures after failed init', async () => {
  await harness(async ({ create, observer }) => {
    const failure = new Error('Original init failure');
    const cleanup = new Error('Custom cleanup failure');
    await expect(
      create({
        environments: {
          client: {
            dev: {
              createEnvironment(name, config) {
                const env = new DevEnvironment(name, config, { hot: false });
                env.init = async () => {
                  throw failure;
                };
                env.close = async () => {
                  throw cleanup;
                };
                return env;
              },
            },
          },
        },
      })
    ).rejects.toBe(failure);
    expect(await observer.settleAll()).toEqual([cleanup]);
  });
});

it.each(['own', 'inherited'] as const)(
  'keeps %s readonly synchronous close hooks from suppressing independent cleanup',
  async (placement) => {
    await harness(async ({ create, observer }) => {
      const failure = new Error('Readonly synchronous failure');
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const receivers: unknown[] = [];
      const hook = {
        order: 'pre' as const,
        handler: function () {
          receivers.push(this);
          throw failure;
        },
      };
      const frozen: import('vite').Plugin =
        placement === 'own'
          ? Object.freeze({ name: 'readonly-hook', closeServer: hook })
          : Object.assign(
              Object.create(
                Object.defineProperty({}, 'closeServer', {
                  value: hook,
                  writable: false,
                })
              ),
              { name: 'readonly-inherited-hook' }
            );

      const server = await create({
        plugins: [
          frozen,
          {
            name: 'independent-hook',
            closeServer() {
              receivers.push(this);
              entered.resolve();
              return gate.promise;
            },
          },
        ],
      });
      await expect(
        observer.run(server.config, () => server.close())
      ).rejects.toBe(failure);
      await entered.promise;
      let settled = false;
      const draining = observer.settle(server.config).then((errors) => {
        settled = true;
        return errors;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(receivers).toHaveLength(2);
      expect(receivers[0]).toBe(receivers[1]);
      gate.resolve();
      expect(await draining).toEqual([failure]);
      expect(hook.order).toBe('pre');
    });
  }
);
it('rediscovers defaults across addition, precedence changes, deletion and no-config restart', async () => {
  await harness(async ({ root, create }) => {
    const server = await create({
      configFile: undefined,
      server: { host: '127.0.0.1', port: 0, strictPort: true, watch: null },
    });
    const first = path.join(root, 'vite.config.mjs');
    const higher = path.join(root, 'vite.config.js');
    await writeFile(first, 'export default {base:"/mjs/"};');
    await server.restart();
    expect(server.config.base).toBe('/mjs/');
    await writeFile(higher, 'export default {base:"/js/"};');
    await server.restart();
    expect(server.config.base).toBe('/js/');
    await rm(higher);
    await server.restart();
    expect(server.config.base).toBe('/mjs/');
    await rm(first);
    await server.restart();
    expect(server.config.base).toBe('/');
    expect(server.config.server.watch).toBeNull();
  });
});
it('preserves native config dependency watching without bridge-induced duplicate restarts', async () => {
  await harness(async ({ root, create, captured }) => {
    const dependency = path.join(root, 'settings.mjs');
    await writeFile(dependency, 'export const base="/before/";');
    await writeFile(
      path.join(root, 'vite.config.mjs'),
      `import {base} from './settings.mjs';export default {base};`
    );
    const server = await create({
      configFile: undefined,
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: true,
        // Exercise a real file change without relying on OS event delivery.
        watch: { usePolling: true, interval: 50 },
      },
    });
    expect(server.config.configFileDependencies).toContain(dependency);
    await vi.waitFor(() =>
      expect(server.watcher.getWatched()[root]).toContain('settings.mjs')
    );
    await writeFile(dependency, 'export const base="/after/";');
    await vi.waitFor(() => expect(server.config.base).toBe('/after/'));
    await writeFile(
      path.join(root, 'vite.config.js'),
      'export default {base:"/higher/"};'
    );
    const generations = captured.length;
    await server.restart();
    expect(server.config.base).toBe('/higher/');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(captured).toHaveLength(generations + 1);
  });
});
it('preserves source-disabled watchers and explicit false configuration', async () => {
  await harness(async ({ root, create }) => {
    await writeFile(
      path.join(root, 'vite.config.mjs'),
      'export default {base:"/source/",server:{watch:null}};'
    );
    const server = await create({ configFile: undefined });
    expect(server.config.server.watch).toBeNull();
    const disabled = await create({ configFile: false });
    expect(disabled.config.base).toBe('/');
    expect(disabled.config.configFile).toBeUndefined();
  });
});

it('does not replay actual failed candidate lifecycle requests and preserves later recovery', async () => {
  const { startE2EWebserver } = await import('@tests/server/e2e-webserver');
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'vite-candidate-request-'))
  );
  const previous = { ...process.env };
  let owner: Awaited<ReturnType<typeof startE2EWebserver>>;
  let generations = 0;
  await withVerificationCleanup(async () => {
    process.env.E2E_DATABASE_URL = '';
    owner = await startE2EWebserver({
      setupScripts: [],
      databasePort: 0,
      viteConfig: {
        root,
        configFile: false,
        envDir: false,
        server: { host: '127.0.0.1', port: 0, strictPort: true },
        optimizeDeps: { noDiscovery: true },
        plugins: [
          {
            name: 'failed-incoming',
            async configureServer(server) {
              generations++;
              if (generations === 2) {
                await server.restart(true);
                throw new Error('Incoming candidate rejected');
              }
            },
          },
        ],
      },
    });
    await owner!.vite.restart();
    expect(generations).toBe(2);
    await owner!.vite.restart();
    expect(generations).toBe(3);
  }, [
    () => owner?.close(),
    () => {
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    },
    () => rm(root, { recursive: true, force: true }),
  ]);
});

type OwnedLauncher = NonNullable<
  Awaited<
    ReturnType<typeof import('@tests/server/e2e-webserver').startE2EWebserver>
  >
>;

async function withOwnedLauncher(
  test: (
    start: (
      plugins: import('vite').Plugin | import('vite').Plugin[],
      customLogger?: Logger
    ) => Promise<OwnedLauncher | undefined>,
    database: () => URL
  ) => Promise<void>
) {
  const { startE2EWebserver } = await import('@tests/server/e2e-webserver');
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'vite-launcher-close-'))
  );
  const previous = { ...process.env };
  let owner: OwnedLauncher | undefined;
  let databaseUrl: URL;
  await withVerificationCleanup(async () => {
    process.env.E2E_DATABASE_URL = '';
    await test(
      async (plugins, customLogger) => {
        owner = await startE2EWebserver({
          setupScripts: [],
          databasePort: 0,
          onDatabaseReady: (url) => {
            databaseUrl = new URL(url);
          },
          viteConfig: {
            root,
            configFile: false,
            envDir: false,
            logLevel: 'silent',
            customLogger,
            server: { host: '127.0.0.1', port: 0, strictPort: true },
            optimizeDeps: { noDiscovery: true },
            plugins: Array.isArray(plugins) ? plugins : [plugins],
          },
        });
        return owner;
      },
      () => databaseUrl
    );
  }, [
    () => owner?.close(),
    () => {
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    },
    () => rm(root, { recursive: true, force: true }),
  ]);
}

function canConnect(port: number) {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(2_000, () =>
      socket.destroy(new Error('Socket probe timed out'))
    );
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

it.each(['request only', 'then throw'] as const)(
  'handles a real configureServer close request during startup that runs %s',
  async (outcome) => {
    await withOwnedLauncher(async (start, database) => {
      let configured!: ViteDevServer;
      const ready = vi.fn();
      const log = vi.spyOn(console, 'log').mockImplementation(ready);
      const failure = new Error('Plugin failed after requesting close');
      try {
        const startup = start({
          name: 'startup-close-request',
          async configureServer(server) {
            configured = server;
            await server.close();
            if (outcome === 'then throw') throw failure;
            await expect(server.listen()).rejects.toThrow(
              'E2E Vite close cancelled listening'
            );
          },
          async closeServer() {
            await configured.close();
          },
        });
        if (outcome === 'then throw')
          await expect(startup).rejects.toBe(failure);
        else await expect(startup).resolves.toBeUndefined();
        expect(ready).not.toHaveBeenCalledWith('E2E webserver ready');
        expect(configured.httpServer?.listening).toBe(false);
        expect(await canConnect(Number(database().port))).toBe(false);
      } finally {
        log.mockRestore();
      }
    });
  }
);

it.each(['request only', 'then throw'] as const)(
  'cancels the real first listen when buildStart requests close and runs %s',
  async (outcome) => {
    await withOwnedLauncher(async (start, database) => {
      let configured!: ViteDevServer;
      const buildStarted = vi.fn();
      const opened = vi.fn();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const failure = new Error('buildStart failed after requesting close');
      try {
        const startup = start({
          name: 'close-in-build-start',
          configureServer(server) {
            configured = server;
            server.httpServer?.on('listening', opened);
          },
          async buildStart() {
            buildStarted();
            await configured.close();
            if (outcome === 'then throw') throw failure;
          },
        });
        if (outcome === 'then throw')
          await expect(startup).rejects.toBe(failure);
        else await expect(startup).resolves.toBeUndefined();
        expect(buildStarted).toHaveBeenCalledOnce();
        expect(opened).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalledWith('E2E webserver ready');
        expect(await canConnect(Number(database().port))).toBe(false);
      } finally {
        log.mockRestore();
      }
    });
  }
);

it('keeps the predecessor listening when a real candidate post-hook requests close', async () => {
  await withOwnedLauncher(async (start, database) => {
    const configs: ResolvedConfig[] = [];
    const logger = createLogger('silent');
    const errors = vi.spyOn(logger, 'error');
    const owner = (await start(
      {
        name: 'discard-replacement',
        configureServer(server) {
          configs.push(server.config);
          if (configs.length === 2)
            return () => {
              void server.close();
            };
          if (configs.length === 3)
            throw new Error('Genuine replacement configuration failed');
        },
      },
      logger
    ))!;
    const port = owner.vite.config.server.port!;

    await owner.vite.restart();
    expect(configs).toHaveLength(2);
    expect(owner.vite.config).toBe(configs[0]);
    expect(await canConnect(port)).toBe(true);
    expect(await canConnect(Number(database().port))).toBe(true);
    expect(errors).not.toHaveBeenCalled();

    await owner.vite.restart();
    expect(configs).toHaveLength(3);
    expect(owner.vite.config).toBe(configs[0]);
    expect(errors.mock.calls.map(([message]) => message)).toEqual([
      'Genuine replacement configuration failed',
      'server restart failed',
    ]);

    await owner.vite.restart();
    expect(configs).toHaveLength(4);
    expect(owner.vite.config).toBe(configs[3]);
    await owner.close();
    expect(await canConnect(port)).toBe(false);
    expect(await canConnect(Number(database().port))).toBe(false);
  });
});

it('keeps a replacement closed by the predecessor offline and releases both listeners', async () => {
  await withOwnedLauncher(async (start, database) => {
    const generations: ViteDevServer[] = [];
    const replacementListened = vi.fn();
    const closeReasons: string[] = [];
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const owner = (await start({
        name: 'close-replacement-from-predecessor',
        configureServer(server) {
          generations.push(server);
          if (generations.length === 2) {
            server.httpServer?.on('listening', replacementListened);
            void server.restart(true);
          }
        },
        async closeServer({ reason }) {
          closeReasons.push(reason);
          if (reason === 'restart') await generations[1]!.close();
        },
      }))!;
      const port = owner.vite.config.server.port!;
      await expect(owner.vite.restart()).rejects.toThrow(
        'E2E Vite replacement closed after predecessor teardown began'
      );
      await owner.close();
      expect(generations).toHaveLength(2);
      expect(closeReasons).toEqual(['restart', 'close']);
      expect(replacementListened).not.toHaveBeenCalled();
      expect(await canConnect(port)).toBe(false);
      expect(await canConnect(Number(database().port))).toBe(false);
    } finally {
      diagnostic.mockRestore();
    }
  });
});

it.each(['predecessor watcher', 'deferred closeServer'] as const)(
  'keeps a replacement offline when it is closed from %s',
  async (phase) => {
    await withOwnedLauncher(async (start, database) => {
      let replacement: ViteDevServer | undefined;
      const replacementListened = vi.fn();
      const diagnostic = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const deferredClose = Promise.withResolvers<void>();
      try {
        let configured = false;
        const owner = (await start([
          {
            name: 'deferred-candidate-close',
            configureServer(server) {
              if (configured) {
                replacement = server;
                server.httpServer?.on('listening', replacementListened);
              } else if (phase === 'predecessor watcher') {
                const close = server.watcher.close.bind(server.watcher);
                server.watcher.close = async () => {
                  await replacement?.close();
                  await close();
                };
              }
              configured = true;
            },
            closeServer({ reason }) {
              if (phase === 'deferred closeServer' && reason === 'restart')
                setTimeout(() => {
                  void replacement!
                    .close()
                    .then(deferredClose.resolve, deferredClose.reject);
                }, 0);
            },
          },
          {
            name: 'hold-predecessor-close',
            async closeServer({ reason }) {
              if (phase === 'deferred closeServer' && reason === 'restart')
                await deferredClose.promise;
            },
          },
        ]))!;
        const port = owner.vite.config.server.port!;
        await expect(owner.vite.restart()).rejects.toThrow(
          'E2E Vite replacement closed after predecessor teardown began'
        );
        await owner.close();
        expect(replacementListened).not.toHaveBeenCalled();
        expect(await canConnect(port)).toBe(false);
        expect(await canConnect(Number(database().port))).toBe(false);
      } finally {
        diagnostic.mockRestore();
      }
    });
  }
);

it('joins an adopted-server hook shutdown without opening the replacement listener', async () => {
  await withOwnedLauncher(async (start, database) => {
    let predecessor: ViteDevServer | undefined;
    const replacementListened = vi.fn();
    const owner = (await start({
      name: 'close-adopted-server-during-restart',
      configureServer(server) {
        if (!predecessor) predecessor = server;
        else server.httpServer?.on('listening', replacementListened);
      },
      async closeServer({ reason }) {
        if (reason === 'restart') await predecessor?.close();
      },
    }))!;
    const port = owner.vite.config.server.port!;
    expect(await canConnect(port)).toBe(true);

    await owner.vite.restart();
    await owner.close();
    expect(replacementListened).not.toHaveBeenCalled();
    expect(await canConnect(port)).toBe(false);
    expect(await canConnect(Number(database().port))).toBe(false);
  });
});

it('cancels replacement listening from a finished environment while its sibling listens', async () => {
  await withOwnedLauncher(async (start, database) => {
    let generation = 0;
    const replacementListened = vi.fn();
    const releaseSibling = Promise.withResolvers<void>();
    const closeAcknowledged = Promise.withResolvers<void>();

    function createEnvironment(name: string, config: ResolvedConfig) {
      const environment = new DevEnvironment(name, config, { hot: false });
      const listen = environment.listen.bind(environment);
      environment.listen = async (server) => {
        await listen(server);
        if (generation !== 2) return;
        if (name === 'ssr') {
          await releaseSibling.promise;
          return;
        }
        // The timer inherits this environment's context but runs after its
        // listen promise settles. SSR keeps the outer listen in progress.
        setTimeout(() => {
          const closing = server.close();
          releaseSibling.resolve();
          void closing.then(
            closeAcknowledged.resolve,
            closeAcknowledged.reject
          );
        }, 0);
      };
      return environment;
    }

    const owner = (await start({
      name: 'close-from-finished-environment',
      config: () => ({
        environments: {
          client: { dev: { createEnvironment } },
          ssr: { dev: { createEnvironment } },
        },
      }),
      configureServer(server) {
        if (++generation === 2)
          server.httpServer?.on('listening', replacementListened);
      },
    }))!;
    const port = owner.vite.config.server.port!;
    expect(await canConnect(port)).toBe(true);

    await owner.vite.restart();
    await closeAcknowledged.promise;
    await owner.close();
    expect(replacementListened).not.toHaveBeenCalled();
    expect(await canConnect(port)).toBe(false);
    expect(await canConnect(Number(database().port))).toBe(false);
  });
});

it('preserves inline watcher ignore functions and late hooks on writable facades', async () => {
  await harness(async ({ create, observer }) => {
    const ignored = () => false;
    const closed = vi.fn(async () => {});
    const plugin: import('vite').Plugin = {
      name: 'late-facade-hook',
      configResolved() {
        plugin.closeServer = closed;
      },
    };
    Object.defineProperty(plugin, 'configureServer', {
      value: () => {},
      writable: false,
    });
    const server = await create({
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: true,
        watch: { ignored },
      },
      plugins: [plugin],
    });
    expect(server.config.server.watch?.ignored).toBe(ignored);
    await observer.run(server.config, () => server.close());
    expect(await observer.settle(server.config)).toEqual([]);
    expect(closed).toHaveBeenCalledOnce();
  });
});

it.each([false, true])(
  'drains failed Runnable SSR initialization; custom close failure=%s',
  async (custom) => {
    const { createRunnableDevEnvironment } = await import('vite');
    await harness(async ({ create, observer }) => {
      const original = new Error('SSR initialization rejected');
      const secondary = new Error('Custom subclass cleanup rejected');
      const hot = vi.fn(async () => {});
      const optimizer = vi.fn(async () => {});
      const closed = vi.fn();
      await expect(
        create({
          environments: {
            ssr: {
              dev: {
                createEnvironment(name, config) {
                  const environment = createRunnableDevEnvironment(
                    name,
                    config
                  );
                  const close = environment.close.bind(environment);
                  environment.hot.close = hot;
                  environment.depsOptimizer = { close: optimizer } as never;
                  environment.init = async () => {
                    throw original;
                  };
                  environment.close = async () => {
                    try {
                      if (custom) throw secondary;
                      await close();
                    } finally {
                      closed();
                    }
                  };
                  return environment;
                },
              },
            },
          },
        })
      ).rejects.toBe(original);
      const errors = await observer.settleAll();
      expect(errors).toEqual(custom ? [secondary] : []);
      expect(closed).toHaveBeenCalledOnce();
      expect(hot).toHaveBeenCalledOnce();
      expect(optimizer).toHaveBeenCalledOnce();
    });
  }
);

it('keeps a retained live SSR environment and websocket open after watcher closure and failed restart', async () => {
  await harness(async ({ create, observer, root }) => {
    await writeFile(path.join(root, 'probe.js'), 'export const value = 42;');
    let generation = 0;
    const server = await create({
      plugins: [
        {
          name: 'failed-replacement',
          configureServer() {
            if (++generation === 2)
              throw new Error('Expected failed incoming generation');
          },
        },
      ],
    });
    await server.listen();
    const environment = server.environments.ssr!;
    const envClose = environment.close.bind(environment);
    const envClosed = vi.fn(async () => envClose());
    environment.close = envClosed;
    const wsClose = server.ws.close.bind(server.ws);
    const wsClosed = vi.fn(async () => wsClose());
    server.ws.close = wsClosed;
    await server.watcher.close();
    await server.restart();
    expect(await observer.settleStarted(server.config)).toEqual([]);
    expect(envClosed).not.toHaveBeenCalled();
    expect(wsClosed).not.toHaveBeenCalled();
    expect((await environment.transformRequest('/probe.js'))?.code).toContain(
      '42'
    );
  });
});

it('runs non-lifecycle hooks installed later on a read-only plugin facade', async () => {
  await harness(async ({ create, root }) => {
    await writeFile(
      path.join(root, 'late.js'),
      'export const value = "before";'
    );
    const api = {};
    const transform = vi.fn((code: string, id: string) =>
      id.endsWith('/late.js') ? code.replace('before', 'after') : undefined
    );
    const plugin: import('vite').Plugin = {
      name: 'late-transform',
      configResolved() {
        plugin.transform = transform;
      },
    };
    Object.defineProperty(plugin, 'configureServer', {
      value: () => {},
      writable: false,
    });
    Object.defineProperty(plugin, 'api', {
      enumerable: true,
      get() {
        expect(this).toBe(plugin);
        return api;
      },
    });
    const server = await create({ plugins: [plugin] });
    expect(
      server.config.plugins.find((candidate) => candidate.name === plugin.name)
        ?.api
    ).toBe(api);
    expect((await server.transformRequest('/late.js'))?.code).toContain(
      'after'
    );
    expect(transform).toHaveBeenCalled();
  });
});

it('restores environment and removes the verification root after close and assertion failures', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'verification-cleanup-'));
  const previous = process.env.TEST_E2E_VERIFICATION_CLEANUP;
  const assertion = new Error('Primary verification assertion');
  const cleanup = new Error('Owner close rejected');
  await expect(
    withVerificationCleanup(async () => {
      process.env.TEST_E2E_VERIFICATION_CLEANUP = 'changed';
      throw assertion;
    }, [
      () => {
        throw cleanup;
      },
      () => {
        if (previous === undefined)
          delete process.env.TEST_E2E_VERIFICATION_CLEANUP;
        else process.env.TEST_E2E_VERIFICATION_CLEANUP = previous;
      },
      () => rm(root, { recursive: true, force: true }),
    ])
  ).rejects.toMatchObject({ cause: assertion, errors: [assertion, cleanup] });
  expect(process.env.TEST_E2E_VERIFICATION_CLEANUP).toBe(previous);
  const { access } = await import('node:fs/promises');
  await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('decorates the final application-selected logger while forwarding its live state', async () => {
  const { createE2ERestartCancellation } =
    await import('@tests/server/e2e-restart-cancellation');
  await harness(async ({ create, root }) => {
    const logger = createLogger('silent');
    const error = vi.spyOn(logger, 'error');
    const cancellation = createE2ERestartCancellation(() => true);
    const decorate = vi.fn(cancellation.decorate);
    await writeFile(
      path.join(root, 'vite.config.mjs'),
      `export default {customLogger:{hasWarned:true,info(){},warn(){},warnOnce(){},error(){},clearScreen(){},hasErrorLogged(){return false;}}};`
    );
    const server = await create(
      {
        configFile: undefined,
        plugins: [
          {
            name: 'application-selected-logger',
            enforce: 'post',
            config: {
              order: 'post',
              handler(raw) {
                raw.customLogger = logger;
              },
            },
          },
        ],
      },
      decorate
    );
    expect(decorate).toHaveBeenCalledExactlyOnceWith(logger);
    expect(server.config.logger.hasWarned).toBe(false);
    logger.hasWarned = true;
    expect(server.config.logger.hasWarned).toBe(true);
    server.config.logger.error(String(cancellation.error()));
    expect(error).not.toHaveBeenCalled();
    server.config.logger.error('Genuine application error');
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Genuine application error',
      undefined
    );
  });
});

it('runs a transform installed on an immutable plugin facade during configuration', async () => {
  await harness(async ({ create, root }) => {
    await writeFile(
      path.join(root, 'frozen.js'),
      'export const value = "before";'
    );
    const transform = vi.fn((code: string, id: string) =>
      id.endsWith('/frozen.js') ? code.replace('before', 'after') : undefined
    );
    const plugin = Object.freeze({
      name: 'frozen-late-transform',
      configResolved(config: ResolvedConfig) {
        config.plugins.find(
          (candidate) => candidate.name === 'frozen-late-transform'
        )!.transform = transform;
      },
    });
    const server = await create({ plugins: [plugin] });
    expect((await server.transformRequest('/frozen.js'))?.code).toContain(
      'after'
    );
    expect(transform).toHaveBeenCalled();
    expect(Object.hasOwn(plugin, 'transform')).toBe(false);
  });
});

it('runs a replacement of an existing frozen transform through a forwarding wrapper', async () => {
  await harness(async ({ create, root }) => {
    await writeFile(
      path.join(root, 'wrapped.js'),
      'export const value = "before";'
    );
    const original = vi.fn((code: string) => code);
    const replacement = vi.fn((code: string, id: string) =>
      id.endsWith('/wrapped.js') ? code.replace('before', 'after') : undefined
    );
    const plugin = Object.freeze({
      name: 'wrapped-frozen-transform',
      transform: original,
      configResolved(config: ResolvedConfig) {
        const facade = config.plugins.find(
          (candidate) => candidate.name === 'wrapped-frozen-transform'
        )!;
        new Proxy(new Proxy(facade, {}), {}).transform = replacement;
      },
    });
    const server = await create({ plugins: [plugin] });
    expect((await server.transformRequest('/wrapped.js'))?.code).toContain(
      'after'
    );
    expect(replacement).toHaveBeenCalled();
    expect(original).not.toHaveBeenCalled();
    expect(plugin.transform).toBe(original);
  });
});

it.each(['getter', 'data-definition', 'accessor-definition'] as const)(
  'tracks actual Vite close through a %s after an early sibling rejection',
  async (kind) => {
    await harness(async ({ create, observer }) => {
      const first = new Error('Early rejection');
      const second = new Error('Delayed rejection');
      const gate = Promise.withResolvers<void>();
      void gate.promise.catch(() => {});
      const started = Promise.withResolvers<void>();
      const callback = vi.fn(() => {
        started.resolve();
        return gate.promise;
      });
      const plugin: import('vite').Plugin =
        kind === 'getter'
          ? Object.freeze({
              name: 'fresh-close-getter',
              get closeServer() {
                return callback.bind(this);
              },
            })
          : {
              name: 'defined-close',
              configResolved(config) {
                const facade = config.plugins.find(
                  (p) => p.name === 'defined-close'
                )!;
                Object.defineProperty(
                  new Proxy(facade, {}),
                  'closeServer',
                  kind === 'data-definition'
                    ? { value: callback, configurable: true, writable: false }
                    : { get: () => callback.bind(plugin), configurable: true }
                );
              },
            };
      try {
        const server = await create({
          plugins: [
            {
              name: 'early-rejection',
              closeServer() {
                throw first;
              },
            },
            plugin,
          ],
        });
        await expect(
          observer.run(server.config, () => server.close())
        ).rejects.toBe(first);
        await started.promise;
        let settled = false;
        const draining = observer.settle(server.config).then((errors) => {
          settled = true;
          return errors;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        gate.reject(second);
        expect(await draining).toEqual([first, second]);
        expect(callback).toHaveBeenCalledOnce();
      } finally {
        gate.reject(second);
      }
    });
  }
);
it('retains unprintable observation failures ahead of Vite verification cleanup errors', async () => {
  const primary = Object.create(null);
  const secondary = new Error('Cleanup failed');
  const sibling = vi.fn();
  const result = (await withVerificationCleanup(async () => {
    throw primary;
  }, [
    () => {
      throw secondary;
    },
    sibling,
  ]).catch((error: unknown) => error)) as AggregateError;
  expect(sibling).toHaveBeenCalledOnce();
  expect(result).toBeInstanceOf(AggregateError);
  expect(result.message).toBe('Unprintable failure');
  expect(result.cause).toBe(primary);
  expect(result.errors[0]).toBe(primary);
  expect(result.errors[1]).toBe(secondary);
});

it('keeps config-bridge close wrappers stable across native module boundaries', async () => {
  await harness(async ({ root, create, observer }) => {
    await writeFile(
      path.join(root, 'vite.config.mjs'),
      `export default {plugins:[Object.freeze({name:'bridge-close',closeServer(){}})]};`
    );
    const server = await create({ configFile: undefined });
    const plugin = server.config.plugins.find(
      (candidate) => candidate.name === 'bridge-close'
    )!;
    const wrapper = plugin.closeServer;
    for (let index = 0; index < 5; index++) {
      observer.prepare(server.config);
      expect(plugin.closeServer).toBe(wrapper);
    }
    await observer.run(server.config, () => server.close());
    expect(await observer.settle(server.config)).toEqual([]);
  });
});
