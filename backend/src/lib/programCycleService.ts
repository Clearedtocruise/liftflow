/**
 * DB glue for the custom day-based program cycle.
 *
 * Reuses the existing tables so the rest of the app keeps working unchanged:
 *   - The cycle TEMPLATE lives in `training_programs.metadata.cycle` (planPack = 'custom_cycle').
 *   - The active day is MATERIALIZED as a normal `planned_workouts` row for the local date, so
 *     ActiveWorkoutScreen, session start, history and previous-performance all flow as before.
 *   - Completed workouts stay in `workout_sessions` — never deleted or overwritten when the cycle
 *     loops back to Day 1.
 *
 * The pure loop math lives in `programCycle.ts`; this file only reads/writes Supabase.
 */

import { localDateString } from './localDate.js';
import { totalPlannedVolume } from './programProgression.js';
import {
  carriedDayEdits,
  completeCurrentCycleDay,
  cycleDayAfterCompletion,
  currentCycleDay,
  cycleWorkoutName,
  isRestDay,
  datesClearedByAMove,
  needsCycleDayMaterialization,
  normalizeCycle,
  projectedCycleDayNumber,
  reconcileCycleForDate,
  repairStalePointer,
  CUSTOM_CYCLE_PLAN_PACK,
  type CycleDay,
  type CycleTemplateExercise,
  type MaterializedCycleRow,
  type ProgramCycle,
} from './programCycle.js';
import { requireAdmin } from './supabase.js';

type Db = ReturnType<typeof requireAdmin>;

/**
 * The lifter's own calendar date.
 *
 * Some callers pass the device's time zone and some pass nothing, and nothing meant UTC. From
 * 5 p.m. in California UTC is already tomorrow, so two callers a second apart disagreed on what
 * day it was: one stepped the cycle onto tomorrow and rewrote the week from there, the next put it
 * back from today. The profile always knows the zone, so a caller without one uses it.
 */
async function userToday(db: Db, userId: string, timeZone?: string | null): Promise<string> {
  let zone = timeZone;
  if (!zone) {
    const { data } = await db.from('profiles').select('timezone').eq('id', userId).maybeSingle();
    zone = (data?.timezone as string | null | undefined) ?? null;
  }
  return localDateString(new Date(), zone);
}

/**
 * One cycle write at a time per lifter.
 *
 * Opening the app fires several reads that each top up the week, and every top-up cancels the
 * dates it rewrites before inserting them again. Run side by side they cancelled each other's
 * rows and both inserted, which left two copies of a day, and the row a screen had just opened
 * was gone by the time it was tapped ("Workout not found").
 */
const cycleLocks = new Map<string, Promise<unknown>>();

export async function withCycleLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const previous = cycleLocks.get(userId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  cycleLocks.set(userId, tail);
  try {
    return await run;
  } finally {
    if (cycleLocks.get(userId) === tail) cycleLocks.delete(userId);
  }
}

function daysFromAnchor(anchorDate: string, date: string): number {
  const from = Date.parse(`${anchorDate}T12:00:00.000Z`);
  const to = Date.parse(`${date}T12:00:00.000Z`);
  return Math.round((to - from) / 86_400_000);
}

/**
 * How many calendar days ahead of today to keep materialized. The weekly plan screen shows a
 * Monday–Sunday window, so 7 covers the rest of whichever week the user opens it on. Two weeks
 * means the next lap of the cycle is always already on the calendar: a 6-day program used to run
 * out of visible days at the end of the week and read as "the plan is over" until something
 * happened to re-materialize it.
 */
const CYCLE_LOOKAHEAD_DAYS = 14;

export type CycleProgramInput = {
  /** Which cycle day today is. Defaults to Day 1, which is right for a plan that starts now. */
  startDay?: number;
  name?: string;
  lengthDays: number;
  days: Array<{
    label?: string;
    isRest?: boolean;
    exercises?: CycleTemplateExercise[];
    /** How the day is run — becomes the materialized workout's execution mode. */
    executionMode?: string;
    intervalWorkSeconds?: number;
    intervalRestSeconds?: number;
    intervalRounds?: number;
  }>;
};

export type CycleStatus = {
  programId: string;
  cycle: ProgramCycle;
  activeDayNumber: number;
  activeDay: CycleDay | undefined;
  today: string;
};

function addIsoDays(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function muscleGroupsForDay(day: CycleDay): string[] {
  const groups = new Set<string>();
  for (const exercise of day.exercises) {
    const name = (exercise.name ?? '').toLowerCase();
    if (/bench|chest|press|push|dip|fly/.test(name)) groups.add('chest');
    if (/row|pull|lat|back|deadlift|shrug/.test(name)) groups.add('back');
    if (/squat|leg|lunge|calf|hamstring|glute/.test(name)) groups.add('legs');
    if (/curl|bicep/.test(name)) groups.add('biceps');
    if (/tricep|extension|skull/.test(name)) groups.add('triceps');
    if (/shoulder|delt|overhead|lateral raise/.test(name)) groups.add('shoulders');
    if (/plank|ab|core|crunch|sit-up|leg raise/.test(name)) groups.add('core');
  }
  return [...groups];
}

async function loadActiveProgramRow(db: Db, userId: string) {
  const { data } = await db
    .from('training_programs')
    .select('id, metadata, duration_weeks, created_at')
    .eq('user_id', userId)
    .eq('is_active', true)
    .maybeSingle();
  return data ?? null;
}

function cycleFromMetadata(metadata: unknown): ProgramCycle | null {
  const meta = (metadata ?? {}) as { planPack?: string; cycle?: unknown };
  if (meta.planPack !== CUSTOM_CYCLE_PLAN_PACK || !meta.cycle) return null;
  return normalizeCycle(meta.cycle as Parameters<typeof normalizeCycle>[0]);
}

/** Cancel any not-yet-started custom-cycle planned rows for a date so re-materialization is idempotent. */
async function clearMaterializedCycleDay(db: Db, userId: string, date: string): Promise<void> {
  await db
    .from('planned_workouts')
    .update({ status: 'cancelled' })
    .eq('user_id', userId)
    .eq('status', 'planned')
    .eq('scheduled_date', date)
    .contains('metadata', { planPack: CUSTOM_CYCLE_PLAN_PACK });
}

/**
 * Materialize one cycle day as today's (or a given date's) planned workout. Rest days clear any
 * startable row and insert nothing — a rest day shows as "no workout" in the existing week UI.
 */
async function materializeCycleDay(
  db: Db,
  userId: string,
  programId: string,
  cycle: ProgramCycle,
  dayNumber: number,
  date: string,
  editedExercises?: CycleTemplateExercise[],
): Promise<string | null> {
  await clearMaterializedCycleDay(db, userId, date);

  const day = cycle.days.find((d) => d.dayNumber === dayNumber);
  if (!day || isRestDay(day) || day.exercises.length === 0) {
    return null;
  }

  const exercises = editedExercises ?? day.exercises.map((exercise) => ({
    name: exercise.name,
    exerciseName: exercise.name,
    sets: exercise.sets,
    reps: exercise.repRange ?? exercise.reps ?? '8-10',
    repRange: exercise.repRange ?? exercise.reps ?? '8-10',
    restSeconds: exercise.restSeconds ?? 90,
    weightLbs: exercise.weightLbs,
    notes: exercise.notes,
    executionMode: exercise.executionMode ?? day.executionMode,
    supersetGroupId: exercise.supersetGroupId,
  }));
  const muscleGroups = muscleGroupsForDay(day);

  const { data: template, error: templateError } = await db
    .from('workout_templates')
    .insert({
      user_id: userId,
      name: day.label,
      description: `Custom program · ${day.label}`,
      muscle_groups: muscleGroups,
      estimated_duration_minutes: Math.max(30, exercises.length * 8),
      exercises,
      is_system: false,
    })
    .select('id')
    .single();
  if (templateError) throw templateError;

  const { data: planned, error: plannedError } = await db
    .from('planned_workouts')
    .insert({
      user_id: userId,
      template_id: template.id,
      name: cycleWorkoutName(day.label, dayNumber),
      scheduled_date: date,
      status: 'planned',
      suggested_muscle_groups: muscleGroups,
      ai_rationale: `Custom program · Day ${dayNumber} of ${cycle.lengthDays}`,
      metadata: {
        programId,
        planPack: CUSTOM_CYCLE_PLAN_PACK,
        cycleDay: dayNumber,
        cycleVersion: cycle.version,
        dayLabel: day.label,
        // The session reads this as the day's default mode, which is what puts an imported Tabata
        // day on the interval timer. Interval timings ride along so a document that prescribed its
        // own work/rest/rounds is run the way it asked rather than at this app's defaults.
        executionMode: day.executionMode,
        intervalWorkSeconds: day.intervalWorkSeconds,
        intervalRestSeconds: day.intervalRestSeconds,
        intervalRounds: day.intervalRounds,
        exercises,
        plannedVolume: totalPlannedVolume(
          exercises.map((e) => ({ sets: e.sets, reps: e.reps ?? e.repRange ?? '8-10', weightLbs: e.weightLbs })),
        ),
      },
    })
    .select('id')
    .single();
  if (plannedError) throw plannedError;
  return planned.id;
}

/**
 * Materialize a rolling window of upcoming cycle days (today + the next few) as real
 * `planned_workouts` rows so the Monday–Sunday week view shows the whole imported/edited program
 * instead of "Rest Day" on every day after today. Only today's row is the authoritative pointer —
 * these are a forward projection assuming on-schedule completion, and are recomputed (and any
 * still-`planned` row replaced) every time this runs, so a skipped/early day self-heals on the
 * next load. A date that already has a completed/active/in-progress row for this program is left
 * alone — history and an in-flight session are never touched.
 */
async function materializeUpcomingCycleDays(
  db: Db,
  userId: string,
  programId: string,
  cycle: ProgramCycle,
  fromDate: string,
  aheadDays: number = CYCLE_LOOKAHEAD_DAYS,
): Promise<void> {
  // One query for the whole window rather than one per day: this now runs on the week read path,
  // where a round trip per day would be felt.
  const { data: windowRows } = await db
    .from('planned_workouts')
    .select('scheduled_date, status, metadata')
    .eq('user_id', userId)
    .gte('scheduled_date', fromDate)
    .lte('scheduled_date', addIsoDays(fromDate, Math.max(aheadDays - 1, 0)))
    .contains('metadata', { planPack: CUSTOM_CYCLE_PLAN_PACK });

  const rowsByDate = new Map<string, MaterializedCycleRow[]>();
  for (const row of windowRows ?? []) {
    const forDate = rowsByDate.get(row.scheduled_date) ?? [];
    forDate.push(row as MaterializedCycleRow);
    rowsByDate.set(row.scheduled_date, forDate);
  }
  // The window query only sees rows still scheduled inside the lookahead. A workout moved onto a
  // later (or earlier) day lives outside that range, and without it the day it left looks empty
  // and the projection writes the workout back. Read those parked rows too.
  const horizonEnd = addIsoDays(fromDate, Math.max(aheadDays - 1, 0));
  const { data: parkedRows } = await db
    .from('planned_workouts')
    .select('scheduled_date, status, metadata')
    .eq('user_id', userId)
    .neq('status', 'cancelled')
    .contains('metadata', { planPack: CUSTOM_CYCLE_PLAN_PACK })
    .or(`scheduled_date.gt.${horizonEnd},scheduled_date.lt.${fromDate}`);
  const clearedDates = datesClearedByAMove([
    ...((windowRows ?? []) as MaterializedCycleRow[]),
    ...((parkedRows ?? []) as MaterializedCycleRow[]),
  ], programId);

  const pointerDate = cycle.anchorDate && cycle.anchorDate > fromDate ? cycle.anchorDate : fromDate;
  const writes: Array<{ date: string; dayNumber: number }> = [];
  for (let offset = 0; offset < aheadDays; offset += 1) {
    const date = addIsoDays(fromDate, offset);
    // The pointer's day lands on its anchor when the anchor is still ahead (the day after a
    // finished workout). Counting from wherever this pass started instead put the anchor's
    // workout on the day before it and shifted the whole week back by one. An anchor already
    // behind is a workout day still waiting to be done, which stays on today.
    const fromPointer = daysFromAnchor(pointerDate, date);
    if (fromPointer < 0) continue;
    const dayNumber = projectedCycleDayNumber(cycle, fromPointer);
    const day = cycle.days.find((d) => d.dayNumber === dayNumber);
    const isRest = !day || isRestDay(day) || day.exercises.length === 0;

    if (
      !needsCycleDayMaterialization(rowsByDate.get(date) ?? [], dayNumber, cycle.version, {
        isRest,
        leftEmpty: clearedDates.has(date),
      })
    ) {
      continue;
    }

    writes.push({ date, dayNumber });
  }

  const edits = carriedDayEdits((windowRows ?? []) as MaterializedCycleRow[], writes, cycle);
  for (const { date, dayNumber } of writes) {
    await materializeCycleDay(db, userId, programId, cycle, dayNumber, date, edits.get(date));
  }
}

async function persistCycle(db: Db, programId: string, userId: string, cycle: ProgramCycle): Promise<void> {
  const { data: current } = await db.from('training_programs').select('metadata').eq('id', programId).maybeSingle();
  const metadata = { ...((current?.metadata ?? {}) as Record<string, unknown>), planPack: CUSTOM_CYCLE_PLAN_PACK, cycle };
  await db.from('training_programs').update({ metadata }).eq('id', programId).eq('user_id', userId);
}

/** Create (or replace) the user's active program with a day-based cycle and materialize its start day for today. */
export async function createOrReplaceCycle(
  userId: string,
  input: CycleProgramInput,
  timeZone?: string | null,
): Promise<CycleStatus> {
  return withCycleLock(userId, () => createOrReplaceCycleUnlocked(userId, input, timeZone));
}

async function createOrReplaceCycleUnlocked(
  userId: string,
  input: CycleProgramInput,
  timeZone?: string | null,
): Promise<CycleStatus> {
  const db = requireAdmin();
  const today = await userToday(db, userId, timeZone);

  const cycle = normalizeCycle({
    version: 1,
    lengthDays: input.lengthDays,
    currentDay: input.startDay ?? 1,
    anchorDate: today,
    name: input.name,
    days: input.days,
  });

  // Deactivate any existing programs (calendar or a prior cycle) — one active program at a time.
  await db.from('training_programs').update({ is_active: false }).eq('user_id', userId).eq('is_active', true);

  const { data: program, error: programError } = await db
    .from('training_programs')
    .insert({
      user_id: userId,
      name: cycle.name ?? 'Custom Program',
      description: `Custom ${cycle.lengthDays}-day cycle`,
      duration_weeks: null,
      is_active: true,
      metadata: {
        planPack: CUSTOM_CYCLE_PLAN_PACK,
        programType: 'custom_cycle',
        startDate: today,
        planRulesVersion: 'custom-cycle-1',
        cycle,
      },
    })
    .select('id')
    .single();
  if (programError || !program) throw programError ?? new Error('Failed to create custom program');

  // Mark the profile self-directed enough that the calendar week engine will not overwrite the cycle.
  const { data: profile } = await db.from('profiles').select('metadata').eq('id', userId).maybeSingle();
  const existingMeta = (profile?.metadata ?? {}) as Record<string, unknown>;
  const coachProfile = { ...((existingMeta.coachProfile as Record<string, unknown>) ?? {}), planPack: CUSTOM_CYCLE_PLAN_PACK };
  await db.from('profiles').update({ metadata: { ...existingMeta, coachProfile } }).eq('id', userId);

  // Clear any leftover calendar-week planned rows around today so the cycle day is what shows.
  await db
    .from('planned_workouts')
    .update({ status: 'cancelled' })
    .eq('user_id', userId)
    .eq('status', 'planned')
    .gte('scheduled_date', today)
    .lte('scheduled_date', addIsoDays(today, 6));

  await materializeUpcomingCycleDays(db, userId, program.id, cycle, today);

  return { programId: program.id, cycle, activeDayNumber: cycle.currentDay, activeDay: currentCycleDay(cycle), today };
}

/**
 * Edit the active cycle template. Changes affect FUTURE workouts only: the current-day pointer is
 * preserved and completed sessions are never touched. Today's not-yet-started planned row is
 * refreshed so an edit to the current day is reflected before the user starts it.
 */
export async function updateActiveCycleTemplate(
  userId: string,
  edit: { name?: string; lengthDays?: number; days: CycleProgramInput['days'] },
  timeZone?: string | null,
): Promise<CycleStatus> {
  return withCycleLock(userId, () => updateActiveCycleTemplateUnlocked(userId, edit, timeZone));
}

async function updateActiveCycleTemplateUnlocked(
  userId: string,
  edit: { name?: string; lengthDays?: number; days: CycleProgramInput['days'] },
  timeZone?: string | null,
): Promise<CycleStatus> {
  const db = requireAdmin();
  const today = await userToday(db, userId, timeZone);
  const program = await loadActiveProgramRow(db, userId);
  const existing = program ? cycleFromMetadata(program.metadata) : null;
  if (!program || !existing) throw new Error('No active custom program to edit');

  const nextCycle = normalizeCycle({
    version: existing.version + 1,
    lengthDays: edit.lengthDays ?? edit.days.length,
    currentDay: existing.currentDay,
    anchorDate: existing.anchorDate ?? today,
    name: edit.name ?? existing.name,
    days: edit.days,
  });

  await persistCycle(db, program.id, userId, nextCycle);

  // Refresh the upcoming week from the edited template — materializeUpcomingCycleDays already
  // skips any date whose row is completed/active/in-progress, so a started-today session is safe.
  await materializeUpcomingCycleDays(db, userId, program.id, nextCycle, today);

  return {
    programId: program.id,
    cycle: nextCycle,
    activeDayNumber: nextCycle.currentDay,
    activeDay: currentCycleDay(nextCycle),
    today,
  };
}

export async function getCycleStatus(userId: string, timeZone?: string | null): Promise<CycleStatus | null> {
  const db = requireAdmin();
  const program = await loadActiveProgramRow(db, userId);
  const cycle = program ? cycleFromMetadata(program.metadata) : null;
  if (!program || !cycle) return null;
  const today = await userToday(db, userId, timeZone);
  return { programId: program.id, cycle, activeDayNumber: cycle.currentDay, activeDay: currentCycleDay(cycle), today };
}

/** See {@link repairStalePointer}: the advance request after a finished workout can be lost. */
async function repairPointerFromHistory(
  db: Db,
  userId: string,
  programId: string,
  cycle: ProgramCycle,
): Promise<ProgramCycle | null> {
  const { data } = await db
    .from('planned_workouts')
    .select('scheduled_date, metadata')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .contains('metadata', { planPack: CUSTOM_CYCLE_PLAN_PACK, programId })
    .order('scheduled_date', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const meta = (data.metadata ?? {}) as { cycleDay?: number };
  return repairStalePointer(cycle, { cycleDay: meta.cycleDay, scheduledDate: data.scheduled_date as string });
}

/**
 * Reconcile the cycle with the calendar and make sure today's active day is materialized.
 * Rest days that have elapsed advance the pointer automatically; a workout day waits for completion.
 * Safe to call on every load / day rollover — idempotent per date.
 */
export async function ensureCycleMaterialized(userId: string, timeZone?: string | null): Promise<CycleStatus | null> {
  return withCycleLock(userId, () => ensureCycleMaterializedUnlocked(userId, timeZone));
}

async function ensureCycleMaterializedUnlocked(userId: string, timeZone?: string | null): Promise<CycleStatus | null> {
  const db = requireAdmin();
  const program = await loadActiveProgramRow(db, userId);
  const cycle = program ? cycleFromMetadata(program.metadata) : null;
  if (!program || !cycle) return null;

  const today = await userToday(db, userId, timeZone);
  const repaired = await repairPointerFromHistory(db, userId, program.id, cycle);
  const { cycle: reconciled, advanced } = reconcileCycleForDate(repaired ?? cycle, today);

  if (repaired || advanced || reconciled.anchorDate !== cycle.anchorDate) {
    await persistCycle(db, program.id, userId, reconciled);
  }

  // Refresh the rolling week window (today + lookahead) so the week view always shows the current
  // program instead of "Rest Day" past today — self-heals if a day was skipped or completed early.
  await materializeUpcomingCycleDays(db, userId, program.id, reconciled, today);
  const activeDay = reconciled.days.find((d) => d.dayNumber === reconciled.currentDay);

  return {
    programId: program.id,
    cycle: reconciled,
    activeDayNumber: reconciled.currentDay,
    activeDay,
    today,
  };
}

/**
 * Advance the cycle after a workout completes, past the day that was actually trained rather than
 * past wherever the pointer happened to be — see {@link cycleDayAfterCompletion} for why the two
 * come apart, and why only a late finish is ignored now. Materializes the next day for the next
 * calendar date and loops Day N → Day 1.
 */
export async function advanceCycleAfterCompletion(
  userId: string,
  completedPlannedWorkoutId: string | null | undefined,
  timeZone?: string | null,
): Promise<CycleStatus | null> {
  return withCycleLock(userId, () => advanceCycleAfterCompletionUnlocked(userId, completedPlannedWorkoutId, timeZone));
}

async function advanceCycleAfterCompletionUnlocked(
  userId: string,
  completedPlannedWorkoutId: string | null | undefined,
  timeZone?: string | null,
): Promise<CycleStatus | null> {
  const db = requireAdmin();
  const program = await loadActiveProgramRow(db, userId);
  const cycle = program ? cycleFromMetadata(program.metadata) : null;
  if (!program || !cycle) return null;

  const today = await userToday(db, userId, timeZone);

  let nextDay: number | null = null;
  if (completedPlannedWorkoutId) {
    const { data: completedRow } = await db
      .from('planned_workouts')
      .select('metadata, status, scheduled_date')
      .eq('id', completedPlannedWorkoutId)
      .eq('user_id', userId)
      .maybeSingle();
    const meta = (completedRow?.metadata ?? {}) as { planPack?: string; cycleDay?: number; programId?: string };
    if (meta.planPack !== CUSTOM_CYCLE_PLAN_PACK) return getCycleStatus(userId, timeZone);
    // A workout from a plan replaced while it was being trained. Its day number belongs to the old
    // plan, and moving the new one by it would start the new plan on an arbitrary day.
    if (meta.programId && meta.programId !== program.id) return getCycleStatus(userId, timeZone);

    nextDay = cycleDayAfterCompletion(
      cycle,
      { cycleDay: meta.cycleDay, scheduledDate: completedRow?.scheduled_date },
      today,
    );
    // A row finished long after its date cannot say where the program is up to; honouring it
    // would pull the pointer back onto work already behind the lifter.
    if (nextDay == null) return getCycleStatus(userId, timeZone);
  }

  const nextDate = addIsoDays(today, 1);
  const advanced =
    nextDay == null
      ? completeCurrentCycleDay(cycle, { anchorDate: nextDate })
      : { ...cycle, currentDay: nextDay, anchorDate: nextDate };
  await persistCycle(db, program.id, userId, advanced);

  // Refresh the rolling week window from tomorrow so the rest of the visible week keeps matching
  // the advanced pointer (not just the single next day).
  await materializeUpcomingCycleDays(db, userId, program.id, advanced, nextDate);

  return {
    programId: program.id,
    cycle: advanced,
    activeDayNumber: advanced.currentDay,
    activeDay: currentCycleDay(advanced),
    today,
  };
}
