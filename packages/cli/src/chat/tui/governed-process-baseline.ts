/** Constant-size, conservative replacement for an unobservable command's process-table baseline. */
export interface CompactedGovernedProcessBaseline {
  readonly linuxStartTicks: number;
  readonly psStartMs: number;
  readonly unrecognized: boolean;
}

function birth(
  lifetime: string,
): { kind: "linuxStartTicks" | "psStartMs"; value: number } | undefined {
  if (/^linux:\d+$/u.test(lifetime)) {
    const value = Number(lifetime.slice(6));
    return Number.isSafeInteger(value)
      ? { kind: "linuxStartTicks", value }
      : undefined;
  }
  if (lifetime.startsWith("ps:")) {
    const value = Date.parse(lifetime.slice(3));
    return Number.isFinite(value) ? { kind: "psStartMs", value } : undefined;
  }
  return undefined;
}

/**
 * Every baseline process was born at or before its format's maximum. Keeping those maxima drops
 * the O(host processes) map without ever treating a baseline lifetime as a newly owned process.
 * This is conservative: unseen processes born in the same clock tick are not authorized by it.
 * Already observed descendants retain their exact pid/lifetime proof separately.
 */
export function compactGovernedProcessBaseline(
  lifetimes: ReadonlyMap<number, string>,
): CompactedGovernedProcessBaseline {
  let linuxStartTicks = -Infinity;
  let psStartMs = -Infinity;
  let unrecognized = false;
  for (const lifetime of lifetimes.values()) {
    const parsed = birth(lifetime);
    if (parsed === undefined) {
      unrecognized = true;
    } else if (parsed.kind === "linuxStartTicks") {
      linuxStartTicks = Math.max(linuxStartTicks, parsed.value);
    } else {
      psStartMs = Math.max(psStartMs, parsed.value);
    }
  }
  return { linuxStartTicks, psStartMs, unrecognized };
}

/** Unknown metadata fails closed; provenance and group revalidation are still required by callers. */
export function isAfterCompactedGovernedProcessBaseline(
  baseline: CompactedGovernedProcessBaseline,
  lifetime: string | undefined,
): boolean {
  if (baseline.unrecognized || lifetime === undefined) return false;
  const parsed = birth(lifetime);
  return parsed !== undefined && parsed.value > baseline[parsed.kind];
}
