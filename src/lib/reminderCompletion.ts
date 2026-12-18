import { localDateString } from '@/lib/localDate';

/**
 * Whether any of the given finish times fall on `date` in the lifter's own zone.
 *
 * The reminder used to compare in the device zone while the rest of the app counted days in the
 * profile zone, so the two could disagree about whether today's workout was done.
 */
export function anyEndedOnLocalDate(
  endedAt: readonly (string | null | undefined)[],
  date: string,
  timeZone?: string | null,
): boolean {
  return endedAt.some((iso) => {
    if (!iso) return false;
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return false;
    return localDateString(parsed, timeZone) === date;
  });
}
