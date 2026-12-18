import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  normalizeCycle,
  reconcileCycleForDate,
  repairStalePointer,
  type ProgramCycle,
} from './programCycle.js';

function sixDayCycle(currentDay: number, anchorDate: string): ProgramCycle {
  return normalizeCycle({
    version: 1,
    lengthDays: 6,
    currentDay,
    anchorDate,
    days: Array.from({ length: 6 }, (_, index) => ({
      label: `Day ${index + 1}`,
      exercises: [{ name: 'Row', sets: 3 }],
    })),
  });
}

test('a finished day whose advance request was lost moves the pointer on the next load', () => {
  // Day 1 finished on the 17th; the advance request never arrived, so the pointer still says Day 1
  // and the anchor is the 17th.
  const stuck = sixDayCycle(1, '2026-12-17');

  const repaired = repairStalePointer(stuck, { cycleDay: 1, scheduledDate: '2026-12-17' });
  assert.ok(repaired);
  assert.equal(repaired.currentDay, 2);
  assert.equal(repaired.anchorDate, '2026-12-18');

  // Without the repair, reconciling on the 18th leaves a workout day where it is, i.e. Day 1 again.
  assert.equal(reconcileCycleForDate(stuck, '2026-12-18').cycle.currentDay, 1);
  assert.equal(reconcileCycleForDate(repaired, '2026-12-18').cycle.currentDay, 2);
});

test('a pointer that already moved past the finished day is left alone', () => {
  const advanced = sixDayCycle(2, '2026-12-18');
  assert.equal(repairStalePointer(advanced, { cycleDay: 1, scheduledDate: '2026-12-17' }), null);
});

test('repairing is idempotent: the repaired pointer needs no further repair', () => {
  const stuck = sixDayCycle(1, '2026-12-17');
  const repaired = repairStalePointer(stuck, { cycleDay: 1, scheduledDate: '2026-12-17' });
  assert.ok(repaired);
  assert.equal(repairStalePointer(repaired, { cycleDay: 1, scheduledDate: '2026-12-17' }), null);
});

test('the last day of the lap repairs back to Day 1', () => {
  const stuck = sixDayCycle(6, '2026-12-17');
  const repaired = repairStalePointer(stuck, { cycleDay: 6, scheduledDate: '2026-12-17' });
  assert.equal(repaired?.currentDay, 1);
});

test('nothing is repaired without a finished row that identifies its day', () => {
  const cycle = sixDayCycle(1, '2026-12-17');
  assert.equal(repairStalePointer(cycle, null), null);
  assert.equal(repairStalePointer(cycle, { cycleDay: null, scheduledDate: '2026-12-17' }), null);
  assert.equal(repairStalePointer(cycle, { cycleDay: 1, scheduledDate: null }), null);
});

test('a one-day cycle has no pointer to repair', () => {
  const single = normalizeCycle({
    lengthDays: 1,
    currentDay: 1,
    anchorDate: '2026-12-17',
    days: [{ label: 'Day 1', exercises: [{ name: 'Row', sets: 3 }] }],
  });
  assert.equal(repairStalePointer(single, { cycleDay: 1, scheduledDate: '2026-12-17' }), null);
});
