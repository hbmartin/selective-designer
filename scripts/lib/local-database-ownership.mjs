import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';

import {
  LOCAL_DATABASE_HOST,
  LOCAL_DATABASE_PORT,
} from './local-database-target.mjs';

export const OWNERSHIP_PORT = 54331;
const HANDSHAKE_TIMEOUT_MS = 1000;

export const checkoutIdentity = (root) =>
  createHash('sha256').update(realpathSync(root)).digest('hex');

/** The OS holds the ownership lock until the listener closes or the process exits. */
export async function claimLocalDatabase(checkout, port = OWNERSHIP_PORT) {
  let state = 'starting';
  const leases = new Set();
  const listener = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    const greeting = JSON.stringify({ checkout, state }) + '\n';
    if (state !== 'ready') {
      socket.end(greeting);
      return;
    }
    leases.add(socket);
    socket.once('close', () => leases.delete(socket));
    socket.write(greeting);
  });

  try {
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(
        { host: LOCAL_DATABASE_HOST, port, exclusive: true },
        resolve
      );
    });
  } catch (error) {
    if (error?.code === 'EADDRINUSE') return undefined;
    throw error;
  }

  return {
    port: listener.address().port,
    ready: () => {
      state = 'ready';
    },
    stopLeases: () => {
      state = 'stopping';
      for (const socket of leases) socket.destroy();
    },
    close: () =>
      new Promise((resolve, reject) => {
        listener.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** A ready connection stays open so the child can observe ownership loss. */
export async function leaseLocalDatabase(checkout, port = OWNERSHIP_PORT) {
  const socket = net.createConnection({ host: LOCAL_DATABASE_HOST, port });
  try {
    const owner = await new Promise((resolve, reject) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => {
        socket.destroy(
          new Error('Local database ownership handshake timed out.')
        );
      });
      socket.on('error', reject);
      socket.once('close', () => resolve(undefined));
      socket.on('data', (chunk) => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end === -1 && buffer.length < 512) return;
        try {
          resolve(JSON.parse(buffer.slice(0, end)));
        } catch {
          reject(new Error('Invalid local database ownership response.'));
        }
      });
    });
    if (owner?.checkout !== checkout) {
      throw new Error(
        'The local database port is owned by another checkout or process.'
      );
    }
    if (owner.state === 'starting' || owner.state === 'stopping') {
      socket.destroy();
      return { state: owner.state };
    }
    if (owner.state !== 'ready' || socket.destroyed) {
      throw new Error('The local database owner is no longer ready.');
    }
    socket.setTimeout(0);
    return { state: 'ready', socket };
  } catch (error) {
    socket.destroy();
    if (error?.code === 'ECONNREFUSED') return { state: 'absent' };
    throw error;
  }
}

/** An older or unrelated listener has no ownership handshake. */
export async function requireUnusedDatabasePort(port = LOCAL_DATABASE_PORT) {
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: LOCAL_DATABASE_HOST, port });
    socket.once('connect', () => {
      socket.destroy();
      reject(
        new Error(
          `Port ${port} has an unmarked listener. Stop it before using the local database.`
        )
      );
    });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(error);
    });
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => {
      socket.destroy(
        new Error(`Could not verify that port ${port} is unused.`)
      );
    });
  });
}
