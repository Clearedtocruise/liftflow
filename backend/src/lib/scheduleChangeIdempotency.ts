/**
 * Recognising a move or swap the server has already applied.
 *
 * The app repeats a request whose answer was lost, and a swap is its own inverse: applied twice it
 * puts both days back. The client therefore sends the dates it saw before the change, and a plan
 * that already holds the result is acknowledged instead of changed again.
 */

export function moveAlreadyApplied(input: {
  currentDate: string;
  toDate: string;
  expectedFromDate?: string | null;
}): boolean {
  const { currentDate, toDate, expectedFromDate } = input;
  if (!expectedFromDate || expectedFromDate === toDate) return false;
  return currentDate === toDate;
}

export function swapAlreadyApplied(input: {
  currentDateA: string;
  currentDateB: string;
  expectedDateA?: string | null;
  expectedDateB?: string | null;
}): boolean {
  const { currentDateA, currentDateB, expectedDateA, expectedDateB } = input;
  if (!expectedDateA || !expectedDateB || expectedDateA === expectedDateB) return false;
  return currentDateA === expectedDateB && currentDateB === expectedDateA;
}
