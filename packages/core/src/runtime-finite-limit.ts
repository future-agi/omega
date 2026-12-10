/** Validate a configured numeric limit before its caller applies the existing floor and clamp. */
export function finiteRuntimeLimit(value: unknown, option: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
  throw new RangeError(`${option} must be a finite number, got ${shown}.`);
}
