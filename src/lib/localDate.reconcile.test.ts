import assert from 'node:assert/strict';
import test from 'node:test';

import { computeWorkoutStreak } from './workoutStreak';
import { isValidTimeZone, localDateString, reconcileProfileTimeZone, resolveTimeZone } from './localDate';

// Thursday 17 Dec 2026, 8:30 p.m. in New York = Friday 18 Dec 01:30 UTC.
const THURSDAY_EVENING_NY = new Date('2026-12-18T01:30:00.000Z');
// Friday 18 Dec 2026, 9:13 a.m. in New York = 14:13 UTC.
const FRIDAY_MORNING_NY = new Date('2026-12-18T14:13:00.000Z');
// Friday 18 Dec 2026, 6:03 p.m. in New York = 23:03 UTC.
const FRIDAY_6PM_NY = new Date('2026-12-18T23:03:00.000Z');
// Friday 18 Dec 2026, 7:15 p.m. in New York = Saturday 00:15 UTC.
const FRIDAY_715PM_NY = new Date('2026-12-19T00:15:00.000Z');

test('reproduction: a profile left on the database default makes "today" the UTC date', () => {
  // `profiles.timezone` defaults to 'UTC' and nothing wrote the device zone over it.
  const profileZone = 'UTC';
  assert.equal(resolveTimeZone(profileZone), 'UTC');

  // Thursday 8:30 p.m. at the gym already counts as Friday.
  assert.equal(localDateString(THURSDAY_EVENING_NY, profileZone), '2026-12-18');
  assert.equal(localDateString(THURSDAY_EVENING_NY, 'America/New_York'), '2026-12-17');

  // And Friday evening flips to Saturday at 7 p.m., before the lifter has gone to bed.
  assert.equal(localDateString(FRIDAY_715PM_NY, profileZone), '2026-12-19');
  assert.equal(localDateString(FRIDAY_715PM_NY, 'America/New_York'), '2026-12-18');
});

test('reproduction: a workout trained Thursday night reads as today\'s on Friday morning in UTC', () => {
  // Trained at 8:30 p.m. Thursday. On the UTC calendar that session sits on Friday's date, so Friday
  // morning's "today" already has a finished workout and the next day's session never appears.
  const sessionDayUtc = localDateString(THURSDAY_EVENING_NY, 'UTC');
  assert.equal(sessionDayUtc, localDateString(FRIDAY_MORNING_NY, 'UTC'));

  const sessionDayLocal = localDateString(THURSDAY_EVENING_NY, 'America/New_York');
  assert.notEqual(sessionDayLocal, localDateString(FRIDAY_MORNING_NY, 'America/New_York'));
});

test('reproduction: the streak reads zero in the evening on UTC while it is alive locally', () => {
  // Trained every local day Dec 12-17 in the morning (14:00 UTC each day).
  const sessions = ['12', '13', '14', '15', '16', '17'].map((day) => `2026-12-${day}T14:00:00.000Z`);

  assert.equal(computeWorkoutStreak(sessions, { timeZone: 'America/New_York', today: '2026-12-17' }), 6);
  // At 7:15 p.m. Friday local the UTC date is already Saturday, two days past the last session.
  assert.equal(
    computeWorkoutStreak(sessions, {
      timeZone: 'UTC',
      today: localDateString(FRIDAY_715PM_NY, 'UTC'),
    }),
    0,
  );
  assert.equal(
    computeWorkoutStreak(sessions, {
      timeZone: 'America/New_York',
      today: localDateString(FRIDAY_715PM_NY, 'America/New_York'),
    }),
    6,
  );
});

test('at 6:03 p.m. Eastern the UTC date and the local date still agree, which hid the problem', () => {
  assert.equal(localDateString(FRIDAY_6PM_NY, 'UTC'), localDateString(FRIDAY_6PM_NY, 'America/New_York'));
});

test('the device zone replaces the database default and is written back', () => {
  assert.deepEqual(reconcileProfileTimeZone('UTC', 'America/New_York'), {
    timeZone: 'America/New_York',
    persist: true,
  });
  assert.deepEqual(reconcileProfileTimeZone(null, 'America/Los_Angeles'), {
    timeZone: 'America/Los_Angeles',
    persist: true,
  });
  assert.deepEqual(reconcileProfileTimeZone(undefined, 'Europe/London'), {
    timeZone: 'Europe/London',
    persist: true,
  });
});

test('a profile already on the device zone is left alone', () => {
  assert.deepEqual(reconcileProfileTimeZone('America/New_York', 'America/New_York'), {
    timeZone: 'America/New_York',
    persist: false,
  });
});

test('travel moves the profile to the new device zone', () => {
  assert.deepEqual(reconcileProfileTimeZone('America/New_York', 'Europe/Paris'), {
    timeZone: 'Europe/Paris',
    persist: true,
  });
});

test('a device that merely reports UTC does not overwrite a real profile zone', () => {
  assert.deepEqual(reconcileProfileTimeZone('America/Chicago', 'UTC'), {
    timeZone: 'America/Chicago',
    persist: false,
  });
  assert.deepEqual(reconcileProfileTimeZone('UTC', 'Etc/UTC'), { timeZone: 'UTC', persist: false });
});

test('an invalid stored zone is replaced and an unusable device zone falls back to the profile', () => {
  assert.deepEqual(reconcileProfileTimeZone('Mars/Olympus', 'America/Denver'), {
    timeZone: 'America/Denver',
    persist: true,
  });
  assert.deepEqual(reconcileProfileTimeZone('America/Denver', 'not a zone'), {
    timeZone: 'America/Denver',
    persist: false,
  });
  assert.deepEqual(reconcileProfileTimeZone(null, null), { timeZone: undefined, persist: false });
  assert.equal(isValidTimeZone('America/Denver'), true);
  assert.equal(isValidTimeZone('nope'), false);
});
