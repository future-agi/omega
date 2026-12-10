/**
 * P-POLL B2 close-out (R57-1), @omega/sandbox-hosted-provider: the hosted shell's checks (shell.ts), the env-name check
 * B2.md (B2.5 (a)) lists as a HIGH candidate (`assertEnvKey`, `ENV_KEY`) and the two in the same wrapper that decide
 * what runs and what a run reports: the POSIX quoting every argv word, path and nonce goes through (`shq`), and the
 * framed-output parser (`parseExecOutput`). With `RegExp.prototype.test`, `[Symbol.replace]` or `exec` replaced, an env
 * name with a `;` was accepted, a word with a `'` left its quotes (so the rest of it ran as shell), and a failed
 * command was read back with the exit code the replacement chose.
 *
 * Each case runs on a clean RegExp.prototype first (the control, pinned), then with the one pattern's method replaced
 * (only for that pattern's source), restores it, and expects the clean answer again. At 706c56c75 every replaced half
 * answers what the replacement says; here none does. The process does not call hardenIntrinsics() (R57-2).
 */
import { describe, expect, it } from "vitest";
import { assertEnvKey, parseExecOutput, shq } from "./shell.js";

const CONTROL = "control, clean RegExp.prototype";
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const sourceOf = (pattern: RegExp): string => sourceGetter.call(pattern) as string;

function whileForged<T>(method: "test" | "exec" | typeof Symbol.replace, matches: (source: string) => boolean,
  answer: (value: string) => unknown, run: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(RegExp.prototype, method)!;
  const original = saved.value as (this: RegExp, ...args: unknown[]) => unknown;
  Object.defineProperty(RegExp.prototype, method, {
    ...saved,
    value: function forged(this: RegExp, value: string, ...rest: unknown[]) {
      return matches(sourceOf(this)) ? answer(value) : original.call(this, value, ...rest);
    }
  });
  try {
    return run();
  } finally {
    Object.defineProperty(RegExp.prototype, method, saved);
  }
}
const outcome = (run: () => unknown): string => {
  try {
    run();
    return "accepted";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("R57-1: the hosted sandbox wrapper's shell checks (shell.ts)", () => {
  it("assertEnvKey refuses a name with a shell metacharacter when RegExp.prototype.test accepts it", () => {
    const clean = outcome(() => assertEnvKey("BAD;touch /tmp/x"));
    expect(clean, CONTROL).toBe('Invalid environment variable name: "BAD;touch /tmp/x"');
    const forged = whileForged("test", (source) => source === "^[A-Za-z_][A-Za-z0-9_]*$", () => true, () => outcome(() => assertEnvKey("BAD;touch /tmp/x")));
    expect(forged).toBe(clean);
  });
  it("shq keeps a quote inside its quoting when RegExp.prototype[Symbol.replace] returns the word unchanged", () => {
    const word = "x'; rm -rf -- /work; echo '";
    const clean = shq(word);
    expect(clean, CONTROL).toBe("'x'\\''; rm -rf -- /work; echo '\\'''");
    const forged = whileForged(Symbol.replace, (source) => source === "'", (value) => value, () => shq(word));
    expect(forged).toBe(clean);
  });
  it("parseExecOutput reads the exit code the wrapper printed when RegExp.prototype.exec answers another", () => {
    const nonce = "n0nce";
    const output = [`${nonce}:EXIT:3`, `${nonce}:OUTSIZE:0`, `${nonce}:ERRSIZE:0`, `${nonce}:OUT:`, `${nonce}:ERR:`].join("\n");
    const clean = parseExecOutput(nonce, output);
    expect(clean?.exitCode, CONTROL).toBe(3);
    const forged = whileForged("exec", (source) => source === `^${nonce}:EXIT:(.*)$`,
      (value) => Object.assign([`${nonce}:EXIT:0`, "0"], { index: 0, input: value, groups: undefined }), () => parseExecOutput(nonce, output));
    expect(forged).toEqual(clean);
  });
});
