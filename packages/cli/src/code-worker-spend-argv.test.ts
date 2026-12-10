/**
 * GATE-CMP-018 residual — `--spend-*` in the `=` encoding, in the lane that enforces it.
 *
 * Measured at the shipped pin, driving the REAL `runCodeWorkerChatRuntime` with a free provider
 * whose hard estimator reports 5 input tokens and an 11-token ceiling:
 *
 *     --spend-max-tokens 11   → `model.spend_budget.blocked` present     (the cap fired)
 *     --spend-max-tokens=11   → no ledger, no block; the run continued unbounded through the
 *                               adversarial-verify loop and threw an unrelated error
 *
 * The chat surface refuses this family and REDIRECTS the operator to this command, so the one
 * invocation the product names for a hard ceiling had an encoding that produced no ceiling.
 */
import { describe, expect, it } from "vitest";
import {
  CODE_WORKER_SPEND_BOOLEAN_FLAGS,
  CODE_WORKER_SPEND_FLAGS,
  CODE_WORKER_SPEND_FLAG_NAMES,
  CODE_WORKER_SPEND_FLAG_PREFIX,
  codeWorkerSpendPolicy,
  normalizeCodeWorkerSpendArgv,
  readCodeWorkerSpendFlags,
  type CodeWorkerSpendFlagName,
} from "./code-worker-spend-argv.js";

/** `valueAfter`, byte-for-byte as every `--spend-*` consumer defines it privately. */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

describe("normalizeCodeWorkerSpendArgv", () => {
  it("turns the `=` encoding into the pair the parser can read", () => {
    expect(normalizeCodeWorkerSpendArgv(["--spend-max-usd=5"])).toEqual(["--spend-max-usd", "5"]);
    expect(valueAfter(normalizeCodeWorkerSpendArgv(["--spend-max-usd=5"]), "--spend-max-usd")).toBe("5");
  });

  it("is the REPRODUCTION in one line: unnormalized, the parser sees nothing", () => {
    expect(valueAfter(["--spend-max-usd=5"], "--spend-max-usd")).toBeUndefined();
  });

  it("matches the whole family by prefix, not the names in the defect row", () => {
    // Enumerating names is the trap this program rejected twice. Every member, in the encoding that
    // was dropped: the custom-pricing pair decides whether the USD dimension can be priced at all.
    expect(normalizeCodeWorkerSpendArgv([
      "--spend-max-tokens=11",
      "--spend-default-ceiling=10",
      "--spend-input-per-million-usd=1.5",
      "--spend-output-per-million-usd=9.9",
    ])).toEqual([
      "--spend-max-tokens", "11",
      "--spend-default-ceiling", "10",
      "--spend-input-per-million-usd", "1.5",
      "--spend-output-per-million-usd", "9.9",
    ]);
  });

  it("leaves every other token exactly where it was", () => {
    // Scoped repair: this normalizer must not change how ANY other flag parses, because every other
    // flag is read by copies of `valueAfter` in other modules that still cannot see `=`.
    expect(normalizeCodeWorkerSpendArgv([
      "--model=gemini-3.5-flash", "--workspace-id=w1", "--no-memory", "--", "positional=value",
    ])).toEqual([
      "--model=gemini-3.5-flash", "--workspace-id=w1", "--no-memory", "--", "positional=value",
    ]);
  });

  it("keeps argv order, so the FIRST encoding wins exactly as `indexOf` already decided", () => {
    const normalized = normalizeCodeWorkerSpendArgv(["--spend-max-usd=5", "--spend-max-usd", "7"]);
    expect(normalized).toEqual(["--spend-max-usd", "5", "--spend-max-usd", "7"]);
    expect(valueAfter(normalized, "--spend-max-usd")).toBe("5");
  });

  it("refuses a value on the family's only switch instead of guessing a truthiness", () => {
    // `--spend-warn` downgrades block -> warn. Reading `--spend-warn=false` as "warn requested"
    // would WEAKEN a configured hard cap — the one direction a spend repair must never move — and
    // reading it as absent would ignore what the operator typed.
    expect(CODE_WORKER_SPEND_BOOLEAN_FLAGS).toContain("--spend-warn");
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-warn=false"])).toThrow(/switch and takes no value/);
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-warn=true"])).toThrow(/switch and takes no value/);
    expect(normalizeCodeWorkerSpendArgv(["--spend-warn"])).toEqual(["--spend-warn"]);
  });

  it("refuses an empty value rather than letting Number(\"\") become a silent $0 ceiling", () => {
    expect(Number("")).toBe(0);
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-max-usd="])).toThrow(/Expected a value/);
  });

  it("refuses a value that reads as another flag, which would be dropped one step later", () => {
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-max-usd=--5"])).toThrow(/reads as another flag/);
  });

  /**
   * THE ONE EXISTING TEST THIS ROUND REPLACES, quoted whole because it encoded the defect:
   *
   *     it("leaves a malformed `--spend-=` token alone: it names no flag", () => {
   *       expect(CODE_WORKER_SPEND_FLAG_PREFIX).toBe("--spend-");
   *       expect(normalizeCodeWorkerSpendArgv(["--spend-=5"])).toEqual(["--spend-=5"]);
   *     });
   *
   * It pinned passthrough on the reasoning, written in the source beside it, that the token was being
   * left "for the caller's unknown-flag handling". `code-worker-command.ts` has no unknown-flag
   * handling — grep it for `unknown`/`did you mean`/an allowlist and there is none — so the token was
   * left for nobody. Measured on the real runtime at round 6's tip, `--spend- 5` and `--spend-=5` each
   * ran 6 model calls with an empty spend trace, byte-identical to passing no spend flag at all.
   * The assertion is not weakened, it is INVERTED: the token that names no flag is now refused.
   */
  it("refuses a malformed `--spend-=` token: it names no flag, and nobody downstream rejects it", () => {
    expect(CODE_WORKER_SPEND_FLAG_PREFIX).toBe("--spend-");
    // A name the CLI does not declare is not shown, whatever ends it: the refusal gives its position, the subcommand
    // being argument 1, so args[0] here is argument 2 (lead ruling 273; at 416d6e089 the = form showed `--spend-`).
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-=5"])).toThrow("does not honor an unrecognised option (argument 2): ");
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-", "5"])).toThrow("does not honor an unrecognised option (argument 2): ");
    expect(() => normalizeCodeWorkerSpendArgv(["--task", "t", "--spend-max-usd", "--spend-"])).toThrow("Expected a value for --spend-max-usd: an unrecognised option (argument 5) reads as another flag, so it sets none.");
  });

  it("passes a garbage value through to the numeric check that already rejects it loudly", () => {
    // `--spend-max-usd=5=6` must not become a quiet no-op: normalization hands `5=6` to `numberArg`,
    // which throws `Expected numeric value`. Proven end-to-end in code-worker-chat-runtime.test.ts.
    expect(normalizeCodeWorkerSpendArgv(["--spend-max-usd=5=6"])).toEqual(["--spend-max-usd", "5=6"]);
    expect(Number.isFinite(Number("5=6"))).toBe(false);
  });

  it("reaches past a `--` separator, because every argv consumer does", () => {
    expect(normalizeCodeWorkerSpendArgv(["--", "--spend-max-usd=5"])).toEqual(["--", "--spend-max-usd", "5"]);
  });
  /**
   * ROUND 5 — the BARE encoding of the same accident, which round 4 left silent. Measured on the
   * real `runCodeWorkerChatRuntime` at round 4's tip (free provider, 11-token ceiling):
   * `--spend-max-tokens 11` blocked on the first call, while `--spend-max-tokens <next flag>`,
   * `--spend-max-tokens ""` and a trailing `--spend-max-tokens` each ran SIX calls with an empty
   * spend trace — identical to passing no spend flag at all — because `valueAfter` returns
   * `undefined` for all three and `codeWorkerSpendBudget` then falls through to the default
   * `{ maxRunTokens: 4_000_000, mode: "warn" }`, which builds no pre-inference ledger.
   */
  it("refuses the bare encoding when an unset shell variable ate the value", () => {
    // `--spend-max-usd $CAP` with $CAP unset and unquoted: the next token is the following flag.
    expect(valueAfter(["--spend-max-usd", "--no-memory"], "--spend-max-usd")).toBeUndefined();
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-max-usd", "--no-memory"]))
      .toThrow(/Expected a value for --spend-max-usd/);
  });

  it("refuses the bare encoding when the value is an empty string", () => {
    // The same accident with the variable quoted: `--spend-max-usd "$CAP"` leaves an empty token.
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-max-tokens", "", "--no-memory"]))
      .toThrow(/Expected a value for --spend-max-tokens/);
  });

  it("refuses the bare encoding when the flag is the last argument", () => {
    expect(() => normalizeCodeWorkerSpendArgv(["--no-memory", "--spend-max-tokens"]))
      .toThrow(/Expected a value for --spend-max-tokens/);
  });

  it("gives both encodings of one accident the same refusal stem", () => {
    // The defect was never that one encoding was wrong: it was that one was loud and one was quiet.
    const bare = (() => { try { normalizeCodeWorkerSpendArgv(["--spend-max-usd"]); return ""; } catch (error) { return (error as Error).message; } })();
    const equals = (() => { try { normalizeCodeWorkerSpendArgv(["--spend-max-usd="]); return ""; } catch (error) { return (error as Error).message; } })();
    expect(bare).toContain("Expected a value for --spend-max-usd");
    expect(equals).toContain("Expected a value for --spend-max-usd");
  });

  it("covers the whole family by prefix in the bare encoding too, not the three names in the row", () => {
    // `--spend-default-ceiling` with its value eaten resolved to the SAME 4,000,000 default it was
    // meant to replace, and the custom-pricing pair both eaten skipped the "requires both" check,
    // so an operator's own rate table silently became the built-in one.
    for (const flag of [
      "--spend-default-ceiling",
      "--spend-input-per-million-usd",
      "--spend-output-per-million-usd",
    ]) {
      expect(() => normalizeCodeWorkerSpendArgv([flag, "--no-memory"])).toThrow(/Expected a value/);
      expect(() => normalizeCodeWorkerSpendArgv([flag])).toThrow(/Expected a value/);
    }
  });

  it("checks EVERY occurrence, not just the one `indexOf` would have found", () => {
    // A well-formed first copy must not vouch for a later one whose value was eaten.
    expect(() => normalizeCodeWorkerSpendArgv(["--spend-max-usd", "5", "--no-memory", "--spend-max-usd"]))
      .toThrow(/Expected a value for --spend-max-usd/);
  });

  it("leaves the switch and every non-family token alone in the bare encoding", () => {
    // `--spend-warn` takes no value, so a token after it belongs to whoever parses positionals; and
    // a well-formed bare pair must pass through byte-for-byte, including a negative or `=`-bearing
    // VALUE, which is the parser's business and not this normalizer's.
    expect(normalizeCodeWorkerSpendArgv(["--spend-warn", "--no-memory"])).toEqual(["--spend-warn", "--no-memory"]);
    expect(normalizeCodeWorkerSpendArgv(["--spend-warn"])).toEqual(["--spend-warn"]);
    expect(normalizeCodeWorkerSpendArgv(["--spend-max-usd", "5", "--model", "gemini-3.5-flash"]))
      .toEqual(["--spend-max-usd", "5", "--model", "gemini-3.5-flash"]);
    expect(normalizeCodeWorkerSpendArgv(["--spend-max-usd", "5=6"])).toEqual(["--spend-max-usd", "5=6"]);
  });
});

/**
 * ROUND 7 — THE MEMBER NOBODY READS. Rounds 4 and 5 made every ENCODING of a declared member loud.
 * What stayed silent was a `--spend-*` token that is not a declared member at all: the normalizer
 * matched the family by PREFIX and `codeWorkerSpendBudget` read it by six string LITERALS, so every
 * name in the gap between those two enumerations was normalized, handed on, and read by nobody.
 *
 * Measured on the real `runCodeWorkerChatRuntime` at round 6's tip (free provider, 11-token ceiling):
 *
 *     --spend-max-tokens 11    -> 1 call,  model.spend_budget.blocked   (the cap fired)
 *     --spend-max-tokenss 11   -> 6 calls, empty spend trace, no error  (a typo)
 *     --spend-max-usdd 5       -> 6 calls, empty spend trace, no error  (a typo)
 *     --spend-maxusd 5         -> 6 calls, empty spend trace, no error  (a typo)
 *     --spend-max-requests 3   -> 6 calls, empty spend trace, no error  (added, never wired)
 *     --spend-ceiling-usd 5    -> 6 calls, empty spend trace, no error  (a name nobody listed)
 *     --spend- 5               -> 6 calls, empty spend trace, no error  (the degenerate name)
 *     no spend flag at all     -> 6 calls, empty spend trace            (the same run, exactly)
 */
describe("the --spend-* family is ONE set, and an unreadable member is refused", () => {
  it("refuses three names nobody listed — the rule is default-deny, not a longer enumeration", () => {
    // Constructed for this test, in neither the declaration nor any round's defect row, and NOT
    // near-typos of a real member: if these are refused it is because they are undeclared, not
    // because an edit-distance suggester recognised them.
    for (const invented of ["--spend-ceiling-usd", "--spend-limit", "--spend-per-day-usd"]) {
      expect(CODE_WORKER_SPEND_FLAG_NAMES).not.toContain(invented);
      expect(() => normalizeCodeWorkerSpendArgv([invented, "5"])).toThrow(/does not honor/);
      expect(() => normalizeCodeWorkerSpendArgv([`${invented}=5`])).toThrow(/does not honor/);
      // And past a `--` separator, where every consumer in this lane still reads tokens.
      expect(() => normalizeCodeWorkerSpendArgv(["--", invented, "5"])).toThrow(/does not honor/);
    }
  });

  it("refuses the typo shapes the residual named, in both encodings", () => {
    for (const typo of ["--spend-max-usdd", "--spend-max-tokenss", "--spend-maxusd", "--spend-max-requests"]) {
      expect(() => normalizeCodeWorkerSpendArgv([typo, "5"])).toThrow(/does not honor/);
      expect(() => normalizeCodeWorkerSpendArgv([`${typo}=5`])).toThrow(/does not honor/);
    }
  });

  it("names the whole family in the refusal, so the operator's next move is to pick the right one", () => {
    const message = (() => {
      try { normalizeCodeWorkerSpendArgv(["--spend-ceiling-usd=5"]); return ""; }
      catch (error) { return (error as Error).message; }
    })();
    // A name the CLI does not declare is not shown, even when `=` ends it: its position is.
    expect(message).toContain("does not honor an unrecognised option (argument 2): ");
    expect(message).not.toContain("ceiling-usd");
    for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) {
      expect(message).toContain(flag);
    }
  });

  it("accepts EXACTLY the declared members — the accepted set is the declaration, iterated", () => {
    // No second list: both loops walk `CODE_WORKER_SPEND_FLAGS`. A member added there is accepted
    // here and read below on the same line of code, which is the whole point of the round-7 repair.
    for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) {
      const argv = CODE_WORKER_SPEND_FLAGS[flag].kind === "switch" ? [flag] : [flag, "7"];
      expect(() => normalizeCodeWorkerSpendArgv(argv)).not.toThrow();
    }
    expect(CODE_WORKER_SPEND_BOOLEAN_FLAGS).toEqual(["--spend-warn"]);
  });

  it("reads a field for every declared member, and only for declared members", () => {
    const values = readCodeWorkerSpendFlags([]) as Record<string, unknown>;
    const declaredFields = CODE_WORKER_SPEND_FLAG_NAMES.map((flag) => CODE_WORKER_SPEND_FLAGS[flag].reads);
    expect(Object.keys(values).sort()).toEqual([...declaredFields].sort());
  });
});

/**
 * The OTHER half of the residual: "a flag added to the family later without being wired". Default-deny
 * cannot see that one — such a flag IS declared — so this table is the guard. It is typed
 * `Record<CodeWorkerSpendFlagName, …>`, so declaring a new member without adding a probe here is a
 * COMPILE error, and the probe must show the member changing the built policy, so a member that is
 * declared, parsed and then never spent fails this test out loud.
 *
 * Stated plainly rather than oversold: this is a test-fixture exhaustiveness check plus a behavioural
 * assertion, not a proof that the policy uses the value correctly.
 */
const PROVIDER_ID = "provider-1";
const WIRED: Record<CodeWorkerSpendFlagName, {
  readonly args: readonly string[];
  readonly read: (policy: ReturnType<typeof codeWorkerSpendPolicy>) => unknown;
  readonly expected: unknown;
}> = {
  "--spend-max-tokens": {
    args: ["--spend-max-tokens", "11"],
    read: (policy) => policy?.maxRunTokens,
    expected: 11,
  },
  "--spend-max-usd": {
    args: ["--spend-max-usd", "5"],
    read: (policy) => policy?.maxRunUsd,
    expected: 5,
  },
  "--spend-default-ceiling": {
    args: ["--spend-default-ceiling", "10"],
    read: (policy) => policy?.maxRunTokens,
    expected: 10,
  },
  "--spend-input-per-million-usd": {
    args: ["--spend-max-usd", "5", "--spend-input-per-million-usd", "1", "--spend-output-per-million-usd", "2"],
    read: (policy) => policy?.priceTable?.[PROVIDER_ID]?.inputPerMillionUsd,
    expected: 1,
  },
  "--spend-output-per-million-usd": {
    args: ["--spend-max-usd", "5", "--spend-input-per-million-usd", "1", "--spend-output-per-million-usd", "2"],
    read: (policy) => policy?.priceTable?.[PROVIDER_ID]?.outputPerMillionUsd,
    expected: 2,
  },
  "--spend-warn": {
    args: ["--spend-max-usd", "5", "--spend-warn"],
    read: (policy) => policy?.mode,
    expected: "warn",
  },
};

function policyFor(args: readonly string[], defaultEnabled = true): ReturnType<typeof codeWorkerSpendPolicy> {
  return codeWorkerSpendPolicy(readCodeWorkerSpendFlags(args), { providerId: PROVIDER_ID, defaultEnabled });
}

describe("every declared member is actually spent by the policy builder", () => {
  it("covers the declaration with no probe missing and none left over", () => {
    expect(Object.keys(WIRED).sort()).toEqual([...CODE_WORKER_SPEND_FLAG_NAMES].sort());
  });

  it("shows each member changing the built policy, so declaring-without-wiring cannot pass", () => {
    // The control removes the flag AND its value. Its outcome may be a different reading or a
    // different refusal — dropping one half of the price pair raises "requires both", which is
    // itself proof the member is read — so both are captured and only inequality is asserted.
    const outcome = (args: readonly string[], read: (typeof WIRED)[CodeWorkerSpendFlagName]["read"]): unknown => {
      try { return { read: read(policyFor(args)) }; }
      catch (error) { return { threw: (error as Error).message }; }
    };
    for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) {
      const probe = WIRED[flag];
      const without = probe.args.filter((token, index) => token !== flag && probe.args[index - 1] !== flag);
      expect(probe.read(policyFor(probe.args)), `${flag} is declared but does not reach the policy`)
        .toEqual(probe.expected);
      expect(outcome(probe.args, probe.read), `${flag} changes nothing: its probe passes without it`)
        .not.toEqual(outcome(without, probe.read));
    }
  });

  it("keeps the policy this lane already enforced, flag for flag", () => {
    // Behaviour parity with the inline builder this replaced — the repair is structural, not a
    // change to what a correctly spelled invocation does.
    expect(policyFor(["--spend-max-tokens", "11"])).toEqual({ maxRunTokens: 11 });
    expect(policyFor(["--spend-max-usd", "5", "--spend-warn"])).toEqual({ maxRunUsd: 5, mode: "warn" });
    expect(policyFor([])).toEqual({ maxRunTokens: 4_000_000, mode: "warn" });
    expect(policyFor(["--spend-default-ceiling", "10"])).toEqual({ maxRunTokens: 10, mode: "warn" });
    expect(policyFor([], false)).toBeUndefined();
    expect(() => policyFor(["--spend-max-usd", "5", "--spend-input-per-million-usd", "1"]))
      .toThrow(/requires both/);
    expect(() => policyFor(["--spend-max-usd", "nope"])).toThrow(/Expected numeric value for --spend-max-usd/);
    expect(() => policyFor(["--spend-max-usd", "5", "--spend-input-per-million-usd", "0", "--spend-output-per-million-usd", "1"]))
      .toThrow(/positive numeric value/);
  });
});
