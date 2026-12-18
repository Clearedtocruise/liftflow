/**
 * Telling a dropped connection from a refusal.
 *
 * The API runs on a free-tier host that sleeps when idle, so the first request after a quiet spell
 * often lands on a connection the server has already closed. How that surfaces depends on the
 * fetch behind it: React Native's own throws `TypeError: Network request failed`, while Expo's
 * (the global `fetch` from SDK 57 on) throws `fetch failed: <native error>`, e.g.
 * "The network connection was lost". Both mean the request may never have reached the server, and
 * neither is something the user can act on.
 */

const TRANSIENT_PATTERNS = [
  /network request failed/i,
  /network connection was lost/i,
  /fetch failed/i,
  /could not connect to the server/i,
  /connection (?:was )?(?:reset|closed|refused|aborted)/i,
  /the internet connection appears to be offline/i,
  /not connected to the internet/i,
  /timed? ?out/i,
  /load failed/i,
  /socket hang up/i,
  /econnreset/i,
];

export function isTransientNetworkError(error: unknown): boolean {
  if (error == null) return false;
  // An HTTP response means the server answered; retrying a 4xx/5xx is the caller's decision.
  if (typeof error === 'object' && 'status' in error && Number((error as { status: unknown }).status) > 0) {
    return false;
  }
  if (typeof error === 'object' && 'code' in error && (error as { code: unknown }).code === 'TIMEOUT') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(message));
}

export type RetryOptions = {
  /** Retries after the first attempt. */
  retries: number;
  /** Delay before retry n (1-based). */
  delayMs?: (attempt: number) => number;
  /** Runs before each retry, e.g. to wake a sleeping server. Failures are ignored. */
  beforeRetry?: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function retryTransient<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? ((attempt) => 600 * 2 ** (attempt - 1));
  let attempt = 0;
  for (;;) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= options.retries || !isTransientNetworkError(error)) throw error;
      attempt += 1;
      await sleep(delayMs(attempt));
      if (options.beforeRetry) {
        try {
          await options.beforeRetry();
        } catch {
          // The wake-up is best effort; the retry itself reports the real outcome.
        }
      }
    }
  }
}
