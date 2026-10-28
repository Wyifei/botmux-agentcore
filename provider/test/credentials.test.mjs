import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshingCredentials } from '../src/credentials.mjs';

test('credentials without an expiration are re-resolved after five minutes', async () => {
  const get = refreshingCredentials({ resolve: async () => ({ accessKeyId: 'a', secretAccessKey: 's' }), now: () => 0 });
  assert.equal((await get()).expiration.getTime(), 5 * 60_000);
});

test('an earlier real expiration is kept', async () => {
  const soon = new Date(60_000);
  const get = refreshingCredentials({ resolve: async () => ({ accessKeyId: 'a', secretAccessKey: 's', expiration: soon }), now: () => 0 });
  assert.equal((await get()).expiration, soon);
});
