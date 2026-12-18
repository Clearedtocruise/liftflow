import { api, apiClient } from '@/api/client';
import { localDateString } from '@/lib/localDate';
import { pickReplacementPlannedRow, type ReplaceablePlannedRow } from '@/lib/plannedWorkoutReplacement';
import { fail, fromError, ok } from '@/lib/serviceResult';
import { dedupePlannedWorkoutsByDate } from '@/lib/weekPlan';
import { withTimeout } from '@/lib/withTimeout';
import type { ITrainingService } from '@/services/interfaces';
import { getAccessToken, supabase } from '@/supabase/client';

/** Avoid hammering full program rebuilds when Home/Workout remount. */
let lastRegenCheckAt = 0;
const REGEN_CHECK_COOLDOWN_MS = 60_000;

import type {
    CreateProgramPayload,
    PlannedWorkout,
    ProgramDashboard,
    RecoveryAssessment,
    SuggestedMuscleGroups,
    TrainingPhase,
    TrainingProgram,
    WorkoutTemplate,
} from '@/types';
import type { CycleProgramInput, PreviousPerformance } from '@/types/programCycle';

/** Attach the dates the change's workouts hold now so the server can recognise a repeated request. */
async function stampExpectedDates(
  userId: string,
  change: import('@/types/planAdaptation').ScheduleChange,
): Promise<import('@/types/planAdaptation').ScheduleChange> {
  try {
    const { withExpectedDates, workoutIdsForChange } = await import('@/lib/scheduleChangeExpectation');
    const { data } = await supabase
      .from('planned_workouts')
      .select('id, scheduled_date')
      .eq('user_id', userId)
      .in('id', workoutIdsForChange(change));
    return withExpectedDates(
      change,
      (data ?? []).map((row) => ({ id: row.id as string, scheduledDate: row.scheduled_date as string })),
    );
  } catch {
    return change;
  }
}

/** The plan pack on the user's active program, or null when they have none. */
async function activeProgramPlanPack(userId: string): Promise<string | null> {
  const { data } = await supabase
    .from('training_programs')
    .select('metadata')
    .eq('user_id', userId)
    .eq('is_active', true)
    .maybeSingle();
  const metadata = (data?.metadata ?? null) as { planPack?: string } | null;
  return metadata?.planPack ?? null;
}

type PlannedRow = {
  id: string;
  user_id: string;
  template_id: string | null;
  training_phase_id: string | null;
  name: string;
  scheduled_date: string;
  scheduled_time: string | null;
  status: string;
  suggested_muscle_groups: string[] | null;
  ai_rationale: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

function mapPlanned(row: PlannedRow): PlannedWorkout {
  return {
    id: row.id,
    userId: row.user_id,
    templateId: row.template_id ?? undefined,
    trainingPhaseId: row.training_phase_id ?? undefined,
    name: row.name,
    scheduledDate: row.scheduled_date,
    scheduledTime: row.scheduled_time ?? undefined,
    status: row.status as PlannedWorkout['status'],
    suggestedMuscleGroups: row.suggested_muscle_groups ?? [],
    aiRationale: row.ai_rationale ?? undefined,
    metadata: (row.metadata ?? undefined) as PlannedWorkout['metadata'],
    createdAt: row.created_at,
  };
}

/** How far ahead a replaced workout is looked for: the cycle keeps two weeks on the calendar. */
const REPLACEMENT_SEARCH_DAYS = 21;

/**
 * `row` while it is still on the plan, otherwise the row now standing in for it, or null. See
 * {@link pickReplacementPlannedRow}.
 */
async function currentPlannedRow(
  row: PlannedRow,
  options?: { sameWorkoutOnly?: boolean },
): Promise<PlannedRow | null> {
  if (row.status !== 'cancelled') return row;
  const today = localDateString();
  const from = row.scheduled_date < today ? row.scheduled_date : today;
  const until = new Date(`${from}T12:00:00Z`);
  until.setUTCDate(until.getUTCDate() + REPLACEMENT_SEARCH_DAYS);
  const { data } = await supabase
    .from('planned_workouts')
    .select('*')
    .eq('user_id', row.user_id)
    .eq('status', 'planned')
    .gte('scheduled_date', from)
    .lte('scheduled_date', until.toISOString().slice(0, 10));
  return pickReplacementPlannedRow(
    row as ReplaceablePlannedRow,
    (data ?? []) as Array<PlannedRow & ReplaceablePlannedRow>,
    options,
  );
}

function mapProgramDashboard(raw: Record<string, unknown>): ProgramDashboard {
  const program = raw.program as Record<string, unknown>;
  const phase = raw.phase as Record<string, unknown> | null;

  return {
    program: {
      id: program.id as string,
      userId: program.user_id as string,
      name: program.name as string,
      description: program.description as string | undefined,
      durationWeeks: program.duration_weeks as number | undefined,
      isActive: program.is_active as boolean,
      metadata: (program.metadata as Record<string, unknown>) ?? undefined,
      createdAt: program.created_at as string,
    },
    phase: phase
      ? {
          id: phase.id as string,
          userId: phase.user_id as string,
          programId: phase.program_id as string | undefined,
          name: phase.name as string,
          phaseType: phase.phase_type as TrainingPhase['phaseType'],
          startDate: phase.start_date as string,
          endDate: phase.end_date as string | undefined,
          targetMuscleGroups: (phase.target_muscle_groups as string[]) ?? [],
          notes: phase.notes as string | undefined,
          metadata: (phase.metadata as Record<string, unknown>) ?? undefined,
          createdAt: phase.created_at as string,
        }
      : null,
    currentWeek: raw.currentWeek as number,
    completionPct: raw.completionPct as number,
    nextWorkout: raw.nextWorkout ? mapPlanned(raw.nextWorkout as PlannedRow) : null,
    upcomingWorkouts: ((raw.upcomingWorkouts as PlannedRow[]) ?? []).map(mapPlanned),
    totalPlanned: raw.totalPlanned as number,
    totalCompleted: raw.totalCompleted as number,
  };
}

export const trainingService: ITrainingService = {
  async getPrograms(userId) {
    try {
      const { data, error } = await supabase
        .from('training_programs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (error) return fail(error.message);

      return ok(
        (data ?? []).map(
          (row) =>
            ({
              id: row.id,
              userId: row.user_id,
              name: row.name,
              description: row.description ?? undefined,
              durationWeeks: row.duration_weeks ?? undefined,
              isActive: row.is_active ?? false,
              metadata: row.metadata ?? undefined,
              createdAt: row.created_at,
            }) satisfies TrainingProgram,
        ),
      );
    } catch (e) {
      return fromError(e);
    }
  },

  async getActivePhase(userId) {
    try {
      const { data: program } = await supabase
        .from('training_programs')
        .select('id')
        .eq('user_id', userId)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();

      if (!program) return ok(null);

      const today = new Date().toISOString().slice(0, 10);
      const { data, error } = await supabase
        .from('training_phases')
        .select('*')
        .eq('program_id', program.id)
        .lte('start_date', today)
        .order('start_date', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) return fail(error.message);
      if (!data) return ok(null);

      return ok({
        id: data.id,
        userId: data.user_id,
        programId: data.program_id ?? undefined,
        name: data.name,
        phaseType: data.phase_type,
        startDate: data.start_date,
        endDate: data.end_date ?? undefined,
        targetMuscleGroups: data.target_muscle_groups ?? [],
        notes: data.notes ?? undefined,
        metadata: data.metadata ?? undefined,
        createdAt: data.created_at,
      });
    } catch (e) {
      return fromError(e);
    }
  },

  async getTemplates(userId) {
    try {
      const { data, error } = await supabase
        .from('workout_templates')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (error) return fail(error.message);

      return ok(
        (data ?? []).map(
          (row) =>
            ({
              id: row.id,
              userId: row.user_id,
              name: row.name,
              description: row.description ?? undefined,
              muscleGroups: row.muscle_groups ?? [],
              estimatedDurationMinutes: row.estimated_duration_minutes ?? undefined,
              exercises: row.exercises ?? [],
              isSystem: row.is_system ?? false,
              createdAt: row.created_at,
            }) satisfies WorkoutTemplate,
        ),
      );
    } catch (e) {
      return fromError(e);
    }
  },

  /**
   * The next scheduled session strictly after `afterDate`.
   *
   * Deliberately does not go through `getPlannedWorkouts`, which runs its results through
   * `dedupePlannedWorkoutsByDate` and drops every date outside the current week. That is correct for
   * the weekly planner, but it means the next session is invisible on the last day of a week — so
   * "Up Next" would vanish every Sunday.
   */
  async getPlannedWorkoutById(userId: string, plannedWorkoutId: string) {
    try {
      const { data, error } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('user_id', userId)
        .eq('id', plannedWorkoutId)
        .maybeSingle();

      if (error) return fail(error.message);
      if (!data) return ok(null);
      return ok(mapPlanned(data as PlannedRow));
    } catch (e) {
      return fromError(e);
    }
  },

  async getNextPlannedWorkout(
    userId: string,
    afterDate: string,
  ): Promise<import('@/types/common').ServiceResult<PlannedWorkout | null>> {
    try {
      const { data, error } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('user_id', userId)
        .gt('scheduled_date', afterDate)
        .neq('status', 'cancelled')
        .order('scheduled_date', { ascending: true })
        .limit(1);

      if (error) return fail(error.message);
      const row = (data ?? [])[0];
      return ok(row ? mapPlanned(row as PlannedRow) : null);
    } catch (e) {
      return fromError(e);
    }
  },

  /**
   * Every row a date holds, in the state the database has them.
   *
   * Deliberately does not go through `getPlannedWorkouts`: that runs its rows through
   * `dedupePlannedWorkoutsByDate`, which ranks `planned` above every status a row reaches once it
   * has been trained. A day holding a stale duplicate alongside the row actually worked therefore
   * reports as untouched no matter what happened to it — started, paused or finished — because
   * the duplicate is the only row that survives. Reading the day directly is what sees the rest.
   */
  async getPlannedWorkoutsForDate(
    userId: string,
    date: string,
  ): Promise<import('@/types/common').ServiceResult<PlannedWorkout[]>> {
    try {
      const { data, error } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('user_id', userId)
        .eq('scheduled_date', date);

      if (error) return fail(error.message);
      return ok((data ?? []).map((row) => mapPlanned(row as PlannedRow)));
    } catch (e) {
      return fromError(e);
    }
  },

  async getPlannedWorkouts(userId, from, to, timeZone?: string | null): Promise<
    import('@/types/common').ServiceResult<PlannedWorkout[]>
  > {
    const fromSupabase = async (): Promise<import('@/types/common').ServiceResult<PlannedWorkout[]>> => {
      const { data, error } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('user_id', userId)
        .gte('scheduled_date', from)
        .lte('scheduled_date', to)
        .order('scheduled_date', { ascending: true });

      if (error) return fail(error.message);
      return ok(
        dedupePlannedWorkoutsByDate((data ?? []).map((row) => mapPlanned(row as PlannedRow)), new Date(), timeZone),
      );
    };

    const fromApi = async (): Promise<import('@/types/common').ServiceResult<PlannedWorkout[]>> => {
      const token = await getAccessToken();
      const remote = await withTimeout(
        apiClient.get<PlannedRow[]>(
          `/api/training/programs/planned?userId=${userId}&from=${from}&to=${to}${
            timeZone ? `&timeZone=${encodeURIComponent(timeZone)}` : ''
          }`,
          token,
        ),
        6_000,
        'planned workouts API',
      );
      return ok(dedupePlannedWorkoutsByDate((remote ?? []).map(mapPlanned), new Date(), timeZone));
    };

    const [apiResult, sbResult] = await Promise.allSettled([fromApi(), fromSupabase()]);

    const apiData =
      apiResult.status === 'fulfilled' && apiResult.value.success ? apiResult.value.data : null;
    let sbData =
      sbResult.status === 'fulfilled' && sbResult.value.success ? sbResult.value.data : null;

    // The API read tops up the cycle window before it answers, and the direct read was started at
    // the same moment, so on the first open of a day it usually came back first with yesterday's
    // projection. Once the server has finished, read the table again to see what it wrote.
    if (apiData) {
      const fresh = await fromSupabase().catch(() => null);
      if (fresh?.success) sbData = fresh.data;
    }

    // Prefer Supabase on device — reads land immediately after plan adaptations.
    if (sbData) return ok(sbData);
    if (apiData) return ok(apiData);

    if (apiResult.status === 'fulfilled' && !apiResult.value.success) return apiResult.value;
    if (sbResult.status === 'fulfilled' && !sbResult.value.success) return sbResult.value;

    return fail('Could not load planned workouts');
  },

  async suggestMuscleGroups(userId) {
    try {
      const token = await getAccessToken();
      const data = await api.suggestMuscleGroups(userId, token);
      return ok(data as SuggestedMuscleGroups);
    } catch (e) {
      return fromError(e);
    }
  },

  async assessRecovery(userId) {
    try {
      const token = await getAccessToken();
      const data = await api.assessRecovery(userId, token);
      return ok(data as RecoveryAssessment);
    } catch (e) {
      return fromError(e);
    }
  },

  async createPlannedWorkout(userId, workout) {
    try {
      const { data, error } = await supabase
        .from('planned_workouts')
        .insert({
          user_id: userId,
          template_id: workout.templateId,
          training_phase_id: workout.trainingPhaseId,
          name: workout.name,
          scheduled_date: workout.scheduledDate,
          scheduled_time: workout.scheduledTime,
          status: workout.status,
          suggested_muscle_groups: workout.suggestedMuscleGroups,
          ai_rationale: workout.aiRationale,
          metadata: workout.metadata ?? {},
        })
        .select('*')
        .single();

      if (error) return fail(error.message);
      return ok(mapPlanned(data as PlannedRow));
    } catch (e) {
      return fromError(e);
    }
  },

  async generateProgram(userId: string, payload: CreateProgramPayload) {
    try {
      const token = await getAccessToken();
      await apiClient.post('/api/training/programs/generate', { userId, ...payload }, token);
      return this.getDashboard(userId);
    } catch (e) {
      return fromError(e);
    }
  },

  async loadPersonalPlan(planId: 'aggressive_cut') {
    try {
      const token = await getAccessToken();
      const result = await api.loadPersonalPlan(planId, token);
      return ok(result);
    } catch (e) {
      return fromError(e);
    }
  },

  async forceRegenerateProgram(userId: string) {
    try {
      const token = await getAccessToken();
      const result = await api.regenerateProgram(userId, token, true);
      return ok({ regenerated: result.regenerated });
    } catch (e) {
      return fromError(e);
    }
  },

  async repairProgramFromHistory(userId: string) {
    try {
      const token = await getAccessToken();
      const result = await api.repairProgramFromHistory(userId, token);
      return ok({
        regenerated: result.regenerated,
        startDateRepaired: result.startDateRepaired === true,
      });
    } catch (e) {
      return fromError(e);
    }
  },

  async regenerateProgramIfNeeded(userId: string, timeZone?: string | null) {
    try {
      const now = Date.now();
      if (now - lastRegenCheckAt < REGEN_CHECK_COOLDOWN_MS) {
        return ok({ regenerated: false });
      }

      // Self-directed athletes log their own sessions — do not refill an empty week
      // with a coached plan behind their back.
      const { data: profileMeta } = await supabase
        .from('profiles')
        .select('metadata')
        .eq('id', userId)
        .maybeSingle();
      const coachProfile = (profileMeta?.metadata as {
        coachProfile?: { selfDirectedTraining?: boolean; planPack?: string };
      } | null)?.coachProfile;

      // Custom day-based cycles own their own scheduling — reconcile the cycle day and materialize
      // today's workout instead of running the calendar-week generator (which would clobber it).
      const { CUSTOM_CYCLE_PLAN_PACK } = await import('@/lib/programCycle');
      // The profile flag is a marker, not the program itself: any later write to coachProfile that
      // drops it would strand an imported cycle with nothing keeping its days on the calendar. The
      // active program is the source of truth, so fall back to it.
      const hasCycleProgram =
        coachProfile?.planPack === CUSTOM_CYCLE_PLAN_PACK ||
        (await activeProgramPlanPack(userId)) === CUSTOM_CYCLE_PLAN_PACK;
      if (hasCycleProgram) {
        lastRegenCheckAt = now;
        const ensured = await this.ensureProgramCycle(timeZone);
        return ok({ regenerated: ensured.success && ensured.data != null });
      }

      if (coachProfile?.selfDirectedTraining === true) {
        lastRegenCheckAt = now;
        return ok({ regenerated: false });
      }

      const { from, to } = await import('@/lib/weekPlan').then((m) => m.getWeekRange());
      const weekRes = await this.getPlannedWorkouts(userId, from, to);
      const weekPlans = weekRes.success ? weekRes.data : [];

      // Only rebuild when the week is empty. Background version/frequency regen was
      // hanging the API and leaving cancelled workouts — which broke Start Workout
      // and anything that waits on training/nutrition.
      if (weekPlans.length > 0) {
        lastRegenCheckAt = now;
        return ok({ regenerated: false });
      }

      lastRegenCheckAt = now;
      const token = await getAccessToken();
      const result = await withTimeout(
        api.regenerateProgram(userId, token, true),
        45_000,
        'rebuild workout week',
      );
      return ok({ regenerated: result.regenerated });
    } catch (e) {
      return fromError(e);
    }
  },

  async getDashboard(userId: string) {
    try {
      const token = await getAccessToken();
      const raw = await apiClient.get<Record<string, unknown> | null>(
        `/api/training/programs/dashboard?userId=${userId}`,
        token,
      );
      if (!raw) return ok(null);
      return ok(mapProgramDashboard(raw));
    } catch (e) {
      return fromError(e);
    }
  },

  // --- Custom day-based program cycle (Basic tier) ------------------------------------------

  async createProgramCycle(input: CycleProgramInput, timeZone?: string | null) {
    try {
      const token = await getAccessToken();
      return ok(await api.createProgramCycle({ ...input, timeZone }, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async updateProgramCycle(input: CycleProgramInput, timeZone?: string | null) {
    try {
      const token = await getAccessToken();
      return ok(await api.updateProgramCycle({ ...input, timeZone }, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async getProgramCycle(timeZone?: string | null) {
    try {
      const token = await getAccessToken();
      return ok(await api.getProgramCycle(timeZone, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async ensureProgramCycle(timeZone?: string | null) {
    try {
      const token = await getAccessToken();
      return ok(await api.ensureProgramCycle(timeZone, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async advanceProgramCycle(plannedWorkoutId: string | undefined, timeZone?: string | null) {
    try {
      const token = await getAccessToken();
      return ok(await api.advanceProgramCycle({ plannedWorkoutId, timeZone }, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async getPreviousExercisePerformance(names: string[]) {
    try {
      if (names.length === 0) return ok({} as Record<string, PreviousPerformance>);
      const token = await getAccessToken();
      return ok(await api.previousExercisePerformance(names, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async previewProgramImport(input: {
    kind: import('@/types/programImport').ProgramImportKind;
    pdfBase64?: string;
    text?: string;
    fileName?: string;
    today?: string;
  }) {
    try {
      const token = await getAccessToken();
      return ok(await api.previewProgramImport(input, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async commitProgramImport(input: {
    kind: import('@/types/programImport').ProgramImportKind;
    pdfBase64?: string;
    text?: string;
    fileName?: string;
    preview?: import('@/types/programImport').ProgramImportPreview;
    timeZone?: string | null;
    startDay?: number;
  }) {
    try {
      const token = await getAccessToken();
      return ok(await api.commitProgramImport(input, token));
    } catch (e) {
      return fromError(e);
    }
  },

  async adaptProgram(userId: string) {
    try {
      const token = await getAccessToken();
      await apiClient.post('/api/training/programs/adapt', { userId }, token);
      return this.getDashboard(userId);
    } catch (e) {
      return fromError(e);
    }
  },

  async rescheduleWorkout(plannedWorkoutId: string, scheduledDate: string) {
    try {
      const token = await getAccessToken();
      const row = await apiClient.request<PlannedRow>(`/api/training/programs/planned/${plannedWorkoutId}/reschedule`, {
        method: 'PATCH',
        body: { scheduledDate },
        token,
      });
      return ok(mapPlanned(row));
    } catch (e) {
      return fromError(e);
    }
  },

  async adaptScheduleChange(userId: string, change: import('@/types/planAdaptation').ScheduleChange) {
    try {
      const token = await getAccessToken();
      const stamped = await stampExpectedDates(userId, change);
      const result = await api.adaptScheduleChange({ userId, change: stamped }, token);
      return ok(result);
    } catch (e) {
      return fromError(e);
    }
  },

  async getCurrentPlannedWorkout(userId: string, plannedWorkoutId: string) {
    try {
      const { data, error } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('user_id', userId)
        .eq('id', plannedWorkoutId)
        .maybeSingle();
      if (error) return fail(error.message);
      if (!data) return ok(null);
      return ok(mapPlanned((await currentPlannedRow(data as PlannedRow)) ?? (data as PlannedRow)));
    } catch (e) {
      return fromError(e);
    }
  },

  /**
   * Writes only the exercise list, onto the row as the database holds it now. Writing back the
   * metadata the screen loaded instead dropped anything written since — a swap's `rescheduledAt`
   * among it, after which the next cycle refresh put the projected day back on that date.
   */
  async updatePlannedWorkoutExercises(
    plannedWorkoutId: string,
    exercises: import('@/types/workoutExecution').EditableWorkoutExercise[],
  ) {
    try {
      const { editableExercisesToTemplate } = await import('@/lib/workoutPlan');
      const { data: stored, error: readError } = await supabase
        .from('planned_workouts')
        .select('*')
        .eq('id', plannedWorkoutId)
        .maybeSingle();
      if (readError) return fail(readError.message);
      const target = stored ? await currentPlannedRow(stored as PlannedRow, { sameWorkoutOnly: true }) : null;
      if (!target || target.status === 'cancelled') {
        return fail('This workout was replaced when your plan updated. Go back to your weekly plan and open the day again.');
      }

      const metadata = {
        ...(target.metadata ?? {}),
        exercises: editableExercisesToTemplate(exercises),
      };

      const { data, error } = await supabase
        .from('planned_workouts')
        .update({ metadata })
        .eq('id', target.id)
        .neq('status', 'cancelled')
        .select('*')
        .maybeSingle();

      if (error) return fail(error.message);
      if (!data) {
        return fail('This workout was replaced when your plan updated. Go back to your weekly plan and open the day again.');
      }
      return ok(mapPlanned(data as PlannedRow));
    } catch (e) {
      return fromError(e);
    }
  },
};

export type TrainingService = typeof trainingService & {
  generateProgram(userId: string, payload: CreateProgramPayload): Promise<import('@/types/common').ServiceResult<ProgramDashboard | null>>;
  getDashboard(userId: string): Promise<import('@/types/common').ServiceResult<ProgramDashboard | null>>;
  adaptProgram(userId: string): Promise<import('@/types/common').ServiceResult<ProgramDashboard | null>>;
  rescheduleWorkout(plannedWorkoutId: string, scheduledDate: string): Promise<import('@/types/common').ServiceResult<PlannedWorkout>>;
  adaptScheduleChange(
    userId: string,
    change: import('@/types/planAdaptation').ScheduleChange,
  ): Promise<import('@/types/common').ServiceResult<import('@/types/planAdaptation').PlanAdaptationResult>>;
};
