import assert from 'node:assert/strict';
import test from 'node:test';

import { withExpectedDates, workoutIdsForChange } from './scheduleChangeExpectation';

const rows = [
  { id: 'a', scheduledDate: '2026-12-18' },
  { id: 'b', scheduledDate: '2026-12-19' },
];

test('a swap is stamped with the dates both workouts hold now', () => {
  const stamped = withExpectedDates({ type: 'swap', workoutIdA: 'a', workoutIdB: 'b' }, rows);
  assert.deepEqual(stamped, {
    type: 'swap',
    workoutIdA: 'a',
    workoutIdB: 'b',
    expectedDateA: '2026-12-18',
    expectedDateB: '2026-12-19',
  });
});

test('a move is stamped with where the workout starts', () => {
  const stamped = withExpectedDates({ type: 'move', workoutId: 'a', toDate: '2026-12-20' }, rows);
  assert.equal(stamped.type === 'move' && stamped.expectedFromDate, '2026-12-18');
});

test('a change whose workouts could not be read goes out unstamped, so it is never retried', () => {
  const swap = { type: 'swap' as const, workoutIdA: 'a', workoutIdB: 'missing' };
  assert.deepEqual(withExpectedDates(swap, rows), swap);
  const move = { type: 'move' as const, workoutId: 'missing', toDate: '2026-12-20' };
  assert.deepEqual(withExpectedDates(move, rows), move);
});

test('other change types are passed through untouched', () => {
  const skip = { type: 'skip' as const, workoutId: 'a' };
  assert.deepEqual(withExpectedDates(skip, rows), skip);
});

test('lists the workouts a change touches', () => {
  assert.deepEqual(workoutIdsForChange({ type: 'swap', workoutIdA: 'a', workoutIdB: 'b' }), ['a', 'b']);
  assert.deepEqual(workoutIdsForChange({ type: 'skip', workoutId: 'a' }), ['a']);
});
