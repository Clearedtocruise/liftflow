import assert from 'node:assert/strict';
import test from 'node:test';

import { isTransientNetworkError, retryTransient } from './networkErrors';

test('recognises the error Expo SDK 57 fetch throws when the connection drops', () => {
  const error = new Error(
    'fetch failed: UnexpectedException: The network connection was lost. (at ExpoModulesCore/Promise.swift:56)',
  );
  assert.equal(isTransientNetworkError(error), true);
});

test('recognises the React Native fetch network failure and timeouts', () => {
  assert.equal(isTransientNetworkError(new TypeError('Network request failed')), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error('slow'), { status: 0, code: 'TIMEOUT' })), true);
});

test('an HTTP answer is never treated as a dropped connection', () => {
  assert.equal(isTransientNetworkError(Object.assign(new Error('fetch failed'), { status: 500 })), false);
  assert.equal(isTransientNetworkError(Object.assign(new Error('Forbidden'), { status: 403 })), false);
  assert.equal(isTransientNetworkError(new Error('Completed workouts cannot be swapped')), false);
  assert.equal(isTransientNetworkError(null), false);
});

test('retries a dropped connection and wakes the server first', async () => {
  let calls = 0;
  const events: string[] = [];
  const result = await retryTransient(
    async () => {
      calls += 1;
      events.push(`call ${calls}`);
      if (calls === 1) throw new Error('fetch failed: The network connection was lost.');
      return 'ok';
    },
    {
      retries: 1,
      sleep: async () => undefined,
      beforeRetry: async () => {
        events.push('wake');
      },
    },
  );
  assert.equal(result, 'ok');
  assert.deepEqual(events, ['call 1', 'wake', 'call 2']);
});

test('gives up after the retries are spent and surfaces the last error', async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        throw new Error('Network request failed');
      },
      { retries: 2, sleep: async () => undefined },
    ),
    /Network request failed/,
  );
  assert.equal(calls, 3);
});

test('does not retry a refusal or a request with no retries', async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        throw Object.assign(new Error('Only upcoming workouts can be swapped'), { status: 500 });
      },
      { retries: 3, sleep: async () => undefined },
    ),
  );
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        throw new Error('Network request failed');
      },
      { retries: 0, sleep: async () => undefined },
    ),
  );
  assert.equal(calls, 1);
});

test('a failing wake-up does not stop the retry', async () => {
  let calls = 0;
  const result = await retryTransient(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error('Network request failed');
      return calls;
    },
    {
      retries: 1,
      sleep: async () => undefined,
      beforeRetry: async () => {
        throw new Error('health down');
      },
    },
  );
  assert.equal(result, 2);
});
