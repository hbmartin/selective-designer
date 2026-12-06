import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';

import {
  LOCAL_DATABASE_HOST,
  LOCAL_DATABASE_PORT,
} from './local-database-target.mjs';

export const OWNERSHIP_PORT = 54331;
/** The error code when the owner closes the socket before a reply. */
export const LEASE_CLOSED = 'LEASE_CLOSED';
const HANDSHAKE_TIMEOUT_MS = 3000;
const INITIAL_LEASE_TIMEOUT_MS = 5000;
const PROTOCOL_VERSION = 2;

export const checkoutIdentity = (root) =>
  createHash('sha256').update(realpathSync(root)).digest('hex');

export async function claimLocalDatabase(
  checkout,
  port = OWNERSHIP_PORT,
  reportError = (message) => console.error('[local-database]', message)
) {
  let state = 'starting';
  let initialLease;
  let stopDatabase;
  let closing;
  const leases = new Set();
  const connections = new Set();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      connections.delete(socket);
      if (leases.delete(socket)) stopIfIdle();
    });
    socket.write(
      JSON.stringify({ checkout, state, version: PROTOCOL_VERSION }) + '\n'
    );
    if (state !== 'ready') {
      socket.end();
      return;
    }
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy());
    readLine(socket, (line) => {
      if (line !== checkout || state !== 'ready') {
        socket.end();
        return;
      }
      clearTimeout(initialLease);
      socket.setTimeout(0);
      leases.add(socket);
      socket.write('leased\n');
      socket.once('end', () => {
        leases.delete(socket);
        stopIfIdle(socket);
      });
    });
  });

  function closeListener() {
    closing ??= new Promise((resolve, reject) => {
      listener.close((error) => (error ? reject(error) : resolve()));
    });
    return closing;
  }

  function stopIfIdle(released) {
    if (state !== 'ready' || leases.size !== 0 || !stopDatabase) {
      released?.end('released\n');
      return;
    }
    state = 'stopping';
    void (async () => {
      try {
        await stopDatabase();
        const closed = closeListener();
        released?.end('released\n');
        for (const socket of connections)
          if (socket !== released) socket.destroy();
        await closed;
      } catch (error) {
        reportError(`Could not close the database: ${error.message}`);
        released?.destroy();
        process.exitCode = 1;
        await close();
      }
    })();
  }

  function stopLeases() {
    clearTimeout(initialLease);
    state = 'stopping';
    for (const socket of connections) socket.destroy();
  }

  function close() {
    stopLeases();
    return closeListener();
  }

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
    ready: (stop) => {
      stopDatabase = stop;
      state = 'ready';
      if (stop) initialLease = setTimeout(stopIfIdle, INITIAL_LEASE_TIMEOUT_MS);
    },
    stopLeases,
    close,
  };
}

function readLine(socket, handle) {
  let buffer = '';
  const onData = (chunk) => {
    buffer += chunk;
    const end = buffer.indexOf('\n');
    if (end === -1 && buffer.length < 512) return;
    socket.off('data', onData);
    handle(buffer.slice(0, end));
  };
  socket.on('data', onData);
}

function receiveLine(socket) {
  return new Promise((resolve, reject) => {
    const closed = () =>
      reject(
        Object.assign(new Error('The local database owner closed the lease.'), {
          code: LEASE_CLOSED,
        })
      );
    socket.once('close', closed);
    readLine(socket, (line) => {
      socket.off('close', closed);
      resolve(line);
    });
  });
}

export async function leaseLocalDatabase(checkout, port = OWNERSHIP_PORT) {
  const socket = net.createConnection({ host: LOCAL_DATABASE_HOST, port });
  let socketError;
  socket.on('error', (error) => {
    socketError = error;
  });
  socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => socket.destroy());
  try {
    const owner = JSON.parse(await receiveLine(socket));
    if (owner?.checkout !== checkout) {
      throw new Error(
        'The local database port is owned by another checkout or process.'
      );
    }
    if (owner.version !== PROTOCOL_VERSION) {
      throw new Error(
        'Stop the local database started by a different version of this checkout.'
      );
    }
    if (owner.state === 'starting' || owner.state === 'stopping') {
      socket.destroy();
      return { state: owner.state };
    }
    const admitted = receiveLine(socket);
    socket.write(checkout + '\n');
    // A ready owner can begin its final shutdown before admitting this client.
    if ((await admitted.catch(() => undefined)) !== 'leased') {
      socket.destroy();
      return { state: 'stopping' };
    }
    socket.setTimeout(0);
    return {
      state: 'ready',
      socket,
      async release() {
        if (socket.destroyed) return;
        socket.setTimeout(10_000, () => socket.destroy());
        const response = receiveLine(socket);
        socket.end();
        if ((await response) !== 'released') {
          throw new Error(
            'The local database owner did not release the lease.'
          );
        }
      },
    };
  } catch (error) {
    socket.destroy();
    if (socketError?.code === 'ECONNREFUSED') return { state: 'absent' };
    throw socketError ?? error;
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
      socket.destroy();
      reject(new Error(`Could not verify that port ${port} is unused.`));
    });
  });
}
