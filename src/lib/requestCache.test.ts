import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedFetch, clearRequestCache } from './requestCache.ts';

test.beforeEach(() => clearRequestCache());

test('caches successful GET responses and returns independently readable clones', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return new Response(JSON.stringify({ value: calls }), {
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const first = await cachedFetch('/api/catalog', {}, fetcher);
  const second = await cachedFetch('/api/catalog', {}, fetcher);

  assert.equal(calls, 1);
  assert.deepEqual(await first.json(), { value: 1 });
  assert.deepEqual(await second.json(), { value: 1 });
});

test('keeps authenticated responses isolated by authorization header', async () => {
  const fetcher = async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Response(new Headers(init?.headers).get('Authorization'));

  const first = await cachedFetch('/api/profile', {
    headers: { Authorization: 'Bearer first-user' },
  }, fetcher);
  const second = await cachedFetch('/api/profile', {
    headers: { Authorization: 'Bearer second-user' },
  }, fetcher);

  assert.equal(await first.text(), 'Bearer first-user');
  assert.equal(await second.text(), 'Bearer second-user');
});

test('does not cache failed responses and invalidates after writes', async () => {
  let calls = 0;
  const fetcher = async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(null, { status: 204 });
    calls += 1;
    return new Response(String(calls), { status: calls === 1 ? 500 : 200 });
  };

  await cachedFetch('/api/catalog', {}, fetcher);
  await cachedFetch('/api/catalog', {}, fetcher);
  assert.equal(calls, 2);

  await cachedFetch('/api/catalog', {}, fetcher);
  await cachedFetch('/api/catalog', { method: 'POST' }, fetcher);
  const refreshed = await cachedFetch('/api/catalog', {}, fetcher);

  assert.equal(await refreshed.text(), '3');
  assert.equal(calls, 3);
});
