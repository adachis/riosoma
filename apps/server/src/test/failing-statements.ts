import type pg from 'pg';
import { vi } from 'vitest';

/**
 * Makes the statements `pick` gives an error for fail, on the pool and on every client it lends
 * out, until the returned function runs.  Every other statement reaches PostgreSQL, and so do the
 * failing ones with `after`, which fail once PostgreSQL has done them.  `pick` also gets the
 * connection a statement runs on, so a test can follow one transaction while others go on, and the
 * statement's values.
 *
 * A borrowed client gets its own `release` back as it returns to the pool.  A spy on `release` would
 * be restored later instead, over the one the pool gave the next borrower, who could then never
 * return the client.
 */
export function failStatements(
  pool: pg.Pool,
  pick: (text: string, connection: object, values: unknown[]) => Error | undefined,
  { after = false } = {},
): () => void {
  type Query = (...args: unknown[]) => Promise<unknown>;
  const failing =
    (real: Query, connection: object): Query =>
    async (statement, ...rest) => {
      const { text = '', values = rest[0] } =
        typeof statement === 'string'
          ? { text: statement }
          : (statement as { text?: string; values?: unknown });
      const failure = pick(text, connection, Array.isArray(values) ? values : []);
      if (failure && !after) throw failure;
      const result = await real(statement, ...rest);
      if (failure) throw failure;
      return result;
    };
  const poolQuery = pool.query.bind(pool) as unknown as Query;
  const connect = pool.connect.bind(pool);
  const spies = [
    vi.spyOn(pool, 'query').mockImplementation(failing(poolQuery, pool) as never),
    vi.spyOn(pool, 'connect').mockImplementation(((callback?: unknown) => {
      if (typeof callback === 'function') return (connect as (fn: unknown) => unknown)(callback);
      return connect().then((client) => {
        const clientQuery = client.query.bind(client) as unknown as Query;
        const spy = vi.spyOn(client, 'query').mockImplementation(failing(clientQuery, client) as never);
        const release = client.release.bind(client);
        client.release = (error?: boolean | Error) => {
          spy.mockRestore();
          client.release = release;
          return release(error);
        };
        return client;
      });
    }) as never),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/**
 * Drops the connection right after the first transaction with a statement `pick` matches is saved.
 * `code` is the error the driver or PostgreSQL gives.
 */
export function dropOnceSaved(
  pool: pg.Pool,
  pick: (text: string) => boolean,
  code = 'ECONNRESET',
): () => void {
  let matched: object | undefined;
  let dropped = false;
  return failStatements(
    pool,
    (text, connection) => {
      if (connection !== pool && pick(text)) matched ??= connection;
      if (matched !== connection || dropped || text !== 'COMMIT') return undefined;
      dropped = true;
      return Object.assign(new Error('the connection dropped'), { code });
    },
    { after: true },
  );
}

/**
 * Fails the first statement `pick` matches once a command has been saved, the way PostgreSQL does
 * when it stops a query at its time limit.  Background jobs share the pool, so `pick` has to match
 * something only the request under test runs.
 */
export function failAfterFirstSave(
  pool: pg.Pool,
  pick: (text: string, values: unknown[]) => boolean,
): () => void {
  let command: object | undefined;
  let saved = false;
  let failed = false;
  return failStatements(pool, (text, connection, values) => {
    if (!saved) {
      if (/INSERT INTO "[^"]+"\."commands"/.test(text)) command ??= connection;
      else if (command === connection && text === 'COMMIT') saved = true;
      return undefined;
    }
    if (failed || !pick(text, values)) return undefined;
    failed = true;
    return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
  });
}

/** The lock a command takes first.  Background jobs take other locks on their own schedule. */
export function isCommandLock(text: string, values: unknown[]): boolean {
  return (
    text.includes('pg_advisory_xact_lock') && values.some((value) => String(value).includes(':command:'))
  );
}

/** A statement that records a command, which is in the same transaction as the change it makes. */
export function savesCommand(text: string): boolean {
  return text.includes('INSERT INTO') && text.includes('commands');
}
