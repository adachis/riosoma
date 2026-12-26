import { AppError } from '@riosoma/contracts';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { airtableErrorHandler } from './airtable-api/errors.js';
import { trackHandlers } from './http/repeatable.js';
import { passingFailure } from './transient.js';

const coded = (code: string, cause?: unknown) =>
  Object.assign(new Error('canceling statement'), { code, ...(cause === undefined ? {} : { cause }) });

const PASSING = [
  coded('55P03'),
  coded('40P01'),
  coded('40001'),
  coded('57014'),
  coded('57P01'),
  coded('57P02'),
  coded('57P03'),
  coded('53300'),
  coded('08001'),
  coded('08003'),
  coded('08004'),
  coded('08006'),
  coded('08007'),
  coded('ECONNREFUSED'),
  coded('EAI_AGAIN'),
  coded('ECONNRESET'),
  coded('EPIPE'),
  coded('ETIMEDOUT'),
  coded('EHOSTUNREACH'),
  coded('ENETUNREACH'),
  new Error('timeout exceeded when trying to connect'),
  new Error('Connection terminated unexpectedly'),
  new Error('Connection ended'),
  new Error('Query read timeout'),
  new Error('Client has encountered a connection error'),
  new Error('outer failure', { cause: coded('57014') }),
];
const BUSY = { code: 'unavailable', messageKey: 'errors.unavailable', status: 503 };
const UNSURE = { code: 'internal', messageKey: 'errors.mayHaveSaved', status: 500 };

it('says to try again only for work that is safe to repeat, whatever the error was', () => {
  for (const error of PASSING) {
    expect(passingFailure(error, true)).toMatchObject({ ...BUSY, cause: error });
    expect(passingFailure(error, false)).toMatchObject({ ...UNSURE, cause: error });
  }
});

it('warns about a command that already said it was busy, unless the work is safe to repeat', () => {
  const cause = coded('55P03');
  for (const busy of [
    new AppError('unavailable', 'errors.unavailable', { cause }),
    new AppError('unavailable', 'errors.unavailable'),
  ]) {
    expect(passingFailure(busy, true)).toBe(busy);
    expect(passingFailure(busy, false)).toMatchObject({ ...UNSURE, cause: busy.cause ?? busy });
  }
});

it('calls a bug a bug, even when a command took it for a busy server', () => {
  // What PostgreSQL says when a query is sent the wrong number of values, which no retry fixes.
  const direct = coded('08P01');
  const nested = coded('57014', coded('08P01'));
  const wrapped = new AppError('unavailable', 'errors.unavailable', { cause: direct });
  const broken = new TypeError('not a function');
  const command = new AppError('unavailable', 'errors.unavailable', { cause: broken });
  for (const repeatable of [true, false])
    for (const [error, cause] of [
      [direct, direct],
      [nested, nested],
      [wrapped, direct],
      [command, broken],
    ])
      expect(passingFailure(error, repeatable)).toMatchObject({
        code: 'internal',
        messageKey: 'errors.internal',
        cause,
      });
});

it('leaves every other failure alone', () => {
  for (const error of [
    coded('23505'),
    coded('22P02'),
    new TypeError('not a function'),
    new AppError('unavailable', 'mcp.deadline', { cause: coded('57014') }),
    undefined,
  ]) {
    expect(passingFailure(error, false)).toBeNull();
    expect(passingFailure(error, true)).toBeNull();
  }
});

it('tells a caller of the Airtable-compatible API to try again only when nothing can have been saved', async () => {
  const app = Fastify();
  trackHandlers(app);
  app.setErrorHandler(airtableErrorHandler);
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-refuse']) throw coded('57014');
  });
  const failures: Record<string, unknown> = {
    busy: coded('57014'),
    dropped: new Error('Query read timeout'),
    command: new AppError('unavailable', 'errors.unavailable', { cause: coded('55P03') }),
    protocol: coded('08P01'),
    internal: new AppError('internal', 'errors.internal', { cause: coded('08P01') }),
    broken: new TypeError('not a function'),
  };
  for (const [name, failure] of Object.entries(failures))
    app.route({
      method: ['GET', 'POST'],
      url: `/${name}`,
      handler: async () => {
        throw failure;
      },
    });
  for (const [name, status, type] of [
    ['busy', 503, 'SERVICE_UNAVAILABLE'],
    ['dropped', 503, 'SERVICE_UNAVAILABLE'],
    ['command', 503, 'SERVICE_UNAVAILABLE'],
    ['protocol', 500, 'SERVER_ERROR'],
    ['internal', 500, 'SERVER_ERROR'],
    ['broken', 500, 'SERVER_ERROR'],
  ] as const) {
    const read = await app.inject(`/${name}`);
    expect([read.statusCode, read.json().error.type], name).toEqual([status, type]);
    const written = await app.inject({ method: 'POST', url: `/${name}` });
    expect(written.statusCode, name).toBe(500);
    expect(written.json(), name).toEqual({
      error: {
        type: 'SERVER_ERROR',
        message:
          'The server couldn’t finish.  Some of this may have been saved, so check before trying again.',
      },
    });
  }
  const refused = await app.inject({ method: 'POST', url: '/busy', headers: { 'x-refuse': '1' } });
  expect([refused.statusCode, refused.json().error.type]).toEqual([503, 'SERVICE_UNAVAILABLE']);
  await app.close();
});
