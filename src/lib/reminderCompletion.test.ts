import assert from 'node:assert/strict';
import test from 'node:test';

import { anyEndedOnLocalDate } from './reminderCompletion';

test('a workout finished at 8:30 p.m. Eastern counts for that evening, not the next UTC day', () => {
  const endedAt = ['2026-12-18T01:30:00.000Z'];
  assert.equal(anyEndedOnLocalDate(endedAt, '2026-12-17', 'America/New_York'), true);
  assert.equal(anyEndedOnLocalDate(endedAt, '2026-12-18', 'America/New_York'), false);
});

test('ignores sessions without a usable finish time', () => {
  assert.equal(anyEndedOnLocalDate([null, undefined, 'nonsense'], '2026-12-17', 'America/New_York'), false);
});
