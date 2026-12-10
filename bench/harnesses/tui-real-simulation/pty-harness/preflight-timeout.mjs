const PREFLIGHT_SHUTDOWN_GRACE_MS = 45_000;

export function preflightTimeoutArgs(taskTimeout) {
  return taskTimeout === undefined ? [] : ["--timeout", String(taskTimeout)];
}

export function cycleTaskTimeoutArgs(taskTimeout) {
  if (taskTimeout === undefined) return [];
  return taskTimeout <= 0
    ? ["--no-timeout"]
    : ["--task-timeout", String(taskTimeout)];
}

export function preflightOuterTimeoutMs(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs + PREFLIGHT_SHUTDOWN_GRACE_MS
    : undefined;
}
