import { afterEach, describe, expect, it, vi } from "vitest";

import { hideCredentialValues } from "./credential-spans.js";

/** Characters read while a text is masked, counted by the patterns that read them: the same on every machine. */
const count = vi.hoisted(() => ({ read: 0 }));

vi.mock("../own-fields.js", async (importOriginal) => {
  const own = await importOriginal<typeof import("../own-fields.js")>();
  return {
    ...own,
    regExpTest: (pattern: RegExp, text: string): boolean => {
      count.read += 1;
      return own.regExpTest(pattern, text);
    },
    regExpExec: (pattern: RegExp, text: string): RegExpExecArray | null => {
      const from = pattern.lastIndex;
      const found = own.regExpExec(pattern, text);
      count.read += found === null ? 1 : found.index - from + found[0].length;
      return found;
    },
  };
});

const native = { test: RegExp.prototype.test, replace: String.prototype.replace };
const ONE_KIND = /^\^\[[^\]]*\]\+\$$/u;

/** A pattern that is not tied to the start reads the whole text; a run of one kind of character is read to its end. */
function readBy(pattern: RegExp, text: string): number {
  if (pattern.global || !pattern.source.startsWith("^")) return text.length;
  if (!native.test.call(ONE_KIND, pattern.source)) return 1;
  return new RegExp(pattern.source.slice(0, -1), "u").exec(text)?.[0].length ?? 1;
}

function stepsFor(text: string, platform: NodeJS.Platform): number {
  count.read = 0;
  vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, text: string) {
    count.read += readBy(this, text);
    return native.test.call(this, text);
  });
  vi.spyOn(String.prototype, "replace").mockImplementation(function (
    this: string,
    pattern: unknown,
    shown: unknown,
  ) {
    if (pattern instanceof RegExp) count.read += readBy(pattern, String(this));
    return Reflect.apply(native.replace, this, [pattern, shown]) as string;
  });
  hideCredentialValues(text, platform);
  vi.restoreAllMocks();
  return count.read;
}

afterEach(() => vi.restoreAllMocks());

describe("a long word", () => {
  it.each([
    ["form 1", "a://b:c@"],
    ["form 2", "a://b:c@,"],
    ["form 3", "a://b:$c@"],
    ["form 4", "a://b:$'c@"],
    ["form 5", "TOKEN=x;"],
    ["form 6", "token=$("],
    ["form 7", "token=1;"],
    ["form 8", "token_cmd="],
    ["form 9", "token_cmd='x'"],
    ["form 10", "token_cmd=x;"],
  ])("costs the same for each further part: %s", (_name, part) => {
    for (const platform of ["linux", "win32"] as const) {
      const steps = (times: number): number => stepsFor(part.repeat(times), platform);
      expect(steps(100)).toBeGreaterThan(part.length * 100); // the reading is counted
      // Each further one costs the same, however many come before it.
      expect(steps(400) - steps(200)).toBeLessThanOrEqual(2 * (steps(200) - steps(100)));
    }
  });
});

const KEY = ["Zq8vT3bLm2Xr", "7Kp1Wn5Yc9Hd"].join("");
const CASES: ReadonlyArray<readonly [text: string, shown: string]> = [
  ["a://b:c@a://b:c@h", "a://[redacted]@a://[redacted]@h"],
  ["a://b:c@d;a://b:e@h && echo ok", "a://[redacted]@d;a://[redacted]@h && echo ok"],
  ["a://b:'c@h' a://b:e@h", "a://[redacted]@h' a://[redacted]@h"],
  ["a://b:$'c'd@h", "a://[redacted]@h"],
  ["a://b:c\\@h", "a://[redacted]@h"],
  ["TOKEN=x;TOKEN=y;echo ok", "TOKEN=[redacted];TOKEN=[redacted];echo ok"],
  ["TOKEN=x;TOKEN=1;TOKEN='y z';echo", "TOKEN=[redacted];TOKEN=1;TOKEN=[redacted]';echo"],
  ["token=$(cat f);token=x", "token=$(cat f);token=[redacted]"],
  ["token_cmd=token_cmd=token=x", "token_cmd=token_cmd=token=[redacted]"],
  [`token_cmd=token_cmd=${KEY}`, "token_cmd=[redacted]"],
  [`token_cmd=a;token_cmd=b;token_cmd=${KEY}`, "token_cmd=a;token_cmd=b;token_cmd=[redacted]"],
  ['token_cmd="token_cmd="token=x', 'token_cmd="token_cmd="token=[redacted]'],
  ["token_cmd='x'token_cmd='token=y'", "token_cmd='x'token_cmd='token=[redacted]'"],
  [`token_cmd=${"0123456789abcdef".repeat(2)}`, "token_cmd=[redacted]"],
  ['the token_cmd="unclosed token=x', 'the token_cmd="unclosed token=[redacted]'],
];

describe("what is hidden in a long word", () => {
  it.each(CASES)("%s", (text, shown) => {
    expect(hideCredentialValues(text, "linux")).toBe(shown);
  });
});
