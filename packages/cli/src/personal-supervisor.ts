export interface PersonalSupervisorPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly restart: boolean;
  readonly maxRestarts: number;
  readonly restartDelayMs: number;
  readonly dryRun: boolean;
}

export interface PersonalSupervisorPlanOptions {
  readonly nodePath: string;
  readonly cliPath: string;
}

const SUPERVISOR_VALUE_FLAGS = new Set(["--max-restarts", "--restart-delay-ms"]);
const SUPERVISOR_BOOLEAN_FLAGS = new Set(["--dry-run", "--no-restart"]);

export function createPersonalSupervisorPlan(args: readonly string[], options: PersonalSupervisorPlanOptions): PersonalSupervisorPlan {
  return {
    command: options.nodePath,
    args: [options.cliPath, "personal", "start", ...personalStartArgs(args)],
    restart: !hasFlag(args, "--no-restart"),
    maxRestarts: nonNegativeIntFlag(args, "--max-restarts", 10),
    restartDelayMs: nonNegativeIntFlag(args, "--restart-delay-ms", 1_000),
    dryRun: hasFlag(args, "--dry-run")
  };
}

export function formatPersonalSupervisorPlan(plan: PersonalSupervisorPlan): string {
  return [
    "Omega personal supervisor plan",
    `  command: ${shellPreview([plan.command, ...plan.args])}`,
    `  restart: ${plan.restart ? `on failed exit, max ${plan.maxRestarts}` : "disabled"}`,
    `  restart delay: ${plan.restartDelayMs}ms`,
    `  dry run: ${plan.dryRun ? "yes" : "no"}`
  ].join("\n");
}

function personalStartArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (SUPERVISOR_BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (SUPERVISOR_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function nonNegativeIntFlag(args: readonly string[], flag: string, fallback: number): number {
  const index = args.indexOf(flag);
  if (index < 0) {
    return fallback;
  }
  const raw = args[index + 1];
  const parsed = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== raw) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return parsed;
}

function shellPreview(parts: readonly string[]): string {
  return parts.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
