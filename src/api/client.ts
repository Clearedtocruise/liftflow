/**
 * Centralized API client for ONE MORE backend.
 * All server-side AI, parsing, analytics, and export operations route through here.
 */

import { API_BASE_URL } from '@/constants/api';
import { retryTransient } from '@/lib/networkErrors';

const API_BASE = API_BASE_URL;

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string;
  /** Give up and say so after this long. Without it a stalled request waits on the OS default. */
  timeoutMs?: number;
  /**
   * Retries after a dropped connection (never after an HTTP error). Reads default to one; writes
   * default to none and must opt in, because repeating one the server already applied is only safe
   * when the endpoint is idempotent.
   */
  retries?: number;
};

/**
 * Carries the HTTP status and the backend's error code alongside the message.
 *
 * Throwing a bare Error discarded both, so callers could not tell a refusal that retrying will
 * never fix (403 PRO_REQUIRED) from a transient failure that it will — which is how the coach
 * card ended up offering "Retry coach" against a paywall.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  /** Seconds until the caller may retry, from the server's Retry-After on a 429. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * A throttled caller that cannot see how long the wall lasts just taps again, and every extra
 * tap spends another slot. Read the wait off the response so the UI can say when to try again.
 */
function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers?.get?.('retry-after');
  if (!header) return undefined;
  const seconds = Number(header.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

async function throwApiError(response: Response): Promise<never> {
  const error = await response.json().catch(() => ({ message: response.statusText }));
  throw new ApiError(
    error.message ?? `API error ${response.status}`,
    response.status,
    error.code,
    retryAfterSeconds(response),
  );
}

/** True when the request failed because the account lacks Pro — retrying cannot help. */
export function isEntitlementError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 403 || error.code === 'PRO_REQUIRED';
  }
  return false;
}

const WAKE_TIMEOUT_MS = 20_000;

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { method = 'GET', retries = method === 'GET' ? 1 : 0 } = options;
    return retryTransient(() => this.requestOnce<T>(path, options), {
      retries,
      beforeRetry: () => this.wake(),
    });
  }

  /** The host sleeps when idle; a throwaway read gets it up before the real request is repeated. */
  private async wake(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WAKE_TIMEOUT_MS);
    try {
      await fetch(`${this.baseUrl}/health`, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestOnce<T>(path: string, options: RequestOptions): Promise<T> {
    const { method = 'GET', body, token, timeoutMs } = options;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const controller = timeoutMs ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      });

      if (!response.ok) {
        await throwApiError(response);
      }

      return (await response.json()) as T;
    } catch (error) {
      if (controller?.signal.aborted) {
        throw new ApiError(
          'The server took too long to answer. It may be waking up — try again in a moment.',
          0,
          'TIMEOUT',
        );
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get<T>(path: string, token?: string) {
    return this.request<T>(path, { token });
  }

  post<T>(path: string, body: unknown, token?: string, timeoutMs?: number, retries?: number) {
    return this.request<T>(path, { method: 'POST', body, token, timeoutMs, retries });
  }

  put<T>(path: string, body: unknown, token?: string) {
    return this.request<T>(path, { method: 'PUT', body, token });
  }

  delete<T>(path: string, token?: string) {
    return this.request<T>(path, { method: 'DELETE', token });
  }

  /**
   * Raw-body upload for recorded audio. Deliberately not routed through `request`: that helper
   * pins Content-Type to application/json and JSON.stringifies the body, either of which would
   * corrupt binary audio.
   */
  async postBinary<T>(path: string, body: Uint8Array, contentType: string, token?: string): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: body as unknown as BodyInit,
    });

    if (!response.ok) {
      await throwApiError(response);
    }

    return response.json() as Promise<T>;
  }
}

export const apiClient = new ApiClient(API_BASE);

/**
 * The server reads a plan inside about a minute, and a sleeping free-tier server can take that long
 * again just to wake. Beyond this the import is not coming back, and saying so beats a spinner.
 */
/**
 * A move or swap that carries the dates it expects to find is safe to repeat: the server recognises
 * a plan that already matches the result as applied instead of swapping it back. Skip and the
 * conversions are not, since a second run would find the workout already changed.
 */
function isRepeatSafeScheduleChange(change: import('@/types/planAdaptation').ScheduleChange): boolean {
  if (change.type === 'move') return change.expectedFromDate != null;
  if (change.type === 'swap') return change.expectedDateA != null && change.expectedDateB != null;
  return false;
}

const CYCLE_REQUEST_TIMEOUT_MS = 45_000;
const PLAN_ADAPT_TIMEOUT_MS = 30_000;
const IMPORT_PREVIEW_TIMEOUT_MS = 120_000;
const IMPORT_COMMIT_TIMEOUT_MS = 90_000;

/** Typed API endpoints — mirrors backend/src/routes/ */
export const api = {
  health: () => apiClient.get<{ status: string }>('/health'),

  // Voice & AI
  parseVoice: (body: import('@/types').ParseVoiceRequest, token?: string) =>
    apiClient.post<import('@/types').ParseVoiceResponse>('/api/voice/parse', body, token),
  transcribeVoice: (audio: Uint8Array, contentType: string, token?: string) =>
    apiClient.postBinary<{ transcript: string }>('/api/voice/transcribe', audio, contentType, token),
  askCoach: (body: import('@/types').CoachingRequest & { userId: string }, token?: string) =>
    apiClient.post<import('@/types').AICoachingSession>('/api/ai/coach', body, token),
  getRecommendations: (userId: string, token?: string) =>
    apiClient.get<import('@/types').AIRecommendation[]>(`/api/ai/recommendations?userId=${userId}`, token),
  suggestProgression: (exerciseId: string, token?: string) =>
    apiClient.get<import('@/types').ProgressionSuggestion>(`/api/ai/progression/${exerciseId}`, token),

  // Analytics
  getDashboard: (token?: string) =>
    apiClient.get<import('@/types').DashboardSummary>('/api/analytics/dashboard', token),
  generateSnapshot: (date: string, token?: string) =>
    apiClient.post<import('@/types').AnalyticsSnapshot>('/api/analytics/snapshots', { date }, token),

  // Export
  exportDocument: (body: import('@/types').ExportRequest & { userId: string }, token?: string) =>
    apiClient.post<import('@/types').ExportedDocument>('/api/export', body, token),
  createShareLink: (body: import('@/types').ShareRequest, token?: string) =>
    apiClient.post<import('@/types').ShareLink>('/api/export/share', body, token),
  generatePdf: (body: import('@/types').ExportRequest & { userId: string }, token?: string) =>
    apiClient.post<import('@/types').ExportedDocument>('/api/export/pdf', body, token),

  // Training
  suggestMuscleGroups: (userId: string, token?: string) =>
    apiClient.get<import('@/types').SuggestedMuscleGroups>(`/api/training/suggest-muscles?userId=${userId}`, token),
  assessRecovery: (userId: string, token?: string) =>
    apiClient.get<import('@/types').RecoveryAssessment>(`/api/training/recovery?userId=${userId}`, token),
  submitRecoveryCheckIn: (
    body: {
      userId: string;
      sleepHours?: number;
      sleepQuality?: number;
      energyLevel?: number;
      stressLevel?: number;
      sorenessLevel?: number;
    },
    token?: string,
  ) => apiClient.post<import('@/types/coaching').DailyRecoveryCheckIn>('/api/training/recovery/check-in', body, token),
  getRecoveryToday: (userId: string, token?: string) =>
    apiClient.get<Record<string, unknown> | null>(`/api/training/recovery/today?userId=${userId}`, token),
  getRecoveryTrend: (userId: string, token?: string) =>
    apiClient.get<import('@/types/coaching').RecoveryTrendPoint[]>(`/api/training/recovery/trend?userId=${userId}`, token),
  getRecoveryIntelligence: (userId: string, token?: string) =>
    apiClient.get<import('@/types/recoveryIntelligence').RecoveryIntelligenceReport>(
      `/api/training/recovery/intelligence?userId=${userId}`,
      token,
    ),
  getNutritionIntelligence: (userId: string, token?: string) =>
    apiClient.get<import('@/types/nutritionIntelligence').NutritionIntelligenceReport>(
      `/api/nutrition/intelligence?userId=${userId}`,
      token,
    ),
  getDailyWorkoutRecommendations: (userId: string, token?: string) =>
    apiClient.get<import('@/types/workoutRecommendation').WorkoutRecommendationReport>(
      `/api/training/recommendations/daily?userId=${userId}`,
      token,
    ),
  submitWeeklyCheckIn: (
    body: {
      userId: string;
      weightKg?: number;
      waistCm?: number;
      compliancePct?: number;
      energyScore?: number;
      sleepScore?: number;
    },
    token?: string,
  ) => apiClient.post<import('@/types/coaching').WeeklyCoachCheckIn>('/api/training/weekly-check-in', body, token),
  getWeeklyCheckInTrend: (userId: string, token?: string) =>
    apiClient.get<import('@/types/coaching').WeeklyCoachCheckIn[]>(
      `/api/training/weekly-check-in/trend?userId=${userId}`,
      token,
    ),
  getLimitations: (userId: string, token?: string) =>
    apiClient.get<import('@/types/coaching').TrainingLimitation[]>(
      `/api/training/limitations?userId=${userId}`,
      token,
    ),
  createLimitation: (body: Record<string, unknown>, token?: string) =>
    apiClient.post<import('@/types/coaching').TrainingLimitation>('/api/training/limitations', body, token),
  getAdaptiveMacroTargets: (userId: string, token?: string) =>
    apiClient.post<import('@/types/coaching').AdaptiveMacroTargets>(
      '/api/nutrition/adaptive-targets',
      { userId },
      token,
    ),
  /** Recompute and save macro targets from the user's current training goal. */
  recalculateNutritionGoals: (userId: string, token?: string) =>
    apiClient.post<{
      calories: number;
      proteinG: number;
      carbsG: number;
      fatG: number;
      goal: string;
      changed: boolean;
    }>('/api/nutrition/goals/recalculate', { userId }, token),
  generateDailyMealPlan: (
    body: { userId: string; date?: string; dietaryStyle?: string },
    token?: string,
  ) => apiClient.post<import('@/types/coaching').DailyMealPlan>('/api/nutrition/daily-plan', body, token),
  syncNutritionDates: (body: { userId: string; dates: string[] }, token?: string) =>
    apiClient.post<{ synced: number }>('/api/nutrition/sync-dates', body, token),

  generateProgram: (body: import('@/types').CreateProgramPayload & { userId: string }, token?: string) =>
    apiClient.post<{ program: Record<string, unknown>; plannedCount: number }>(
      '/api/training/programs/generate',
      body,
      token,
    ),
  loadPersonalPlan: (planId: 'aggressive_cut', token?: string) =>
    apiClient.post<{
      planId: string;
      programId: string;
      weekStart: string;
      plannedWorkouts: number;
      mealsInserted: number;
      mealsCleared: number;
    }>('/api/training/programs/load-personal-plan', { planId }, token),
  activateCoach: (userId: string, token?: string) =>
    apiClient.post<import('@/types/coachActivation').CoachActivationResult>(
      '/api/training/coach/activate',
      { userId },
      token,
    ),
  postWorkoutCoach: (userId: string, sessionId: string, token?: string) =>
    apiClient.post<import('@/types/coachActivation').PostWorkoutCoachSummary>(
      '/api/training/coach/post-workout',
      { userId, sessionId },
      token,
    ),
  getProgramDashboard: (userId: string, token?: string) =>
    apiClient.get<Record<string, unknown> | null>(`/api/training/programs/dashboard?userId=${userId}`, token),
  regenerateProgram: (userId: string, token?: string, force?: boolean) =>
    apiClient.post<{ regenerated: boolean; plannedCount?: number; reason?: string }>(
      '/api/training/programs/regenerate',
      { userId, force: force === true },
      token,
    ),
  adaptProgram: (userId: string, token?: string) =>
    apiClient.post<{ adapted: boolean; changes: string[] }>('/api/training/programs/adapt', { userId }, token),
  getPlannedWorkoutsRange: (userId: string, from: string, to: string, token?: string) =>
    apiClient.get<Record<string, unknown>[]>(
      `/api/training/programs/planned?userId=${userId}&from=${from}&to=${to}`,
      token,
    ),
  reschedulePlannedWorkout: (id: string, scheduledDate: string, token?: string) =>
    apiClient.request<Record<string, unknown>>(`/api/training/programs/planned/${id}/reschedule`, {
      method: 'PATCH',
      body: { scheduledDate },
      token,
    }),
  adaptScheduleChange: (
    body: { userId: string; change: import('@/types/planAdaptation').ScheduleChange },
    token?: string,
  ) =>
    apiClient.post<import('@/types/planAdaptation').PlanAdaptationResult>(
      '/api/training/plan/adapt',
      body,
      token,
      PLAN_ADAPT_TIMEOUT_MS,
      isRepeatSafeScheduleChange(body.change) ? 1 : 0,
    ),

  // Custom day-based program cycle (Basic tier)
  createProgramCycle: (
    body: import('@/types/programCycle').CycleProgramInput & { timeZone?: string | null },
    token?: string,
  ) => apiClient.post<import('@/types/programCycle').CycleStatus>('/api/training/programs/cycle', body, token),
  getProgramCycle: (timeZone: string | null | undefined, token?: string) =>
    apiClient.get<import('@/types/programCycle').CycleStatus | null>(
      `/api/training/programs/cycle${timeZone ? `?timeZone=${encodeURIComponent(timeZone)}` : ''}`,
      token,
    ),
  updateProgramCycle: (
    body: import('@/types/programCycle').CycleProgramInput & { timeZone?: string | null },
    token?: string,
  ) =>
    apiClient.request<import('@/types/programCycle').CycleStatus>('/api/training/programs/cycle', {
      method: 'PUT',
      body,
      token,
    }),
  ensureProgramCycle: (timeZone: string | null | undefined, token?: string) =>
    apiClient.post<import('@/types/programCycle').CycleStatus | null>('/api/training/programs/cycle/ensure',
      { timeZone },
      token,
      CYCLE_REQUEST_TIMEOUT_MS,
      1,
    ),
  advanceProgramCycle: (
    body: { plannedWorkoutId?: string; timeZone?: string | null },
    token?: string,
  ) =>
    // Idempotent on the server (the finished row always resolves to the same next day), so a
    // dropped connection is safe to repeat. This request is the only thing that moves the pointer.
    apiClient.post<import('@/types/programCycle').CycleStatus | null>(
      '/api/training/programs/cycle/advance',
      body,
      token,
      CYCLE_REQUEST_TIMEOUT_MS,
      2,
    ),
  previousExercisePerformance: (names: string[], token?: string) =>
    apiClient.post<Record<string, import('@/types/programCycle').PreviousPerformance>>(
      '/api/training/programs/previous-performance',
      { names },
      token,
    ),

  /** Parse a PDF or pasted program text into a preview (Basic). */
  previewProgramImport: (
    body: {
      kind: import('@/types/programImport').ProgramImportKind;
      pdfBase64?: string;
      text?: string;
      fileName?: string;
      /** The lifter's local date, so a plan with its own calendar can say which day today is. */
      today?: string;
    },
    token?: string,
  ) =>
    apiClient.post<import('@/types/programImport').ProgramImportPreview>(
      '/api/training/programs/import-pdf/preview',
      body,
      token,
      IMPORT_PREVIEW_TIMEOUT_MS,
    ),

  /** Commit a parsed workout cycle and/or nutrition plan (Basic). */
  commitProgramImport: (
    body: {
      kind: import('@/types/programImport').ProgramImportKind;
      pdfBase64?: string;
      text?: string;
      fileName?: string;
      preview?: import('@/types/programImport').ProgramImportPreview;
      timeZone?: string | null;
      /** Which cycle day today is. */
      startDay?: number;
    },
    token?: string,
  ) =>
    apiClient.post<import('@/types/programImport').ProgramImportCommitResult>(
      '/api/training/programs/import-pdf/commit',
      body,
      token,
      IMPORT_COMMIT_TIMEOUT_MS,
    ),

  postSmartProgression: (
    body: {
      userId: string;
      exerciseId: string;
      sessionId?: string;
      currentSessionSets?: import('@/types/progression').ProgressionSetRecord[];
    },
    token?: string,
  ) =>
    apiClient.post<import('@/types/progression').SmartProgressionRecommendation>(
      '/api/training/progression/smart',
      body,
      token,
    ),

  // Nutrition
  generateMealPlan: (
    body: {
      userId: string;
      dietaryStyle?: string;
      dietaryRestrictions?: string[];
      foodPreferences?: string[];
    },
    token?: string,
  ) => apiClient.post<import('@/types').MealPlan>('/api/nutrition/meal-plan/generate', body, token),

  // Integrations
  syncHealthKit: (token?: string) =>
    apiClient.post<{ synced: number }>('/api/integrations/healthkit/sync', {}, token),

  // Apple Watch workout assistant
  watchSupportedExercises: () => apiClient.get<{ exercises: string[] }>('/api/watch/supported-exercises'),
  watchProcessMotion: (
    body: {
      exerciseName: string;
      samples: { recordedAt: number; accelerometer: { x: number; y: number; z: number }; gyroscope?: { x: number; y: number; z: number } }[];
    },
    token?: string,
  ) => apiClient.post<{ detectedReps: number; confidence: number; needsConfirmation: boolean; spokenPrompt?: string }>(
    '/api/watch/motion',
    body,
    token,
  ),
  watchVoiceCommand: (
    body: {
      transcript: string;
      exerciseId?: string;
      exerciseName?: string;
      currentRep?: number;
      targetReps?: number;
      targetSets?: number;
      setNumber?: number;
    },
    token?: string,
  ) => apiClient.post<{ spokenResponse: string; repCount?: number }>('/api/watch/voice', body, token),
} as const;
