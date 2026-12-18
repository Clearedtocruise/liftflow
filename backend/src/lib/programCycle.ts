/**
 * Day-based custom program cycle — backend engine (ONE MORE "Basic" feature).
 *
 * A cycle is a Day 1..N rotation (1–30 days) that loops back to Day 1 after the final day, rather
 * than a Monday–Sunday calendar week. The template is stored in `training_programs.metadata.cycle`;
 * completed workouts live in `workout_sessions`. Because the two are separate, editing the template
 * never rewrites history and looping never deletes a previous cycle's data.
 *
 * Pure functions only (no DB) so the loop math, rest-day handling, rollover, template edits, and the
 * calendar-reconciliation reducer are unit-testable. The DB glue lives in `programCycleService.ts`.
 */

export const CYCLE_MIN_DAYS = 1;
export const CYCLE_MAX_DAYS = 30;
export const CUSTOM_CYCLE_PLAN_PACK = 'custom_cycle';

export type CycleTemplateExercise = {
  name: string;
  exerciseName?: string;
  sets: number;
  reps?: string;
  repRange?: string;
  restSeconds?: number;
  weightLbs?: number;
  notes?: string;
  exerciseId?: string;
  executionMode?: string;
  supersetGroupId?: string;
};

export type CycleDay = {
  dayNumber: number;
  isRest: boolean;
  label: string;
  exercises: CycleTemplateExercise[];
  /**
   * How the day is run. Materialized onto the planned workout as its execution mode, which is what
   * puts an imported Tabata day on the interval timer instead of straight sets.
   */
  executionMode?: string;
  /** The day's own interval prescription, honored ahead of the app's mode defaults. */
  intervalWorkSeconds?: number;
  intervalRestSeconds?: number;
  intervalRounds?: number;
};

/** The execution modes a cycle day may declare. Anything else is treated as traditional. */
export const CYCLE_EXECUTION_MODES = [
  'traditional',
  'hypertrophy',
  'strength',
  'hiit',
  'tabata',
  'circuit',
  'superset',
] as const;

export function normalizeCycleExecutionMode(mode: unknown): string | undefined {
  if (typeof mode !== 'string') return undefined;
  const lowered = mode.trim().toLowerCase();
  const match = CYCLE_EXECUTION_MODES.find((known) => known === lowered);
  return match && match !== 'traditional' ? match : undefined;
}

export function isIntervalCycleMode(mode: string | undefined): boolean {
  return mode === 'tabata' || mode === 'hiit';
}

export type ProgramCycle = {
  version: number;
  lengthDays: number;
  currentDay: number;
  anchorDate?: string;
  name?: string;
  days: CycleDay[];
};

export function clampCycleLength(length: number): number {
  if (!Number.isFinite(length)) return CYCLE_MIN_DAYS;
  return Math.min(CYCLE_MAX_DAYS, Math.max(CYCLE_MIN_DAYS, Math.round(length)));
}

/** Wrap any integer into 1..lengthDays. Day N+1 → Day 1; Day 0 → Day N. This makes the cycle loop. */
export function normalizeCurrentDay(day: number, lengthDays: number): number {
  const length = clampCycleLength(lengthDays);
  if (!Number.isFinite(day)) return 1;
  const zeroBased = (Math.round(day) - 1) % length;
  const wrapped = zeroBased < 0 ? zeroBased + length : zeroBased;
  return wrapped + 1;
}

/** The next day in the rotation. Day N → Day 1. A 1-day cycle always stays on Day 1. */
export function advanceCycleDay(currentDay: number, lengthDays: number): number {
  const length = clampCycleLength(lengthDays);
  return normalizeCurrentDay(normalizeCurrentDay(currentDay, length) + 1, length);
}

export function isRestDay(day: CycleDay | null | undefined): boolean {
  return Boolean(day?.isRest);
}

/**
 * The cycle day that lands `offset` calendar days after `cycle.currentDay`, assuming each day in
 * between completes on schedule. Used to project the rest of the visible week (Days 2..N) so an
 * imported program shows its whole week instead of only today — the pointer itself only ever
 * moves via {@link completeCurrentCycleDay} / {@link reconcileCycleForDate}.
 */
export function projectedCycleDayNumber(cycle: Pick<ProgramCycle, 'currentDay' | 'lengthDays'>, offset: number): number {
  return normalizeCurrentDay(cycle.currentDay + offset, cycle.lengthDays);
}

/**
 * The planned-workout title for a materialized cycle day. Plans that already label a day "Day 1"
 * (common in imported PDFs with no Push/Pull/Legs-style focus) used to become "Day 1 — Day 1"
 * once the cycle day number was appended a second time.
 */
export function cycleWorkoutName(label: string, dayNumber: number): string {
  const trimmed = label.trim();
  if (new RegExp(`^day\\s*0*${dayNumber}\\b`, 'i').test(trimmed)) return trimmed;
  return `${trimmed} — Day ${dayNumber}`;
}

function sanitizeExercises(exercises: unknown): CycleTemplateExercise[] {
  if (!Array.isArray(exercises)) return [];
  const cleaned: CycleTemplateExercise[] = [];
  for (const raw of exercises) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const name =
      typeof row.name === 'string'
        ? row.name.trim()
        : typeof row.exerciseName === 'string'
          ? (row.exerciseName as string).trim()
          : '';
    if (!name) continue;
    const setsRaw = typeof row.sets === 'number' ? row.sets : Number(row.sets);
    const sets = Number.isFinite(setsRaw) && setsRaw > 0 ? Math.round(setsRaw) : 3;
    cleaned.push({
      name,
      exerciseName: name,
      sets,
      repRange:
        typeof row.repRange === 'string' ? row.repRange : typeof row.reps === 'string' ? (row.reps as string) : undefined,
      reps: typeof row.reps === 'string' ? (row.reps as string) : undefined,
      restSeconds:
        Number.isFinite(Number(row.restSeconds)) && Number(row.restSeconds) > 0 ? Math.round(Number(row.restSeconds)) : undefined,
      weightLbs: Number.isFinite(Number(row.weightLbs)) && Number(row.weightLbs) > 0 ? Number(row.weightLbs) : undefined,
      notes: typeof row.notes === 'string' ? (row.notes as string) : undefined,
      exerciseId: typeof row.exerciseId === 'string' ? (row.exerciseId as string) : undefined,
      executionMode: normalizeCycleExecutionMode(row.executionMode),
      supersetGroupId: typeof row.supersetGroupId === 'string' ? (row.supersetGroupId as string) : undefined,
    });
  }
  return cleaned;
}

function positiveSeconds(value: unknown): number | undefined {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : undefined;
}

function defaultDayLabel(dayNumber: number, isRest: boolean): string {
  return isRest ? 'Rest' : `Day ${dayNumber}`;
}

export function normalizeCycle(input: {
  version?: number;
  lengthDays?: number;
  currentDay?: number;
  anchorDate?: string;
  name?: string;
  days?: Array<Partial<CycleDay>> | null;
}): ProgramCycle {
  const rawDays = Array.isArray(input.days) ? input.days : [];
  const lengthDays = clampCycleLength(input.lengthDays ?? rawDays.length ?? CYCLE_MIN_DAYS);

  const days: CycleDay[] = [];
  for (let i = 0; i < lengthDays; i += 1) {
    const raw = rawDays[i] ?? {};
    const isRest = Boolean(raw.isRest);
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : defaultDayLabel(i + 1, isRest);
    const executionMode = isRest ? undefined : normalizeCycleExecutionMode(raw.executionMode);
    const interval = isIntervalCycleMode(executionMode);
    days.push({
      dayNumber: i + 1,
      isRest,
      label,
      exercises: isRest ? [] : sanitizeExercises(raw.exercises),
      executionMode,
      intervalWorkSeconds: interval ? positiveSeconds(raw.intervalWorkSeconds) : undefined,
      intervalRestSeconds: interval ? positiveSeconds(raw.intervalRestSeconds) : undefined,
      intervalRounds: interval ? positiveSeconds(raw.intervalRounds) : undefined,
    });
  }

  return {
    version: Number.isFinite(input.version) ? Number(input.version) : 1,
    lengthDays,
    currentDay: normalizeCurrentDay(input.currentDay ?? 1, lengthDays),
    anchorDate: input.anchorDate,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined,
    days,
  };
}

export function cycleDayDefinition(cycle: ProgramCycle, dayNumber: number): CycleDay | undefined {
  const normalized = normalizeCurrentDay(dayNumber, cycle.lengthDays);
  return cycle.days.find((day) => day.dayNumber === normalized);
}

export function currentCycleDay(cycle: ProgramCycle): CycleDay | undefined {
  return cycleDayDefinition(cycle, cycle.currentDay);
}

/** Reducer for "the current day is done": advance the pointer, wrapping Day N back to Day 1. */
export function completeCurrentCycleDay(cycle: ProgramCycle, options?: { anchorDate?: string }): ProgramCycle {
  return {
    ...cycle,
    currentDay: advanceCycleDay(cycle.currentDay, cycle.lengthDays),
    anchorDate: options?.anchorDate ?? cycle.anchorDate,
  };
}

/**
 * Where the pointer belongs once a planned row is finished.
 *
 * The pointer used to move only when the finished row's day matched it exactly, so that a
 * double-tap or an old row could not skip the program forward. That reads every mismatch as
 * stale, which a swap is not: moving a day onto today leaves the row carrying its own cycle day
 * while the pointer still holds the day it displaced. Finishing it was then refused, the pointer
 * never moved, and the next calendar day rebuilt the same day again — the program stuck on one
 * day while the lifter kept training and kept being handed it back.
 *
 * So a row finished on the day it was scheduled for advances the pointer past the day that was
 * actually trained, wherever the pointer happened to be. A row finished late — scheduled before
 * today — is the stale case the guard was written for and still leaves the pointer alone, since
 * honouring it would drag the program backwards.
 *
 * Reading the destination off the finished row rather than off the pointer also makes finishing
 * twice harmless: the same row always resolves to the same day, where repeatedly stepping the
 * pointer forward would walk the program away from the lifter one tap at a time.
 *
 * Returns the day the pointer should hold, or `null` for a row too old to take direction from.
 */
export function cycleDayAfterCompletion(
  cycle: Pick<ProgramCycle, 'currentDay' | 'lengthDays'>,
  completed: { cycleDay?: number | null; scheduledDate?: string | null },
  today: string,
): number | null {
  const current = normalizeCurrentDay(cycle.currentDay, cycle.lengthDays);
  const completedDay = completed.cycleDay;

  // Nothing identifies the finished row, so the pointer is all there is to go on.
  if (typeof completedDay !== 'number' || !Number.isFinite(completedDay)) {
    return advanceCycleDay(current, cycle.lengthDays);
  }

  const normalizedCompleted = normalizeCurrentDay(completedDay, cycle.lengthDays);
  const finishedLate = Boolean(completed.scheduledDate && completed.scheduledDate < today);
  if (finishedLate && normalizedCompleted !== current) return null;

  return advanceCycleDay(normalizedCompleted, cycle.lengthDays);
}

/**
 * The pointer a finished row says the program should hold, when the pointer was never moved.
 *
 * Moving the pointer is one client request made as the workout ends. When it is lost (the host was
 * asleep, the connection dropped, the app was closed on the summary screen) the row is `completed`
 * while the pointer still names the day just trained. Reconciling does not step a workout day, so
 * every later load re-materialized the same day and the program sat on it until someone noticed.
 *
 * The latest finished row of the active program is the evidence: if it carries the pointer's own
 * day, that day has been trained and the pointer is behind. A row for any other day means the
 * pointer already moved on (or was deliberately placed elsewhere), so there is nothing to repair.
 * Returns the repaired cycle, or `null` when the pointer is fine.
 */
export function repairStalePointer(
  cycle: ProgramCycle,
  latestCompleted: { cycleDay?: number | null; scheduledDate?: string | null } | null,
): ProgramCycle | null {
  if (!latestCompleted) return null;
  const { cycleDay, scheduledDate } = latestCompleted;
  if (typeof cycleDay !== 'number' || !Number.isFinite(cycleDay) || !scheduledDate) return null;

  // A one-day cycle has nowhere to move to, so there is no pointer to be behind.
  if (cycle.lengthDays <= 1) return null;
  const current = normalizeCurrentDay(cycle.currentDay, cycle.lengthDays);
  if (normalizeCurrentDay(cycleDay, cycle.lengthDays) !== current) return null;

  const next = advanceCycleDay(current, cycle.lengthDays);
  const anchorDate = new Date(`${scheduledDate}T12:00:00.000Z`);
  anchorDate.setUTCDate(anchorDate.getUTCDate() + 1);
  return { ...cycle, currentDay: next, anchorDate: anchorDate.toISOString().slice(0, 10) };
}

/** Apply a template edit while preserving the live pointer. Future workouts only; history untouched. */
export function applyCycleTemplateEdit(
  cycle: ProgramCycle,
  edit: { lengthDays?: number; days?: Array<Partial<CycleDay>>; name?: string },
): ProgramCycle {
  return normalizeCycle({
    version: cycle.version + 1,
    lengthDays: edit.lengthDays ?? edit.days?.length ?? cycle.lengthDays,
    currentDay: cycle.currentDay,
    anchorDate: cycle.anchorDate,
    name: edit.name ?? cycle.name,
    days: edit.days ?? cycle.days,
  });
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  const from = new Date(fromIso + 'T12:00:00.000Z').getTime();
  const to = new Date(toIso + 'T12:00:00.000Z').getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.round((to - from) / (1000 * 60 * 60 * 24));
}

export type CycleReconcileResult = {
  cycle: ProgramCycle;
  /** True if the pointer moved because rest days elapsed on the calendar. */
  advanced: boolean;
  /** The cycle day that should be materialized for `today`. */
  activeDayNumber: number;
};

/**
 * Reconcile the pointer against the calendar on load / day rollover.
 *
 * Rest days pass automatically as the calendar advances past their scheduled date, so a user who
 * opens the app after a rest day sees the next workout day. Workout days do NOT auto-advance — a
 * missed workout day simply rolls forward to today (completion is what advances a workout day, so
 * history is never fabricated). The pointer only ever moves forward and always stays in range.
 */
export function reconcileCycleForDate(cycle: ProgramCycle, today: string, options?: { maxSteps?: number }): CycleReconcileResult {
  const anchor = cycle.anchorDate;
  if (!anchor) {
    return { cycle: { ...cycle, anchorDate: today }, advanced: false, activeDayNumber: cycle.currentDay };
  }

  let elapsed = daysBetweenIso(anchor, today);
  if (elapsed <= 0) {
    return { cycle, advanced: false, activeDayNumber: cycle.currentDay };
  }

  // Guard against absurd gaps (e.g. months away) so we never loop unbounded.
  const maxSteps = options?.maxSteps ?? CYCLE_MAX_DAYS * 2;
  let working = { ...cycle };
  let advanced = false;
  let steps = 0;
  while (elapsed > 0 && steps < maxSteps) {
    const day = currentCycleDay(working);
    if (!isRestDay(day)) break; // Workout days wait for completion; roll them to today instead.
    working = completeCurrentCycleDay(working, { anchorDate: today });
    advanced = true;
    elapsed -= 1;
    steps += 1;
  }

  return {
    cycle: { ...working, anchorDate: today },
    advanced,
    activeDayNumber: working.currentDay,
  };
}

export function isCustomCyclePlanPack(planPack: string | null | undefined): boolean {
  return planPack === CUSTOM_CYCLE_PLAN_PACK;
}

export type MaterializedCycleRow = {
  status: string;
  scheduled_date?: string;
  metadata?: {
    programId?: string;
    cycleDay?: number;
    cycleVersion?: number;
    rescheduledAt?: string;
    rescheduledFrom?: string;
    vacatedDates?: string[];
    exercises?: CycleTemplateExercise[];
  } | null;
};

/**
 * Calendar dates a still-scheduled workout was moved off of, and that nothing has been put back on.
 * The cycle projection must not refill these — that put the workout back on the day the lifter
 * just switched it away from.
 *
 * Only moves made inside `programId` count. A move in a plan that has since been replaced says
 * nothing about the new plan, and honouring it left the new plan's first day off today.
 */
export function datesClearedByAMove(rows: MaterializedCycleRow[], programId?: string): Set<string> {
  const occupied = new Set<string>();
  for (const row of rows) {
    if (!row.scheduled_date || row.status === 'cancelled') continue;
    occupied.add(row.scheduled_date);
  }

  const cleared = new Set<string>();
  for (const row of rows) {
    if (row.status === 'cancelled' || !row.metadata?.rescheduledAt) continue;
    if (programId && row.metadata.programId && row.metadata.programId !== programId) continue;
    const listed = [
      ...(row.metadata.rescheduledFrom ? [row.metadata.rescheduledFrom] : []),
      ...(row.metadata.vacatedDates ?? []),
    ];
    for (const date of listed) {
      if (date && !occupied.has(date)) cleared.add(date);
    }
  }
  return cleared;
}

/**
 * Whether a calendar date needs its cycle day (re)written.
 *
 * Materializing is destructive-ish: it cancels the existing `planned` row and inserts a new one, so
 * the planned-workout id changes. Doing that unconditionally on every load churned the ids the
 * Workout tab was holding, which is why keeping the week topped up had to be rationed. Skipping the
 * dates that are already right makes the top-up cheap and id-stable, so the cycle can be refreshed
 * often enough that a finished lap always rolls straight into the next one.
 */
export function needsCycleDayMaterialization(
  rows: MaterializedCycleRow[],
  dayNumber: number,
  cycleVersion: number,
  options?: { isRest?: boolean; leftEmpty?: boolean },
): boolean {
  // Never touch a date the user has already started, finished or has in flight.
  const untouched = new Set(['completed', 'active', 'in_progress', 'paused']);
  if (rows.some((row) => untouched.has(row.status))) return false;

  // Nor a day the user put here themselves. Materializing cancels whatever is on the date and
  // writes the projected day back, so a swap or a move was undone by the next refresh: the day
  // moved away reappeared, and the day moved in vanished.
  if (rows.some((row) => row.status === 'planned' && row.metadata?.rescheduledAt)) return false;

  // The lifter moved the workout off this date and left it empty. Writing the projection back
  // would put that workout on both days.
  if (options?.leftEmpty && !rows.some((row) => row.status === 'planned')) return false;

  // A rest day writes nothing, so an empty date is already correct. Without this every rest day in
  // the window costs a write on every pass, which is what made keeping the window topped up
  // expensive enough to ration.
  if (options?.isRest) return rows.length > 0;

  return !rows.some(
    (row) =>
      row.status === 'planned' &&
      row.metadata?.cycleDay === dayNumber &&
      row.metadata?.cycleVersion === cycleVersion,
  );
}

function exerciseListSignature(exercises: CycleTemplateExercise[]): string {
  return JSON.stringify(
    exercises.map((exercise) => [
      (exercise.name ?? exercise.exerciseName ?? '').trim().toLowerCase(),
      Number(exercise.sets) || 0,
      String(exercise.repRange ?? exercise.reps ?? '').trim(),
    ]),
  );
}

/**
 * Exercise lists the lifter edited onto one day, keyed by the date that day is re-laid onto.
 *
 * Re-laying a day writes it fresh from the template, which is right for a template edit but threw
 * away an exercise added to a single day: a missed day pushes the next one back a date, and Legs
 * with its added calf raise came back without it. An edit follows its day to the nearest date that
 * day is written to, as long as no untouched copy of that day sits closer, and only within the same
 * template version — after a template edit the new template wins.
 */
export function carriedDayEdits(
  rows: MaterializedCycleRow[],
  writes: Array<{ date: string; dayNumber: number }>,
  cycle: Pick<ProgramCycle, 'version' | 'days'>,
): Map<string, CycleTemplateExercise[]> {
  const rewritten = new Set(writes.map((write) => write.date));
  const carried = new Map<string, CycleTemplateExercise[]>();
  const gap = (a: string, b: string) =>
    Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000;

  const sources = rows
    .filter((row) => {
      const meta = row.metadata;
      if (row.status !== 'planned' || !row.scheduled_date || !rewritten.has(row.scheduled_date)) return false;
      if (!meta || meta.rescheduledAt || meta.cycleVersion !== cycle.version || typeof meta.cycleDay !== 'number') {
        return false;
      }
      const template = cycle.days.find((day) => day.dayNumber === meta.cycleDay);
      return (
        Array.isArray(meta.exercises) &&
        meta.exercises.length > 0 &&
        template != null &&
        exerciseListSignature(meta.exercises) !== exerciseListSignature(template.exercises)
      );
    })
    .sort((a, b) => String(a.scheduled_date).localeCompare(String(b.scheduled_date)));

  for (const source of sources) {
    const from = source.scheduled_date as string;
    const dayNumber = source.metadata?.cycleDay;
    const target = writes
      .filter((write) => write.dayNumber === dayNumber && !carried.has(write.date))
      .sort((a, b) => gap(a.date, from) - gap(b.date, from) || a.date.localeCompare(b.date))[0];
    if (!target) continue;
    const closerUntouched = rows.some(
      (row) =>
        row.status === 'planned' &&
        row.scheduled_date &&
        !rewritten.has(row.scheduled_date) &&
        row.metadata?.cycleDay === dayNumber &&
        gap(row.scheduled_date, from) <= gap(target.date, from),
    );
    if (closerUntouched) continue;
    carried.set(target.date, source.metadata!.exercises!);
  }
  return carried;
}
