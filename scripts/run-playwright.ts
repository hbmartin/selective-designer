import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { removeStoppedE2EStores } from '../tests/server/e2e-storage-config';

const playwright = createRequire(import.meta.url).resolve(
  '@playwright/test/cli'
);
const runId = randomUUID();
const runner = createServer();
runner.listen(0, '127.0.0.1');
await once(runner, 'listening');
const address = runner.address();
if (!address || typeof address === 'string')
  throw new Error('Could not establish Playwright runner ownership');
const connections = new Set<import('node:net').Socket>();
runner.on('connection', (socket) => {
  connections.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => connections.delete(socket));
});
const child = spawn(
  process.execPath,
  [playwright, 'test', ...process.argv.slice(3)],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      E2E_STORAGE_RUN_ID: runId,
      E2E_RUNNER_PORT: String(address.port),
    },
  }
);
let interrupted: NodeJS.Signals | undefined;
const interrupt = (signal: NodeJS.Signals) => {
  if (interrupted) return;
  interrupted = signal;
  // Playwright's CLI performs webserver teardown on SIGINT.
  child.kill('SIGINT');
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
async function recoverRunStorage() {
  const deadline = performance.now() + 12_000;
  while (await removeStoppedE2EStores(runId)) {
    if (performance.now() >= deadline)
      throw new Error('Webserver storage remains in use');
    await delay(100);
  }
}

try {
  const status = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const stopped = interrupted ?? signal;
      if (stopped === 'SIGINT') resolve(130);
      else if (stopped === 'SIGTERM') resolve(143);
      else resolve(code ?? 1);
    });
  });
  process.exitCode = status;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  // Closing the ownership connections also stops an orphaned webserver.
  runner.close();
  for (const socket of connections) socket.destroy();
  try {
    await recoverRunStorage();
  } catch (error) {
    console.error('Could not remove the Playwright storage directory:', error);
    process.exitCode ||= 1;
  }
}
