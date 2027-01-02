import { describe, expect, it } from "vitest";
import { spillCommandOutput, type SpillCommandOutputOptions } from "./command-output-spill.js";
import {
  collapseTerminalProgressAndRepeats,
  extractSalientDiagnosticHunks,
  scoreLineSalience,
} from "./salience-output-compressor.js";
import type { Sandbox } from "./types.js";

const lines = (count: number, make: (index: number) => string): string =>
  Array.from({ length: count }, (_, index) => `${make(index)}\n`).join("");

/** A sandbox that keeps what is written, or refuses to. */
function store(refuses = false) {
  const files = new Map<string, string>();
  const sandbox = {
    writeFile: async (file: string, text: string) => {
      if (refuses) throw new Error("disk is full");
      files.set(file, text);
    },
    listFiles: async () => [...files.keys()],
    readFileBytes: async () => new Uint8Array(),
  } as unknown as Sandbox;
  return { files, sandbox };
}

const OPTIONS: SpillCommandOutputOptions = {
  tool: "shell",
  stream: "stdout",
  budget: 6_000,
  readToolName: "file_read",
  readLimitBytes: 1_000_000,
  salienceCompression: true,
};

describe("an output that fits its budget", () => {
  it.each([
    ["numbers", lines(20, (i) => String((i * 7919) % 1000))],
    ["similar lines", lines(30, (i) => `Unpacking lib-${i} (1.0.${i})`)],
    ["lines that end with a carriage return only", "first\rsecond\rthird\n"],
    ["Windows line endings", "a\r\nb\rc\r\n"],
  ])("comes back byte for byte: %s", async (_name, output) => {
    const { sandbox, files } = store();
    expect(await spillCommandOutput(sandbox, output, OPTIONS)).toEqual({ text: output });
    expect(files.size).toBe(0);
  });
});

describe("a long output of repeated lines", () => {
  const output = `start\n${lines(900, () => "Unpacking lib (1.0.0)")}error: disk quota\n`;

  it("is shortened, and what was left out is counted and saved", async () => {
    const { sandbox, files } = store();
    const { text, savedTo } = await spillCommandOutput(sandbox, output, OPTIONS);
    expect(text).toContain("what repeats exactly is left out where a mark says so.");
    expect(text).toContain("[… the line above 899 times more, lines 3-901 …]");
    expect(text).toContain(`Full output saved to ${savedTo}`);
    expect(text).toContain("error: disk quota");
    expect(files.get(savedTo!)).toBe(output);
    expect(text.length).toBeLessThan(600);
  });

  it("does not call it full when the sandbox had cut it", async () => {
    const { text } = await spillCommandOutput(store().sandbox, output, {
      ...OPTIONS,
      writtenBytes: output.length + 5,
    });
    expect(text).toContain("What the sandbox kept is saved to");
    expect(text).toContain(`of the ${output.length + 5} bytes the command wrote`);
  });

  it("says so when it cannot be saved", async () => {
    const { text, savedTo } = await spillCommandOutput(store(true).sandbox, output, OPTIONS);
    expect(savedTo).toBeUndefined();
    expect(text).toContain("Saving the full output failed (disk is full)");
  });

  it("is saved without secrets when results are redacted", async () => {
    const secret = `sk-ant-api03-${"a1B2".repeat(20)}`;
    const { sandbox, files } = store();
    const { savedTo } = await spillCommandOutput(sandbox, `key ${secret}\n${output}`, {
      ...OPTIONS,
      redactSecrets: true,
    });
    expect(files.get(savedTo!)).toContain("Unpacking lib (1.0.0)");
    expect(files.get(savedTo!)).not.toContain(secret);
  });

  it("does not take lines of numbers for repeated ones", () => {
    const numbers = lines(40, (i) => `${i * 3} ${i}.5`);
    expect(collapseTerminalProgressAndRepeats(numbers).text).toBe(numbers);
    expect(
      collapseTerminalProgressAndRepeats(lines(40, () => "-----")).repetitiveLinesCollapsed,
    ).toBe(39);
  });
});

describe("which lines count as failures", () => {
  it.each([
    "ValueError: boom",
    "java.lang.NullPointerException: x",
    "Traceback (most recent call last):",
    "src/a.ts(3,1): error TS2345: no",
    "error[E0308]: mismatched types",
    "error: could not compile `app`",
    "thread 'main' panicked at src/main.rs:3:5:",
    "FAILED tests/test_a.py::test_b - assert 1 == 2",
    "--- FAIL: TestParse (0.00s)",
    "E       assert 1 == 2",
    "not ok 3 - parses",
    "=== 1 failed, 20 passed in 0.12s ===",
    "2 failed, 3 passed",
    "Tests: failures: 2, passed",
    "collect2: fatal error: ld returned 1",
  ])("%s", (line) => expect(scoreLineSalience(line)).toBeGreaterThanOrEqual(20));

  it.each([
    "test parse::error_on_empty ... ok",
    "ok 12 - raises an error: bad input",
    "✓ handles error: timeout (3 ms)",
    "tests/test_error.py::test_exception PASSED",
    "[ OK ] fatal: is reported",
    "[       OK ] Parser.RaisesError (0 ms)",
    "0 errors, 0 failed",
    "compiled src/error.ts",
    "copied lib/exception/failed.js",
    "",
  ])("not: %s", (line) => expect(scoreLineSalience(line)).toBeLessThan(10));

  it("takes a doubtful line for less than a failure and more than nothing", () => {
    const score = scoreLineSalience("retrying, the connection failed");
    expect(score).toBeGreaterThanOrEqual(10);
    expect(score).toBeLessThan(20);
  });
});

describe("the excerpt of what was omitted", () => {
  const excerpt = (text: string, maxSalienceChars: number) =>
    extractSalientDiagnosticHunks(text, 0, text.length, { maxSalienceChars }).text;

  it("finds the one failure among hundreds of passing tests that speak of errors", () => {
    const passing = (from: number) =>
      lines(400, (i) => `test case ${i + from}: error handling failed path ${i} ... ok`);
    const trace =
      'Traceback (most recent call last):\n  File "a.py", line 3, in f\n    g()\nValueError: boom\n';
    const text = excerpt(passing(0) + trace + passing(400), 1_500);
    expect(text).toContain("L401: Traceback");
    expect(text).toContain("L404: ValueError: boom");
  });

  it("keeps the first failure and the last when not all fit", () => {
    const report = (i: number) =>
      `error[E03${10 + i}]: mismatched types ${"x".repeat(150)}\n  --> src/m${i}.rs:10:5\n   |\n10 |  let a;\n   |      ^\n\n`;
    const text = excerpt(
      lines(50, (i) => `filler ${i}`) +
        Array.from({ length: 30 }, (_, i) => report(i)).join("") +
        "error: could not compile `app` due to 30 previous errors\n",
      1_500,
    );
    expect(text).toContain("error[E0310]");
    expect(text).toContain("|      ^");
    expect(text).toContain("could not compile `app`");
    expect(text.length).toBeLessThanOrEqual(1_500);
  });

  it("accounts for every line and byte that it does not show", () => {
    const text = `zwölf\n${lines(30, (i) => `plain ${i} é`)}error: one\n${lines(40, (i) => `more ${i}`)}error: two\n${lines(5, () => "end")}`;
    const shown = excerpt(text, 700);
    const gaps = [...shown.matchAll(/\[… (\d+) lines, (\d+) bytes not shown …\]/gu)].map((gap) => [
      Number(gap[1]),
      Number(gap[2]),
    ]);
    const numbered = [...shown.matchAll(/^L(\d+): (.*)$/gmu)];
    for (const [, number, line] of numbered)
      expect(text.split("\n")[Number(number) - 1]).toBe(line);
    const shownBytes = numbered.reduce(
      (sum, [, , line = ""]) => sum + Buffer.byteLength(line) + 1,
      0,
    );
    expect(gaps).toHaveLength(3);
    expect(gaps.reduce((sum, [, bytes = 0]) => sum + bytes, 0) + shownBytes).toBe(
      Buffer.byteLength(text),
    );
  });

  it("numbers no line after its last line break: that one is in the tail", () => {
    const text = `${lines(30, (i) => `plain ${i}`)}error: last\n`;
    const shown = excerpt(text, 700);
    expect(shown.split("\n").at(-1)).toBe("L31: error: last");
    expect(shown).toContain("[… 28 lines, ");
  });

  it("never passes its limit and always shows something, at any limit", () => {
    const text = lines(200, (i) =>
      i % 7 === 0 ? `error: number ${i} ${"y".repeat(i * 5)}` : `line ${i}`,
    );
    for (let limit = 120; limit < 3_300; limit += 61) {
      const shown = excerpt(text, limit);
      expect(shown.length).toBeLessThanOrEqual(limit);
      expect(shown).toContain("error: number");
    }
  });

  it("is made quickly from a very large output", () => {
    const text = lines(150_000, (i) =>
      i % 3 === 0 ? `error: ${i} in a.b.c/d.e` : `a.b/ok done ${i} ... ok`,
    );
    const start = performance.now();
    excerpt(text, 3_200);
    collapseTerminalProgressAndRepeats(text);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("a long output with a failure in its middle", () => {
  it("shows its start, the failure and its end, and where the rest is", async () => {
    const { sandbox, files } = store();
    const word = (i: number) =>
      `step ${"abcdefghij"[i % 10]}${"klmnopqrst"[(i * 7) % 10]} ${"w".repeat(30 + (i % 9))}`;
    const output = `$ make all\n${lines(300, word)}src/a.c:7:3: error: 'x' undeclared\n${lines(300, word)}make: *** [all] Error 2\n`;
    const { text, savedTo } = await spillCommandOutput(sandbox, output, OPTIONS);
    expect(text).toContain("$ make all");
    expect(text).toContain("L302: src/a.c:7:3: error: 'x' undeclared");
    expect(text).toContain("make: *** [all] Error 2");
    expect(text).toContain(savedTo);
    expect(files.get(savedTo!)).toBe(output);
    expect(text.length).toBeLessThan(6_000 * 1.25 + 900);
  });
});
