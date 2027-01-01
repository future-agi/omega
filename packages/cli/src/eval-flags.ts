import { parseStrictFlags, refuseStrictFlags } from "./strict-flags.js";

/** Normalize eval flags, or refuse with exit 2 before reading inputs or running any cases. */
export function strictEvalArgs(args: readonly string[]): string[] | undefined {
  const table = {
    command: "omega eval",
    valueFlags: [
      "--spec", "--suite", "--capabilities",
      "--backend", "--provider", "--provider-id", "--base-url", "--model", "--api-key-env",
      "--service-account", "--project", "--location", "--max-output-tokens",
      "--max-turns", "--repeats", "--concurrency", "--trace-out",
      "--regression-out", "--regression", "--eval-store", "--label", "--junit", "--session-id"
    ],
    booleanFlags: ["--record-run", "--json", "--fail-on-regression", "--eval-flex"]
  };
  let parsed = parseStrictFlags(args, table);
  if (parsed.ok) {
    for (let index = 0; index < parsed.args.length; index += 1) {
      const flag = parsed.args[index]!;
      if (flag === "--") break;
      if (!table.valueFlags.includes(flag)) continue;
      const value = parsed.args[++index]!;
      if (value.startsWith("--")) {
        // Literal downstream lookups cannot distinguish this equals value from a real flag.
        // Reuse the shared missing-value refusal without echoing the supplied value.
        parsed = parseStrictFlags([flag], table);
        break;
      }
    }
  }
  if (parsed.ok) return parsed.args;
  process.exitCode = refuseStrictFlags(process.stdout, args.includes("--json"), parsed);
  return undefined;
}

/**
 * Refuses a `--max-turns` value in the normalized `args` that is not a whole number of 1 or more (`0`, `-1`, `abc`,
 * `1.5`) with exit 2 and the envelope on stderr, before any input is read; true when it refused. Without it the eval
 * reads `1.5` as 1 and `abc` as the default, and the runtime refuses `0` with an SDK message.
 */
export function evalMaxTurnsRefused(args: readonly string[]): boolean {
  const refusal = evalMaxTurnsRefusal(args);
  if (refusal === undefined) return false;
  writeEvalRefusal((text) => void process.stderr.write(text), args.includes("--json"), refusal);
  process.exitCode = EVAL_GATE_EXIT_CODES.usage;
  return true;
}

/** The envelope for a bad `--max-turns` value before a bare `--`, or undefined. */
function evalMaxTurnsRefusal(args: readonly string[]): EvalRefusal | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--") return undefined;
    if (args[index] !== "--max-turns") continue;
    const raw = args[index + 1] ?? "";
    if (/^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) > 0) continue;
    return {
      code: "EVAL_MAX_TURNS_INVALID",
      // The value is not echoed: a mistyped command line can carry a pasted key.
      cause: "--max-turns takes a whole number of 1 or more, and the value given is not one.",
      next: `Pass --max-turns 1 or higher, or leave it out to use the default of ${DEFAULT_CLI_RUN_MAX_TURNS} turns.`
    };
  }
  return undefined;
}

// Imported last (imports are hoisted) so the lines above, which the docs cite, keep their numbers.
import { DEFAULT_CLI_RUN_MAX_TURNS } from "./cli-strict-flags.js";
import { EVAL_GATE_EXIT_CODES, writeEvalRefusal, type EvalRefusal } from "./eval-ci-gate.js";
