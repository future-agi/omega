/**
 * The chat flags that protect a session or set a limit, with what each one takes and how it is written.
 *
 * A protection needs a value: `chatLaunchError` (tui-routing.ts) refuses a next word that starts with a single `-` on
 * every surface. A limit whose value cannot be used leaves the chat to run without it, and one line on stderr says so.
 * Any other flag here refuses such a value itself and keeps its own message.
 */
import { chatLaunchFlagTakesValue } from "./launch-flag-redirects.js";
import { CHAT_TUI_VALUE_FLAGS } from "./tui-routing.js";

interface FlagUsage {
  readonly takes: string;
  readonly example: string;
}
interface LimitUsage extends FlagUsage {
  readonly usable: (value: number) => boolean;
  /** What counts when the flag is left out. */
  readonly without: string;
}

const PROTECTIONS: ReadonlyMap<string, FlagUsage> = new Map([
  [
    "--sandbox-network",
    { takes: "full, allowlist (or egress), or off (or none)", example: "--sandbox-network off" },
  ],
  [
    "--sandbox-egress-allowlist",
    {
      takes: "host names with commas between them, next to --sandbox-network allowlist",
      example: "--sandbox-network allowlist --sandbox-egress-allowlist registry.npmjs.org",
    },
  ],
  [
    "--permission-profile",
    {
      takes:
        "readonly, safe-dev, ci-strict, auto-edit, full-access, or the name of a saved profile",
      example: "--permission-profile readonly",
    },
  ],
]);

const isAboveZero = (value: number): boolean => Number.isFinite(value) && value > 0;
const BUDGET_WITHOUT = "no budget, or for the one your config sets";
const LIMITS: ReadonlyMap<string, LimitUsage> = new Map([
  [
    "--token-budget",
    {
      takes: "a number of tokens above 0",
      example: "--token-budget 200000",
      usable: isAboveZero,
      without: BUDGET_WITHOUT,
    },
  ],
  [
    "--cost-budget-usd",
    {
      takes: "a number of US dollars above 0",
      example: "--cost-budget-usd 5",
      usable: isAboveZero,
      without: BUDGET_WITHOUT,
    },
  ],
  [
    "--max-output-tokens",
    {
      takes: "a whole number of 1 or more",
      example: "--max-output-tokens 4096",
      usable: (value) => Number.isSafeInteger(value) && value > 0,
      without: "the usual length",
    },
  ],
  [
    "--max-retries",
    {
      takes: "a number of 0 or more, and 0 turns retries off",
      example: "--max-retries 0",
      usable: (value) => Number.isFinite(value) && value >= 0,
      without: "the usual count",
    },
  ],
]);

/** Flags whose own reader refuses a value it cannot use. */
const OWN_REFUSAL: ReadonlyMap<string, FlagUsage> = new Map([
  ["--max-budget-usd", { takes: "a number of US dollars above 0", example: "--max-budget-usd 5" }],
  ["--max-turns", { takes: "a whole number of 1 or more", example: "--max-turns 20" }],
  ["--timeout", { takes: "a duration such as 30s, 5m, 2h or 1d", example: "--timeout 5m" }],
  ["--verify-gate", { takes: "on or off", example: "--verify-gate on" }],
  ["--trust-directory", { takes: "trusted or reduced", example: "--trust-directory reduced" }],
]);

/** What a flag of this file takes and how to write it, or `undefined` for any other flag. */
export function protectingFlagUsage(flag: string): string | undefined {
  const usage = PROTECTIONS.get(flag) ?? LIMITS.get(flag) ?? OWN_REFUSAL.get(flag);
  return usage === undefined
    ? undefined
    : `${flag} takes ${usage.takes}. Write it like this: ${usage.example}. Or leave the flag out.`;
}

/**
 * Each flag given as a word of its own, with the next word as its value. A next word that starts with `--` is a missing
 * value, which the launch check refuses as such, and what follows `--` is prompt text.
 */
function flagsWithValue(
  args: readonly string[],
): readonly (readonly [flag: string, value: string])[] {
  const found: (readonly [string, string])[] = [];
  for (let index = 0; index < args.length && args[index] !== "--"; index += 1) {
    const flag = args[index]!;
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) continue;
    if (!chatLaunchFlagTakesValue(flag, CHAT_TUI_VALUE_FLAGS)) continue;
    found.push([flag, next]);
    index += 1;
  }
  return found;
}

/** Why this launch is refused when the word after a protection starts with `-`, or `undefined`. Every occurrence counts. */
export function protectingFlagValueRefusal(args: readonly string[]): string | undefined {
  const refused = flagsWithValue(args).find(
    ([flag, value]) => PROTECTIONS.has(flag) && value.startsWith("-"),
  );
  return refused === undefined
    ? undefined
    : `omega chat did not start: ${refused[0]} has no value, because the word after it starts with "-". ${protectingFlagUsage(refused[0])!}\n`;
}

const OUTPUT_VARIABLE = "OMEGA_MAX_OUTPUT_TOKENS";

/**
 * One stderr line for each limit whose value cannot be used. The first occurrence of a flag is the one chat reads.
 * `OMEGA_MAX_OUTPUT_TOKENS` counts where `--max-output-tokens` has no usable value; `off`, `none` and `0` are its ways to
 * ask for no limit.
 */
export function limitsNotInForce(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const first = new Map([...flagsWithValue(args)].reverse());
  const output = LIMITS.get("--max-output-tokens")!;
  const flagInForce = output.usable(Number(first.get("--max-output-tokens")?.trim() || Number.NaN));
  const variable = env[OUTPUT_VARIABLE]?.trim() ?? "";
  const variableRead =
    variable === "" ||
    ["off", "none", "0"].includes(variable.toLowerCase()) ||
    output.usable(Number(variable));
  const lines = [...LIMITS].flatMap(([flag, limit]) => {
    const value = first.get(flag);
    if (value === undefined || value.trim() === "" || limit.usable(Number(value))) return [];
    return [
      `omega chat: ${flag} is NOT in force: it takes ${limit.takes}. Write it like this: ${limit.example}. Leave the flag out for ${limit.without}.\n`,
    ];
  });
  if (flagInForce || variableRead) return lines;
  return [
    ...lines,
    `omega chat: ${OUTPUT_VARIABLE} is NOT in force: it takes ${output.takes}, or off. Write it like this: ${OUTPUT_VARIABLE}=4096. Leave it out for ${output.without}.\n`,
  ];
}
