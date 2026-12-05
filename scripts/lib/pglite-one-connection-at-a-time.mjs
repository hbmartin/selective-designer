/**
 * Keeps each connection's query whole on a PGlite socket server.
 *
 * PGlite is a single Postgres session. `PGLiteSocketServer` accepts many
 * connections and feeds their protocol messages to that session one at a
 * time, taking the next message from whichever connection is waiting. A query
 * with parameters is several messages: Parse, Bind, Describe, Execute, Sync.
 * They usually arrive in one network read and run together, but when they
 * arrive in two (large parameters, a busy process) another connection's
 * messages run in between. The unnamed statement and portal belong to the
 * session, not the connection, so the first connection then binds or runs
 * the other one's statement: it fails with "prepared statement does not
 * exist" or "portal does not exist", or silently gets the other query's rows.
 *
 * The server already stays with one connection while a transaction is open,
 * by asking the database `isInTransaction()`. This wraps the database so that
 * it also answers yes from the first message of a query until its Sync. The
 * server then holds the other connections back until the query is complete.
 *
 * Only pass the result to `PGLiteSocketServer`; use the real database
 * everywhere else.
 */

const PARSE = 0x50;
const BIND = 0x42;
const DESCRIBE = 0x44;
const EXECUTE = 0x45;
const CLOSE = 0x43;
const FLUSH = 0x48;
const SYNC = 0x53;

/** Messages that are part of a query that ends with Sync. */
const QUERY_PARTS = new Set([PARSE, BIND, DESCRIBE, EXECUTE, CLOSE, FLUSH]);

const SYNC_MESSAGE = new Uint8Array([SYNC, 0, 0, 0, 4]);

/**
 * @template {import('@electric-sql/pglite').PGlite} Database
 * @param {Database} database
 * @returns {Database}
 */
export const oneConnectionAtATime = (database) => {
  /** A query has started and its Sync has not been processed yet. */
  let midQuery = false;

  const overrides = {
    isInTransaction: () => midQuery || database.isInTransaction(),

    /** @type {Database['execProtocolRawStream']} */
    execProtocolRawStream: async (message, options) => {
      const type = message[0];
      if (type !== undefined && QUERY_PARTS.has(type)) midQuery = true;
      try {
        return await database.execProtocolRawStream(message, options);
      } finally {
        if (type === SYNC) midQuery = false;
      }
    },

    /**
     * The server calls this with ROLLBACK when the connection it is staying
     * with goes away. If that connection was in the middle of a query, end
     * the query first: after an error the session ignores everything up to
     * the next Sync, which would otherwise swallow the next connection's
     * query.
     * @type {Database['exec']}
     */
    exec: async (query, options) => {
      if (midQuery) {
        await database.runExclusive(() =>
          database.execProtocolRaw(SYNC_MESSAGE)
        );
        midQuery = false;
        if (!database.isInTransaction()) return [];
      }
      return database.exec(query, options);
    },
  };

  return new Proxy(database, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[/** @type {keyof typeof overrides} */ (property)];
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};
