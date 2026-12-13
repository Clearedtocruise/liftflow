import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { ErrorStateCard } from '@/components/layout/StateCard';
import { ScreenContainer } from '@/components/layout/ScreenContainer';
import { WorkoutEditScreen } from '@/components/workout/execution/WorkoutEditScreen';
import { LiftFlowColors } from '@/constants/theme';
import { useAuth } from '@/hooks/useAuth';
import { trainingService } from '@/services/trainingService';
import { useWorkoutPlanDraft } from '@/state/workout/WorkoutPlanDraftContext';

/**
 * Opened two ways. From the workout day page it edits whatever the draft already holds. From Home
 * it arrives with `id` (and `from=home`) and no day page behind it, so the workout has to be loaded
 * into the draft here, and leaving has to land back on Home rather than on the Workout tab.
 */
export default function WorkoutEditRoute() {
  const { id, from } = useLocalSearchParams<{ id?: string; from?: string }>();
  const { user } = useAuth();
  const {
    plannedWorkout,
    exercises,
    isDirty,
    setPlannedWorkout,
    setExercises,
    markSaved,
    discardEdits,
  } = useWorkoutPlanDraft();
  const cameFromHome = from === 'home';

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [loadError, setLoadError] = useState<string | null>(null);

  const draftWorkoutIdRef = useRef<string | undefined>(undefined);
  draftWorkoutIdRef.current = plannedWorkout?.id;

  const loadWorkout = useCallback(async () => {
    if (!id) {
      setLoading(false);
      return;
    }
    // Already the workout being edited (the day page loaded it): keep its unsaved edits.
    if (draftWorkoutIdRef.current === id) {
      setLoading(false);
      return;
    }
    if (!user?.id) return;

    setLoading(true);
    setLoadError(null);
    const result = await trainingService.getCurrentPlannedWorkout(user.id, id);
    if (!result.success) {
      setLoadError(result.error);
      setLoading(false);
      return;
    }
    if (!result.data || result.data.status === 'cancelled') {
      setLoadError('This workout may have been replaced when your plan updated, or removed from your week.');
      setLoading(false);
      return;
    }
    setPlannedWorkout(result.data);
    setLoading(false);
  }, [id, user?.id, setPlannedWorkout]);

  useEffect(() => {
    void loadWorkout();
  }, [loadWorkout]);

  const leave = useCallback(() => {
    if (!cameFromHome) {
      router.back();
      return;
    }
    // Home reached this screen across tabs, so a plain back would leave the edit screen parked in
    // the Workout tab's stack. Clear it first, then return to Home.
    if (router.canDismiss()) router.dismissAll();
    else router.replace('/(tabs)/workout');
    router.navigate('/(tabs)/dashboard');
  }, [cameFromHome]);

  const handleDone = useCallback(async () => {
    // Done used to be `router.back()` and nothing else, so add, remove, reorder and rest changes
    // lived only in memory and were lost on the next plan reload.
    if (!plannedWorkout) {
      leave();
      return;
    }
    if (!isDirty) {
      leave();
      return;
    }

    setSaving(true);
    setSaveError(null);
    try {
      const result = await trainingService.updatePlannedWorkoutExercises(
        plannedWorkout.id,
        exercises,
      );
      if (!result.success) {
        setSaveError(result.error);
        return;
      }
      markSaved(result.data);
      leave();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Could not save your changes.');
    } finally {
      setSaving(false);
    }
  }, [plannedWorkout, exercises, isDirty, markSaved, leave]);

  const handleDiscard = useCallback(() => {
    discardEdits();
    setSaveError(null);
    leave();
  }, [discardEdits, leave]);

  if (loading) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={LiftFlowColors.accent} />
      </View>
    );
  }

  if (loadError) {
    return (
      <ScreenContainer contentContainerStyle={styles.centeredContent}>
        <ErrorStateCard
          title="Could not load workout"
          message={loadError}
          onRetry={() => void loadWorkout()}
          onBack={leave}
          backLabel={cameFromHome ? 'Back to Home' : 'Back'}
        />
      </ScreenContainer>
    );
  }

  return (
    <WorkoutEditScreen
      workoutName={plannedWorkout?.name ?? 'Workout'}
      exercises={exercises}
      userId={user?.id}
      goal={user?.fitnessGoals?.[0]}
      programType={user?.metadata?.coachActivation?.programType}
      availableEquipment={user?.availableEquipment}
      unsavedChanges={isDirty}
      saving={saving}
      saveError={saveError}
      onChange={setExercises}
      onDone={handleDone}
      onDiscard={handleDiscard}
      onBack={leave}
    />
  );
}

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: LiftFlowColors.background,
  },
  centeredContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
});
