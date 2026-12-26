import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Policy } from './policy.js';
import { repeatable, trackHandlers } from './repeatable.js';

const app = Fastify();
let failEarly = false;
const seen: boolean[] = [];
const policy = (scope: Extract<Policy, { kind: 'token' }>['scope']) => ({
  config: { policy: { kind: 'token' as const, scope } },
});

beforeAll(async () => {
  trackHandlers(app);
  app.setErrorHandler((_error, request: FastifyRequest, reply) => {
    seen.push(repeatable(request));
    return reply.code(500).send();
  });
  app.addHook('preHandler', async () => {
    if (failEarly) throw new Error('the sign-in check failed');
  });
  const work = async () => {
    throw new Error('the work failed');
  };
  app.get('/read', work);
  app.post('/change', work);
  app.delete('/change', work);
  app.post('/token/read', policy(['data.records:read']), work);
  app.post('/token/mixed', policy(['data.records:read', 'data.records:write']), work);
  app.post('/api/auth/sign-in', work);
  app.post('/api/views/:viewId/search', work);
  await app.ready();
});
afterAll(() => app.close());

const answer = async (method: 'GET' | 'HEAD' | 'POST' | 'DELETE', url: string) => {
  seen.length = 0;
  await app.inject({ method, url });
  return seen[0];
};

it('lets reads and signing in be sent again, and nothing else once its work has started', async () => {
  failEarly = false;
  expect(await answer('GET', '/read')).toBe(true);
  expect(await answer('HEAD', '/read')).toBe(true);
  expect(await answer('POST', '/token/read')).toBe(true);
  expect(await answer('POST', '/api/views/viw1/search')).toBe(true);
  expect(await answer('POST', '/api/auth/sign-in')).toBe(true);
  expect(await answer('POST', '/change')).toBe(false);
  expect(await answer('DELETE', '/change')).toBe(false);
  expect(await answer('POST', '/token/mixed')).toBe(false);
});

it('lets a change be sent again when it failed before its work started', async () => {
  failEarly = true;
  expect(await answer('POST', '/change')).toBe(true);
  expect(await answer('POST', '/token/mixed')).toBe(true);
});
