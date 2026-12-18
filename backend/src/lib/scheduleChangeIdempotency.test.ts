import assert from 'node:assert/strict';
import { test } from 'node:test';

import { moveAlreadyApplied, swapAlreadyApplied } from './scheduleChangeIdempotency.js';

test('a swap whose days already exchanged is recognised as applied', () => {
  assert.equal(
    swapAlreadyApplied({
      currentDateA: '2026-12-19',
      currentDateB: '2026-12-18',
      expectedDateA: '2026-12-18',
      expectedDateB: '2026-12-19',
    }),
    true,
  );
});

test('a swap that has not happened yet is not mistaken for a repeat', () => {
  assert.equal(
    swapAlreadyApplied({
      currentDateA: '2026-12-18',
      currentDateB: '2026-12-19',
      expectedDateA: '2026-12-18',
      expectedDateB: '2026-12-19',
    }),
    false,
  );
});

test('an older client that sends no expected dates keeps the old behaviour', () => {
  assert.equal(swapAlreadyApplied({ currentDateA: '2026-12-19', currentDateB: '2026-12-18' }), false);
  assert.equal(moveAlreadyApplied({ currentDate: '2026-12-19', toDate: '2026-12-19' }), false);
});

test('a move onto the target day is a repeat only when it started somewhere else', () => {
  assert.equal(
    moveAlreadyApplied({ currentDate: '2026-12-19', toDate: '2026-12-19', expectedFromDate: '2026-12-18' }),
    true,
  );
  assert.equal(
    moveAlreadyApplied({ currentDate: '2026-12-19', toDate: '2026-12-19', expectedFromDate: '2026-12-19' }),
    false,
  );
  assert.equal(
    moveAlreadyApplied({ currentDate: '2026-12-18', toDate: '2026-12-19', expectedFromDate: '2026-12-18' }),
    false,
  );
});
