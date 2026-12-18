import type { ScheduleChange } from '@/types/planAdaptation';

export type ScheduledDateRow = { id: string; scheduledDate: string };

/** The workout ids a change touches, so their current dates can be read before it is sent. */
export function workoutIdsForChange(change: ScheduleChange): string[] {
  if (change.type === 'swap') return [change.workoutIdA, change.workoutIdB];
  return [change.workoutId];
}

/**
 * Stamp a move or swap with the dates its workouts hold right now.
 *
 * The request can be lost on the way back as easily as on the way there, so the app cannot tell
 * "never arrived" from "applied, answer lost". Repeating a swap that did apply swaps the two days
 * straight back. With the starting dates attached the server can tell the two apart: a plan that
 * already looks like the result is acknowledged and left alone.
 */
export function withExpectedDates(change: ScheduleChange, rows: readonly ScheduledDateRow[]): ScheduleChange {
  const dateOf = (id: string) => rows.find((row) => row.id === id)?.scheduledDate;

  if (change.type === 'move') {
    const from = dateOf(change.workoutId);
    return from ? { ...change, expectedFromDate: from } : change;
  }
  if (change.type === 'swap') {
    const a = dateOf(change.workoutIdA);
    const b = dateOf(change.workoutIdB);
    return a && b ? { ...change, expectedDateA: a, expectedDateB: b } : change;
  }
  return change;
}
