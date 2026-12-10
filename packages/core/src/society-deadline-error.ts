// Internal identity keeps the shared deadline distinct from caller cancellation,
// including caller errors whose messages happen to describe a deadline.
const deadlineErrors = new WeakSet<Error>();

export function createSocietyDeadlineError(maxWallClockMs: number): Error {
  const error = new Error(`maxWallClockMs:${maxWallClockMs}`);
  deadlineErrors.add(error);
  return error;
}

export function isSocietyDeadlineError(error: unknown): error is Error {
  return error instanceof Error && deadlineErrors.has(error);
}

// Cancellation normalization already creates an AbortError wrapper. Preserve
// only provenance on that wrapper, leaving both errors' existing names intact.
export function inheritSocietyDeadlineIdentity(source: unknown, target: Error): void {
  if (isSocietyDeadlineError(source)) deadlineErrors.add(target);
}
