/**
 * Caps for chat orchestration scripts. An operator env value sets a cap's ceiling (and its default); tool input can
 * only lower a cap, and a value above the ceiling is clamped to it. An env value that is not an integer in range
 * throws a RangeError naming the variable. maxConcurrency parses through the shared fan-out contract.
 *
 * The same module holds the OS limits of the confined child, its wall-clock bound and the off switch; none of them
 * is configurable from tool input or the environment, except that the off switch can turn scripts off.
 */
import { OMEGA_FAN_OUT_MAX_CONCURRENCY, resolveFanOutConcurrency } from "@omega/core";

export const ORCHESTRATION_SCRIPT_DEFAULTS = Object.freeze({ maxConcurrency: 4, maxAgents: 100, maxItems: 256, stepTimeoutMs: 1000 } as const);

export const ORCHESTRATION_SCRIPT_MAXIMA = Object.freeze({
  maxConcurrency: OMEGA_FAN_OUT_MAX_CONCURRENCY as 32,
  maxAgents: 1000,
  maxItems: 4096,
  stepTimeoutMs: 5000
} as const);

/** The env variable that sets each configurable cap's ceiling. */
export const ORCHESTRATION_SCRIPT_ENV = Object.freeze({
  maxConcurrency: "OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY",
  maxAgents: "OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS",
  maxItems: "OMEGA_ORCHESTRATION_SCRIPT_MAX_ITEMS"
} as const);

/** Fixed slice-1 bounds; not configurable. */
export const ORCHESTRATION_SCRIPT_BOUNDS = Object.freeze({
  scriptBytes: 64 * 1024,
  argsBytes: 64 * 1024,
  promptBytes: 32 * 1024,
  keyChars: 256,
  labelChars: 256,
  resultTextBytes: 16 * 1024,
  finalValueBytes: 256 * 1024,
  logLines: 1000,
  logLineChars: 2048,
  minStepTimeoutMs: 100,
  messageTimeoutMs: 10_000,
  engineCpuMs: 120_000,
  maxWaitMs: 600_000,
  lineBytes: 1024 * 1024
} as const);

/**
 * OS limits on the confined child of one run, applied by its launcher (see orchestration-script-launcher.ts).
 *
 * - `cpuSeconds`: RLIMIT_CPU of the child, 60 s of CPU time per run.
 * - `addressSpaceBytes`: RLIMIT_AS of the child, 512 MiB, which bounds off-heap allocations as well as the heap.
 * - `openFiles`: RLIMIT_NOFILE of the child, 32 descriptors.
 * - `processes`: the task cap (RLIMIT_NPROC in a fresh user namespace, or the container's pids limit), 8 tasks. Node
 *   starts 6 tasks (its main thread, 4 V8 platform workers and the delayed-task scheduler) and each timed vm
 *   evaluation starts a watchdog thread. A joined watchdog thread can still count against the cap for a moment, so
 *   back-to-back evaluations need one more: with 7 the child aborted at a watchdog start in 3 of 22 runs of a
 *   stack-overflow script, with 6 at its first timed evaluation.
 * - `memoryBytes`: the container's memory and swap limit, 256 MiB, and the resident-size cap of a parent watchdog
 *   where RLIMIT_AS is not enforced.
 */
export const ORCHESTRATION_CHILD_OS_LIMITS = Object.freeze({
  cpuSeconds: 60,
  addressSpaceBytes: 512 * 1024 * 1024,
  openFiles: 32,
  processes: 8,
  memoryBytes: 256 * 1024 * 1024
} as const);

/**
 * The wall-clock bound on one run's child, from its spawn to its end: 60 minutes. The parent sends SIGKILL to the
 * child when it is reached, whatever the child is doing. The per-message watchdog (`messageTimeoutMs`) applies on
 * top of it.
 */
export const ORCHESTRATION_CHILD_WALL_CLOCK_MS = 60 * 60_000;

/** The env variable and the flag that switch orchestration scripts off. */
export const ORCHESTRATION_SCRIPTS_OFF_SWITCH = Object.freeze({
  env: "OMEGA_ORCHESTRATION_SCRIPTS",
  flag: "--no-orchestration-scripts",
  offValues: Object.freeze(["0", "false", "off", "no"] as const)
});

/**
 * True when orchestration scripts are switched off: `OMEGA_ORCHESTRATION_SCRIPTS` is `0`, `false`, `off` or `no`
 * (any case, surrounding blanks ignored), or `argv` holds `--no-orchestration-scripts`. The host checks it before it
 * resolves a launcher or spawns anything.
 */
export function orchestrationScriptsSwitchedOff(env: Readonly<Record<string, string | undefined>>, argv: readonly string[]): boolean {
  if (argv.includes(ORCHESTRATION_SCRIPTS_OFF_SWITCH.flag)) return true;
  const raw = env[ORCHESTRATION_SCRIPTS_OFF_SWITCH.env];
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return (ORCHESTRATION_SCRIPTS_OFF_SWITCH.offValues as readonly string[]).includes(value);
}

export type OrchestrationScriptCap = keyof typeof ORCHESTRATION_SCRIPT_ENV;

export interface OrchestrationScriptLimits {
  readonly maxConcurrency: number;
  readonly maxAgents: number;
  readonly maxItems: number;
  readonly stepTimeoutMs: number;
  /** The operator ceiling of each cap: the env value when set, else the hard maximum. */
  readonly ceilings: { readonly maxConcurrency: number; readonly maxAgents: number; readonly maxItems: number };
}

function parseEnvCap(env: Readonly<Record<string, string | undefined>>, cap: OrchestrationScriptCap): number | undefined {
  const name = ORCHESTRATION_SCRIPT_ENV[cap];
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  if (cap === "maxConcurrency") return resolveFanOutConcurrency(raw.trim(), name);
  const parsed = Number(raw.trim());
  const max = ORCHESTRATION_SCRIPT_MAXIMA[cap];
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new RangeError(`${name} must be an integer between 1 and ${max}, got ${raw}.`);
  }
  return parsed;
}

function lowered(requested: number | undefined, fallback: number, ceiling: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return Math.min(fallback, ceiling);
  return Math.max(1, Math.min(Math.floor(requested), ceiling));
}

/**
 * The caps for one run.
 * @throws RangeError when an operator env value is not an integer in its cap's range; the message names the variable.
 */
export function resolveOrchestrationScriptLimits(
  env: Readonly<Record<string, string | undefined>>,
  requested: Partial<Pick<OrchestrationScriptLimits, "maxConcurrency" | "maxAgents" | "maxItems" | "stepTimeoutMs">> = {}
): OrchestrationScriptLimits {
  const envConcurrency = parseEnvCap(env, "maxConcurrency");
  const envAgents = parseEnvCap(env, "maxAgents");
  const envItems = parseEnvCap(env, "maxItems");
  const ceilings = {
    maxConcurrency: envConcurrency ?? ORCHESTRATION_SCRIPT_MAXIMA.maxConcurrency,
    maxAgents: envAgents ?? ORCHESTRATION_SCRIPT_MAXIMA.maxAgents,
    maxItems: envItems ?? ORCHESTRATION_SCRIPT_MAXIMA.maxItems
  };
  const step = requested.stepTimeoutMs;
  return {
    maxConcurrency: lowered(requested.maxConcurrency, envConcurrency ?? ORCHESTRATION_SCRIPT_DEFAULTS.maxConcurrency, ceilings.maxConcurrency),
    maxAgents: lowered(requested.maxAgents, envAgents ?? ORCHESTRATION_SCRIPT_DEFAULTS.maxAgents, ceilings.maxAgents),
    maxItems: lowered(requested.maxItems, envItems ?? ORCHESTRATION_SCRIPT_DEFAULTS.maxItems, ceilings.maxItems),
    stepTimeoutMs: step === undefined || !Number.isFinite(step)
      ? ORCHESTRATION_SCRIPT_DEFAULTS.stepTimeoutMs
      : Math.max(ORCHESTRATION_SCRIPT_BOUNDS.minStepTimeoutMs, Math.min(Math.floor(step), ORCHESTRATION_SCRIPT_MAXIMA.stepTimeoutMs)),
    ceilings
  };
}

/** The message of a cap error: the cap, its value, the ceiling and the env var that sets the ceiling. */
export function orchestrationCapMessage(cap: OrchestrationScriptCap, limits: OrchestrationScriptLimits): string {
  return `${cap} cap reached: ${limits[cap]} (operator ceiling ${limits.ceilings[cap]}, set by ${ORCHESTRATION_SCRIPT_ENV[cap]}; hard maximum ${ORCHESTRATION_SCRIPT_MAXIMA[cap]})`;
}
