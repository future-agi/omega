/**
 * STRICT FLAGS FOR THE RELEASE-GATE COMMANDS (audit L13-F01, decision D10 (b); decision D4).
 *
 * Most commands read their flags with `args.indexOf("--flag")`, so a flag they do not read is ignored and a
 * `--flag=value` token is not the flag at all. On the commands that gate a release that skipped the gate in
 * silence: `omega run --polcy release` and `omega run --policy=release` ran without the release contract gate
 * (rc 0), and `omega release create --polcy release` reported `ready` under `development`.
 *
 * `omega run`, `omega memory list` and every `omega release` subcommand check their flags with R1-cli-B's
 * `strict-flags.ts` (`parseStrictFlags`), each against its own table; D4's `strictCommandArgs`, which no command
 * called once that check was taken, is deleted (lead ruling 428 Q3). This module keeps the usage error (exit 2),
 * `omega worker --max-turns` and `closestFlag`.
 */

/** A usage error: the CLI prints the message on stderr and exits 2, the usage-error code. `code` is `"OMEGA_CLI_USAGE"`. */
export class OmegaCliUsageError extends Error {
  readonly code = "OMEGA_CLI_USAGE" as const;
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "OmegaCliUsageError";
  }
}

export function isOmegaCliUsageError(error: unknown): error is OmegaCliUsageError {
  return error instanceof Error && (error as { readonly code?: unknown }).code === "OMEGA_CLI_USAGE";
}

/** The flags one command reads: those that take a value, and those that do not. */
export interface StrictCommandFlags {
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
}

/**
 * `omega run`: the flags `runSpec` and the helpers it calls read (spec file, input, backend, contract policy,
 * route policy, MCP bridge, durable runs, project capabilities). `--help` is answered before the run.
 */
export const OMEGA_RUN_FLAGS: StrictCommandFlags = Object.freeze({
  valueFlags: Object.freeze([
    "--spec",
    "--input",
    "--capabilities",
    "--context-store",
    "--backend",
    "--model",
    "--max-output-tokens",
    "--model-route-policy-store",
    "--mcp",
    "--run-store",
    "--reason",
    "--policy",
    "--contract-policy",
    "--policy-file",
    "--contract-policy-file"
  ]),
  booleanFlags: Object.freeze(["--strict", "--no-route-policy", "--durable", "--queued", "--paused", "--json", "--help", "--no-mcp"])
});

/** The known flag nearest to `flag` by edit distance, when it is close enough to be a typo of it (at most 2 edits, 3 for long flags). */
export function closestFlag(flag: string, known: readonly string[]): string | undefined {
  const limit = flag.length > 12 ? 3 : 2;
  let best: { readonly flag: string; readonly distance: number } | undefined;
  for (const candidate of [...new Set(known)].sort()) {
    const distance = editDistance(flag, candidate);
    if (distance <= limit && (best === undefined || distance < best.distance)) {
      best = { flag: candidate, distance };
    }
  }
  return best?.flag;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** The turn limit of every agent-run CLI command without --max-turns (run, eval, simulate, optimize, worker, ...). */
export const DEFAULT_CLI_RUN_MAX_TURNS = 200;

/** The stderr line for a run that stopped at its turn limit (RunOutput.stopReason "turn_limit"); maxTurns is the limit in effect. */
export function turnLimitHint(maxTurns: number): string {
  return `Stopped at the turn limit (maxTurns=${maxTurns}). Set --max-turns to raise it.\n`;
}

/**
 * `omega worker --max-turns`: a positive integer written in digits, or a usage error (exit 2). `abc` ran with 8
 * and `3abc` with 3, and 0 made every queued run "succeed" with an empty answer (audit L01-F5).
 */
export function maxTurnsArg(args: readonly string[], fallback: number): number {
  const index = args.indexOf("--max-turns");
  if (index < 0) return fallback;
  const raw = args[index + 1];
  const value = raw !== undefined && /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value > 0) return value;
  throw new OmegaCliUsageError(`--max-turns expects a positive integer, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}.`);
}
