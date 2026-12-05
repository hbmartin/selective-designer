import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import net from 'node:net';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { oneConnectionAtATime } from '../../../scripts/lib/pglite-one-connection-at-a-time.mjs';

/** One frontend protocol message: type byte, length, body. */
const message = (type: string, ...parts: Array<Buffer | string>) => {
  const body = Buffer.concat(
    parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : part))
  );
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([head, body]);
};
const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};

/** The parts of a query on the unnamed statement, as a driver sends them. */
const parse = (sql: string) => message('P', '\0', sql, '\0', int16(0));
const bind = () => message('B', '\0', '\0', int16(0), int16(0), int16(0));
const describe_ = () => message('D', 'P', '\0');
const execute = () => message('E', '\0', int32(0));
const sync = () => message('S');

/** A raw connection: lets a test send a query one message at a time. */
const connectRaw = async (address: string) => {
  const [host, port] = address.split(':');
  const socket = net.connect(Number(port), host);
  let received = Buffer.alloc(0);
  const waiting: Array<() => void> = [];
  socket.on('data', (data) => {
    received = Buffer.concat([received, data]);
    for (const wake of waiting.splice(0)) wake();
  });
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('connect', resolve));

  /** Backend messages received so far, as [type, body] pairs. */
  const messages = () => {
    const found: Array<[string, Buffer]> = [];
    let offset = 0;
    while (offset + 5 <= received.length) {
      const length = received.readInt32BE(offset + 1);
      if (offset + 1 + length > received.length) break;
      found.push([
        String.fromCharCode(received[offset]!),
        received.subarray(offset + 5, offset + 1 + length),
      ]);
      offset += 1 + length;
    }
    return found;
  };
  /** Wait for the next ReadyForQuery and return the messages before it. */
  const untilReady = async () => {
    const deadline = Date.now() + 5_000;
    while (!messages().some(([type]) => type === 'Z')) {
      if (Date.now() > deadline) throw new Error('No answer from the server');
      // oxlint-disable-next-line no-await-in-loop -- waits for socket data.
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    const answer = messages();
    received = Buffer.alloc(0);
    return answer;
  };

  const user = Buffer.from('user\0local\0database\0postgres\0\0');
  socket.write(Buffer.concat([int32(8 + user.length), int32(196_608), user]));
  await untilReady();

  return {
    send: (...parts: Buffer[]) => socket.write(Buffer.concat(parts)),
    untilReady,
    close: () => socket.destroy(),
  };
};

/** Column names and first-row values of an answer, and any error code. */
const read = (answer: Array<[string, Buffer]>) => {
  const strings = (body: Buffer) => body.toString('latin1');
  const columns = answer
    .filter(([type]) => type === 'T')
    .map(([, body]) => strings(body.subarray(2)).split('\0')[0]);
  const values = answer
    .filter(([type]) => type === 'D')
    .map(([, body]) => strings(body.subarray(6)));
  const errors = answer
    .filter(([type]) => type === 'E')
    .map(([, body]) => /C([0-9A-Z]{5})\0/.exec(strings(body))?.[1]);
  return { columns, values, errors };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * PGlite is one Postgres session shared by every connection to its socket
 * server. A query with parameters is several messages; the unnamed statement
 * they use belongs to the session. Unless a connection's query is kept
 * whole, another connection's messages can run in the middle of it.
 */
describe('PGlite socket server with several connections', () => {
  let database: PGlite;
  let server: PGLiteSocketServer;
  let pool: Pool;

  beforeAll(async () => {
    database = new PGlite('memory://');
    await database.waitReady;
    server = new PGLiteSocketServer({
      db: oneConnectionAtATime(database),
      host: '127.0.0.1',
      port: 0,
      maxConnections: 16,
    });
    await server.start();
    pool = new Pool({
      connectionString: `postgres://local@${server.getServerConn()}/postgres`,
      max: 8,
    });
    await pool.query('create table note (id int primary key, body text)');
  });

  afterAll(async () => {
    await pool?.end();
    await server?.stop();
    await database?.close();
  });

  it('finishes one connection’s query before starting another’s', async () => {
    const first = await connectRaw(server.getServerConn());
    const second = await connectRaw(server.getServerConn());
    try {
      // The first query arrives in two network reads...
      first.send(parse("select 'first' as first_column"));
      await pause(50);
      // ...and a whole second query arrives in between.
      second.send(
        parse("select 'second' as second_column"),
        bind(),
        describe_(),
        execute(),
        sync()
      );
      await pause(50);
      first.send(bind(), describe_(), execute(), sync());

      const [firstAnswer, secondAnswer] = await Promise.all([
        first.untilReady(),
        second.untilReady(),
      ]);

      expect(read(firstAnswer)).toEqual({
        columns: ['first_column'],
        values: ['first'],
        errors: [],
      });
      expect(read(secondAnswer)).toEqual({
        columns: ['second_column'],
        values: ['second'],
        errors: [],
      });
    } finally {
      first.close();
      second.close();
    }
  });

  it('lets other connections continue when one is dropped in the middle of a query', async () => {
    const dropped = await connectRaw(server.getServerConn());
    // Bind to a statement that does not exist: the session now ignores
    // everything until a Sync, which this connection never sends.
    dropped.send(
      parse('select 1'),
      message('B', '\0', 'missing\0', int16(0), int16(0), int16(0))
    );
    await pause(50);
    dropped.close();

    const result = await pool.query('select $1::int as value', [7]);

    expect(result.rows).toEqual([{ value: 7 }]);
  });

  it('answers each of many concurrent queries with its own rows', async () => {
    const numbers = Array.from({ length: 200 }, (_unused, index) => index);

    const answers = await Promise.all(
      numbers.map(async (number) => {
        // Two shapes, so a mixed-up statement shows as a wrong column too.
        const result =
          number % 2 === 0
            ? await pool.query('select $1::int as value', [number])
            : await pool.query('select $1::text as label, $2::int as value', [
                `label-${number}`,
                number,
              ]);
        return result.rows[0] as { value: number; label?: string };
      })
    );

    expect(answers.map((row) => row.value)).toEqual(numbers);
    for (const [index, row] of answers.entries()) {
      expect(row.label).toBe(index % 2 === 0 ? undefined : `label-${index}`);
    }
  });

  it('keeps concurrent transactions apart', async () => {
    const ids = Array.from({ length: 24 }, (_unused, index) => index);

    await Promise.all(
      ids.map(async (id) => {
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query('insert into note (id, body) values ($1, $2)', [
            id,
            `note-${id}`,
          ]);
          const own = await client.query(
            'select body from note where id = $1',
            [id]
          );
          expect(own.rows).toEqual([{ body: `note-${id}` }]);
          // Every third one changes its mind.
          await client.query(id % 3 === 0 ? 'rollback' : 'commit');
        } finally {
          client.release();
        }
      })
    );

    const kept = await pool.query('select id from note order by id');
    expect(kept.rows.map((row) => row.id)).toEqual(
      ids.filter((id) => id % 3 !== 0)
    );
  });
});
