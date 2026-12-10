/**
 * GATE-CMP-018 residual — the `--spend-*` family in BOTH argv encodings, in the ONE lane that
 * actually enforces it.
 *
 * `omega code-worker chat --task "…" --spend-max-usd 5` builds the blocking pre-inference ledger
 * (`codeWorkerSpendBudget` → `createSpendBudgetedModelProvider`). `--spend-max-usd=5` did NOT:
 * every spend flag is resolved through `numberArg` → `valueAfter` → `args.indexOf(flag)`, an
 * EXACT-token match that cannot see the `=` encoding. Measured at the shipped pin, driving the real
 * `runCodeWorkerChatRuntime` with a free provider and a 5-token free budget:
 *
 *     --spend-max-tokens 11   → blocked=true   (one call, then `model.spend_budget.blocked`)
 *     --spend-max-tokens=11   → blocked=false  (no ledger at all; the run went on unbounded through
 *                               the adversarial-verify loop and died of an unrelated error)
 *
 * That is worse than the chat-surface defect this row opened on. Chat now REFUSES the family out
 * loud (`chat/spend-cap-guard.ts`) and its refusal REDIRECTS the operator to this command — so the
 * one invocation the product tells an operator to use for a hard ceiling had an encoding that
 * silently produced no ceiling.
 *
 * WHY NORMALIZE HERE AND NOWHERE ELSE. `valueAfter` is not a shared helper: it is copy-pasted as a
 * private function into ~110 files across the repo, each with the same `indexOf` blindness, so
 * `--model=x` / `--workspace-id=x` are dropped the same way (see the row's `new_findings`). Fixing
 * the encoding "parser-wide" is a refactor of every command, not a defect fix, and repairing ONE
 * copy is how two parsers on the same argv come to disagree about the same run. The `--spend-*`
 * family is the exception that can be repaired in isolation: a repo-wide grep shows it is read in
 * exactly one function, `codeWorkerSpendBudget`, so normalizing its own argv there cannot
 * disagree with anybody.
 *
 * MATCHED BY FAMILY PREFIX, NOT BY NAME — the same containment argument `chat/spend-cap-guard.ts`
 * makes. Enumerating `--spend-max-usd`/`--spend-max-tokens` would leave the custom-pricing flags and
 * anything added later on the old path.
 *
 * NEVER SILENTLY, NEVER WEAKER. Every shape this cannot turn into a value throws instead of being
 * dropped: `--spend-warn=true` (the family's only switch — guessing a truthiness could DOWNGRADE a
 * blocking cap to advisory, which is the one direction a spend fix must never move), `--spend-x=`
 * with nothing after it (`Number("")` is a finite `0` — a silent zero ceiling), and a value that
 * itself begins `--` (which `valueAfter` refuses, so it would be dropped again one step later).
 *
 * ROUND 5 — THE SAME ACCIDENT IN THE OTHER ENCODING. Round 4 left the mirror image open: the BARE
 * encoding with a MISSING value was still dropped in silence, in this very function's caller. The
 * three shapes an operator actually produces — an unset shell variable (`--spend-max-usd $CAP` →
 * `["--spend-max-usd", "--no-memory"]`), the same variable quoted (`["--spend-max-usd", ""]`), and
 * the flag as the last token — all resolve through `valueAfter` to `undefined`, and
 * `codeWorkerSpendBudget` then falls through to `{ maxRunTokens: 4_000_000, mode: "warn" }`: the
 * byte-identical policy of typing nothing at all, and `mode: "warn"` builds NO pre-inference ledger.
 * Measured on the real `runCodeWorkerChatRuntime` at round 4's tip, free provider, 11-token ceiling:
 *
 *     --spend-max-tokens 11            → 1 call, `model.spend_budget.blocked`   (the cap fired)
 *     --spend-max-tokens=11            → 1 call, `model.spend_budget.blocked`   (round 4's repair)
 *     --spend-max-tokens <next flag>   → 6 calls, spend trace events []         (no ceiling, silent)
 *     --spend-max-tokens ""            → 6 calls, spend trace events []         (no ceiling, silent)
 *     --spend-max-tokens (last token)  → 6 calls, spend trace events []         (no ceiling, silent)
 *     --spend-max-usd=                 → 0 calls, refused out loud
 *
 * One operator mistake, loud in one encoding and silent in the other, on the one command the product
 * names for a hard ceiling. Both encodings now refuse with the same `Expected a value for …` stem,
 * so neither spelling is the quiet one.
 *
 * ROUND 7 — THE FAMILY MEMBER NOBODY READS. Rounds 4 and 5 made every ENCODING of a declared member
 * loud. What stayed silent was a member that is not declared at all: this module matched the family
 * by PREFIX while `codeWorkerSpendBudget` read it by six string LITERALS, so the set accepted here
 * and the set read there were two enumerations that could drift, and every name in the gap was
 * normalized, handed on, and read by nobody. Measured on the real `runCodeWorkerChatRuntime` at
 * round 6's tip (free provider, `hardBudget.estimateInputTokens` 5, an 11-token ceiling):
 *
 *     --spend-max-tokens 11        → 1 call,  model.spend_budget.blocked        (the cap fired)
 *     --spend-max-tokenss 11       → 6 calls, no ledger, no word                (a typo)
 *     --spend-max-usdd 5           → 6 calls, no ledger, no word                (a typo)
 *     --spend-maxusd 5             → 6 calls, no ledger, no word                (a typo)
 *     --spend-max-requests 3       → 6 calls, no ledger, no word                (added, never wired)
 *     --spend-max-requests=3       → 6 calls, no ledger, no word
 *     --spend- 5   /  --spend-=5   → 6 calls, no ledger, no word                (the degenerate name
 *                                    this module used to pass on "for the caller's unknown-flag
 *                                    handling" — `code-worker-command.ts` has none)
 *     no spend flag at all         → 6 calls, no ledger                         (the same run, exactly)
 *
 * THE FIX IS ONE SOURCE, NOT A LONGER LIST. `CODE_WORKER_SPEND_FLAGS` below declares the family once:
 * each member's name, the kind of value it takes, and the field it is read as. The normalizer accepts
 * exactly its keys — every other `--spend-*` token is REFUSED, by default, whether or not anybody
 * thought of it — and `readCodeWorkerSpendFlags` parses exactly its keys by ITERATING it, so the set
 * accepted and the set read are the same object and cannot drift. `codeWorkerSpendBudget` now
 * consumes that struct and contains no `--spend-` literal at all. Adding a member is one line here;
 * forgetting to spend it in `codeWorkerSpendPolicy` fails the exhaustiveness test in this module's
 * test file, which is driven by `Object.keys(CODE_WORKER_SPEND_FLAGS)` rather than by a second list.
 *
 * WHAT THIS CANNOT SEE. Tokens only, and only tokens that begin `--spend-`. A spend policy arriving by
 * environment variable or config file would not pass through here — at this pin none does
 * (`codeWorkerSpendBudget` reads no env, and the code-worker lane has no saved-flag config), and a
 * future one would reopen the silent door. Neither does a misspelling that leaves the family
 * namespace: `--spendmax-usd`, `--spend_max_usd` and `-spend-max-usd` are not `--spend-*` tokens, and
 * `code-worker-command.ts` has no general unknown-flag rejection to catch them, so in THIS lane they
 * are still accepted and read by nobody. That is a wider defect than this row (it is true of every
 * flag the code-worker command takes, not only the spend family) and is reported, not fixed here. It
 * also reads a token as a flag wherever it appears: a `--spend-*` token used as some OTHER flag's
 * value is refused rather than ignored, which is the same reading `valueAfter`'s `indexOf` already
 * gives it.
 */

import type { OmegaSpendBudgetPolicy } from "@omega/core";
import { codeWorkerArgumentPosition, codeWorkerFlagForMessage, codeWorkerUnrecognisedOption } from "./code-worker-refusal-names.js";

/** Every flag in the pre-inference spend family shares this prefix. */
export const CODE_WORKER_SPEND_FLAG_PREFIX = "--spend-";

/** How a declared member carries its value. `switch` members take none. */
export type CodeWorkerSpendFlagKind = "number" | "positive-number" | "switch";

interface CodeWorkerSpendFlagSpec {
  readonly kind: CodeWorkerSpendFlagKind;
  /** The field of `CodeWorkerSpendFlagValues` this member is read as. */
  readonly reads: string;
}

/**
 * THE FAMILY. One declaration, from which BOTH the set of `--spend-*` flags this lane accepts and the
 * set it reads are derived — the normalizer takes its keys, `readCodeWorkerSpendFlags` iterates them,
 * and `codeWorkerSpendPolicy` consumes only the struct they produce. Before round 7 those were two
 * lists (a prefix match here, six string literals in `codeWorkerSpendBudget`), and every name in the
 * gap — a typo, or a member added to the family and never wired — was accepted, normalized and read
 * by nobody.
 *
 * `satisfies` pins two things at compile time: every key is inside the family namespace, and every
 * entry declares a kind and a field.
 */
export const CODE_WORKER_SPEND_FLAGS = {
  "--spend-max-tokens": { kind: "number", reads: "maxRunTokens" },
  "--spend-max-usd": { kind: "number", reads: "maxRunUsd" },
  "--spend-default-ceiling": { kind: "number", reads: "defaultCeilingTokens" },
  "--spend-input-per-million-usd": { kind: "positive-number", reads: "inputPerMillionUsd" },
  "--spend-output-per-million-usd": { kind: "positive-number", reads: "outputPerMillionUsd" },
  "--spend-warn": { kind: "switch", reads: "warn" },
} as const satisfies Record<`${typeof CODE_WORKER_SPEND_FLAG_PREFIX}${string}`, CodeWorkerSpendFlagSpec>;

/** The declared members, in declaration order — the ONLY `--spend-*` flags this lane accepts. */
export type CodeWorkerSpendFlagName = keyof typeof CODE_WORKER_SPEND_FLAGS;

export const CODE_WORKER_SPEND_FLAG_NAMES: readonly CodeWorkerSpendFlagName[] =
  Object.keys(CODE_WORKER_SPEND_FLAGS) as CodeWorkerSpendFlagName[];

/**
 * The family's only switch — DERIVED, not listed again. It takes no value, so `--spend-warn=<anything>`
 * is an operator error and not a truthiness puzzle: reading `--spend-warn=false` as "warn requested"
 * would turn a blocking ceiling advisory, and reading it as "not requested" would ignore what the
 * operator typed.
 */
export const CODE_WORKER_SPEND_BOOLEAN_FLAGS: readonly string[] = CODE_WORKER_SPEND_FLAG_NAMES
  .filter((flag) => CODE_WORKER_SPEND_FLAGS[flag].kind === "switch");

/** Everything the lane reads out of argv, one field per declared member. Shape derived from above. */
export type CodeWorkerSpendFlagValues = {
  readonly [Name in CodeWorkerSpendFlagName as (typeof CODE_WORKER_SPEND_FLAGS)[Name]["reads"]]:
    (typeof CODE_WORKER_SPEND_FLAGS)[Name]["kind"] extends "switch" ? boolean : number | undefined;
};

function isDeclaredSpendFlag(flag: string): flag is CodeWorkerSpendFlagName {
  return Object.prototype.hasOwnProperty.call(CODE_WORKER_SPEND_FLAGS, flag);
}

/**
 * The refusal an operator reads when a `--spend-*` token is not a member of the family this runtime
 * reads. It names a flag name the CLI declares, or else its `position` (rulings 273, 287), never its value, and lists the family,
 * because the operator's next move is to pick the right name, and because a guard that refuses without
 * saying what it accepts is its own defect.
 *
 * Refusing is the point: an unreadable ceiling is not a weaker ceiling, it is NO ceiling, and this is
 * the command the chat surface's own refusal sends the operator to for a hard cap.
 */
export function formatUnreadableSpendFlagError(token: string, position: number): string {
  const named = codeWorkerFlagForMessage(token, codeWorkerUnrecognisedOption(position));
  return (
    `omega code-worker does not honor ${named}: it is not a member of the --spend-* family this ` +
    `runtime reads (${CODE_WORKER_SPEND_FLAG_NAMES.join(", ")}). A spend flag this runtime cannot ` +
    "read is refused, not accepted: an unreadable ceiling is no ceiling."
  );
}

/**
 * Rewrite `--spend-x=V` into the `--spend-x V` pair every `--spend-*` consumer can read, leaving
 * every other token untouched and in place; refuse — in EITHER encoding — every shape of a declared
 * member that cannot become a value; and refuse any `--spend-*` token that is not a declared member
 * at all.
 *
 * Order is preserved, so when both encodings of one flag appear the FIRST in argv wins — the same
 * rule `args.indexOf` already gave the bare form, rather than a new one.
 *
 * EVERY occurrence is checked, not just the first `indexOf` would find: `--spend-max-usd 5 …
 * --spend-max-usd` (a repeat whose value was eaten) must not read as "configured" because an earlier
 * copy happened to be well formed. Two well-formed occurrences keep first-wins; nothing about that
 * changes.
 *
 * @throws when a `--spend-*` token names no declared member, or carries no value it can set. `args` are the arguments
 *   after the subcommand, so a refusal gives `args[i]`'s position as {@link codeWorkerArgumentPosition}(i). */
export function normalizeCodeWorkerSpendArgv(args: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith(CODE_WORKER_SPEND_FLAG_PREFIX)) {
      normalized.push(token);
      continue;
    }
    const separator = token.indexOf("=");
    const flag = separator === -1 ? token : token.slice(0, separator);
    // DEFAULT-DENY over the family namespace. `--spend-` itself, a typo, and a member added to the
    // declaration's neighbourhood but never declared all land here — previously they were passed on
    // to a consumer that reads six literals and would never look at them.
    if (!isDeclaredSpendFlag(flag)) {
      throw new Error(formatUnreadableSpendFlagError(token, codeWorkerArgumentPosition(index)));
    }
    const isSwitch = CODE_WORKER_SPEND_FLAGS[flag].kind === "switch";
    if (separator === -1) {
      // BARE encoding. The switch takes no value; every other member must be followed by a token
      // `valueAfter` would accept, or the ceiling the operator typed silently becomes the policy of
      // having typed nothing.
      if (isSwitch) {
        normalized.push(token);
        continue;
      }
      const next = args[index + 1];
      if (next === undefined) {
        throw new Error(`Expected a value for ${flag}: it is the last argument and sets none.`);
      }
      if (next === "") {
        throw new Error(`Expected a value for ${flag}: the argument after it is empty and sets none.`);
      }
      if (next.startsWith("--")) {
        throw new Error(`Expected a value for ${flag}: ${codeWorkerFlagForMessage(next, codeWorkerUnrecognisedOption(codeWorkerArgumentPosition(index + 1)))} reads as another flag, so it sets none.`);
      }
      normalized.push(token);
      continue;
    }
    const value = token.slice(separator + 1);
    if (isSwitch) {
      throw new Error(`${flag} is a switch and takes no value: write ${flag}, not ${flag}=<value>.`);
    }
    if (value === "") {
      throw new Error(`Expected a value for ${flag}: ${flag}= sets none.`);
    }
    if (value.startsWith("--")) {
      throw new Error(`Expected a value for ${flag}: the text after ${flag}= reads as another flag.`);
    }
    normalized.push(flag, value);
  }
  return normalized;
}

/** `valueAfter`, byte-for-byte as `code-worker-chat-runtime.ts` defines it privately. */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

/** `numberArg` / `positiveNumberArg` from the same file, message for message: neither repeats the value. */
function numberFor(args: readonly string[], flag: string, positive: boolean): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  if (positive && parsed <= 0) {
    throw new Error(`Expected a positive numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
}

/**
 * Read the whole family out of argv, by ITERATING the declaration. This is the half of the round-7
 * repair that makes the two sets one: a member that exists here exists in the normalizer's accepted
 * set, and vice versa, because both walk `CODE_WORKER_SPEND_FLAGS`.
 *
 * Normalizes first, so both encodings arrive in the shape `valueAfter` reads and every unreadable
 * token has already been refused.
 */
export function readCodeWorkerSpendFlags(args: readonly string[]): CodeWorkerSpendFlagValues {
  const normalized = normalizeCodeWorkerSpendArgv(args);
  const values: Record<string, number | boolean | undefined> = {};
  for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) {
    const spec: CodeWorkerSpendFlagSpec = CODE_WORKER_SPEND_FLAGS[flag];
    values[spec.reads] = spec.kind === "switch"
      ? normalized.includes(flag)
      : numberFor(normalized, flag, spec.kind === "positive-number");
  }
  return values as CodeWorkerSpendFlagValues;
}

/**
 * The pre-inference spend policy the code-worker runtime enforces, built from the declared family and
 * nothing else. Behaviour is unchanged from the inline version this replaced; what changed is that it
 * can no longer name a flag the normalizer does not accept, because it names no flag at all.
 *
 * @throws when only one half of the custom price pair is given — a one-sided rate table would price
 *   the USD dimension with the built-in numbers while the operator believes theirs are in force.
 */
export function codeWorkerSpendPolicy(
  values: CodeWorkerSpendFlagValues,
  options: { readonly providerId: string; readonly defaultEnabled: boolean }
): OmegaSpendBudgetPolicy | undefined {
  const { maxRunTokens, maxRunUsd, defaultCeilingTokens, inputPerMillionUsd, outputPerMillionUsd, warn } = values;
  if ((inputPerMillionUsd === undefined) !== (outputPerMillionUsd === undefined)) {
    throw new Error(
      "Custom spend pricing requires both --spend-input-per-million-usd and --spend-output-per-million-usd."
    );
  }
  const priceTable = inputPerMillionUsd !== undefined && outputPerMillionUsd !== undefined
    ? { [options.providerId]: { inputPerMillionUsd, outputPerMillionUsd } }
    : undefined;
  if (maxRunTokens !== undefined || maxRunUsd !== undefined) {
    return {
      ...(maxRunTokens !== undefined ? { maxRunTokens } : {}),
      ...(maxRunUsd !== undefined ? { maxRunUsd } : {}),
      ...(priceTable !== undefined ? { priceTable } : {}),
      ...(warn ? { mode: "warn" as const } : {})
    };
  }
  return options.defaultEnabled
    ? { maxRunTokens: defaultCeilingTokens ?? 4_000_000, mode: "warn" }
    : undefined;
}
