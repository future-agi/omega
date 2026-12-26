import { describe, expect, it } from "vitest";
import { readTestOutput } from "./test-counts.js";

describe("the numbers of a test program", () => {
  it.each([
    [
      "vitest",
      " Test Files  1 failed | 3 passed (4)\n      Tests  2 failed | 12 passed | 3 skipped (17)\n   Duration  1.2s",
      2,
      14,
    ],
    [
      "vitest, all well",
      " Test Files  4 passed (4)\n      \u001b[2mTests\u001b[22m  14 passed (14)\n",
      0,
      14,
    ],
    [
      "vitest in two packages",
      "a test:      Tests  1 failed | 2 passed (3)\nb test:      Tests  5 passed (5)\n",
      1,
      8,
    ],
    [
      "jest",
      "Test Suites: 1 failed, 1 passed, 2 total\nTests:       2 failed, 12 passed, 14 total\nSnapshots:   0 total",
      2,
      14,
    ],
    [
      "node",
      "# tests 14\n# suites 0\n# pass 12\n# fail 2\n# cancelled 0\n# skipped 0\n# todo 0",
      2,
      14,
    ],
    [
      "node, its other form",
      "\u2139 tests 3\n\u2139 pass 3\n\u2139 fail 0\n\u2139 cancelled 0",
      0,
      3,
    ],
    [
      "pytest",
      "FAILED tests/test_a.py::test_x - assert 1 == 2\n=== 2 failed, 12 passed, 1 warning in 0.12s ===",
      2,
      14,
    ],
    ["pytest -q", "..............\n14 passed in 0.03s\n", 0, 14],
    [
      "cargo",
      "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured\ntest result: FAILED. 9 passed; 2 failed; 0 ignored;",
      2,
      14,
    ],
    ["unittest", "Ran 14 tests in 0.001s\n\nFAILED (failures=1, errors=1)\n", 2, 14],
    ["unittest, all well", "Ran 1 test in 0.001s\n\nOK\n", 0, 1],
    ["rspec", "14 examples, 2 failures\n", 2, 14],
    ["phpunit", "Tests: 14, Assertions: 30, Errors: 1, Failures: 1.", 2, 14],
    ["phpunit, all well", "OK (14 tests, 30 assertions)", 0, 14],
    [
      "Maven",
      "[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.1 s\n[ERROR] Tests run: 15, Failures: 2, Errors: 0, Skipped: 1",
      2,
      14,
    ],
    [
      "dotnet",
      "Failed!  - Failed:     2, Passed:    12, Skipped:     0, Total:    14, Duration: 5 ms",
      2,
      14,
    ],
    ["mocha", "  12 passing (20ms)\n  2 failing\n\n  1) cart", 2, 14],
    ["playwright", "  2 failed\n    a.spec.ts\n  12 passed (3.1s)", 2, 14],
    ["bun", " 12 pass\n 2 fail\n 20 expect() calls\nRan 14 tests across 3 files. [50.00ms]", 2, 14],
    [
      "go",
      "--- FAIL: TestTotal (0.00s)\n    cart_test.go:9\nFAIL\nFAIL\tshop/cart\t0.004s",
      1,
      undefined,
    ],
    ["only the failed ones", "  1 failed\n", 1, undefined],
    ["go, all well", "ok  \tshop/cart\t0.004s\nok  \tshop/till\t(cached)", 0, undefined],
  ])("%s", (_, output, failed, ran) => {
    expect(readTestOutput(output).counts).toMatchObject({ failed, ran });
  });

  it.each([
    "",
    "3 errors found",
    'Missing script: "test"',
    "No test files found, exiting with code 1",
    "Ran 0 tests in 0.000s\n\nOK",
    "the tests passed",
    "I fixed 3 tests, 12 passed before",
    "# pass 0\n# fail 0",
    "FAIL\tshop/cart [build failed]",
  ])("says nothing for %j", (output) => {
    expect(readTestOutput(output).counts).toBeUndefined();
  });

  it.each([
    ["playwright", "  12 passed (4.1s)", false],
    ["mocha", "  12 passing (20ms)", false],
    ["go", "ok  \tshop/cart\t0.004s", false],
    [
      "cargo that goes on",
      "test result: ok. 4 passed; 0 failed; 0 ignored;\nerror: 1 target failed:\n    `--lib`",
      false,
    ],
    [
      "a program that died behind its numbers",
      "# pass 3\n# fail 0\nSegmentation fault (core dumped)",
      false,
    ],
    [
      "without memory",
      "# pass 3\n# fail 0\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
      false,
    ],
    ["ended from outside", "=== 14 passed in 0.12s ===\nKilled", false],
    [
      "turbo",
      " Test Files  1 passed (1)\n      Tests  3 passed (3)\n Failed:    web#test\n ERROR  run failed: command  exited (1)",
      false,
    ],
    ["bun", " 3 pass\n 0 fail\nRan 3 tests across 1 file. [5.00ms]", true],
    ["node", "# tests 3\n# pass 3\n# fail 0\n# cancelled 0", true],
    ["pytest", "=== 14 passed in 0.12s ===", true],
    ["pytest, one file did not load", "=== 12 passed, 1 error in 0.12s ===", false],
    ["cargo", "test result: ok. 3 passed; 0 failed; 0 ignored;", true],
    [
      "cargo, a part does not build",
      "error: could not compile `shop`\ntest result: ok. 3 passed; 0 failed;",
      false,
    ],
    [
      "go, one package does not build",
      "ok  \tshop/cart\t0.004s\nFAIL\tshop/till [build failed]\nFAIL",
      false,
    ],
    ["vitest without its line of files", "      Tests  3 passed (3)", false],
    [
      "rspec, a file did not load",
      "3 examples, 0 failures, 1 error occurred outside of examples",
      false,
    ],
    ["bun, an error between the tests", " 3 pass\n 0 fail\n 1 error", false],
    ["Maven", "Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE", false],
    [
      "too little covered",
      " Test Files  1 passed (1)\n      Tests  3 passed (3)\nERROR: Coverage for lines (70%) does not meet global threshold (80%)",
      false,
    ],
    [
      "pnpm in several packages",
      " Test Files  1 passed (1)\n      Tests  3 passed (3)\n ELIFECYCLE  Test failed.",
      false,
    ],
  ])("whether the output alone proves it: %s", (_, output, proves) => {
    expect(readTestOutput(output).provesPass).toBe(proves);
  });

  it("adds up what several packages and programs say", () => {
    const node = (pass: number, fail: number): string => `# pass ${pass}\n# fail ${fail}\n`;
    expect(readTestOutput(node(0, 2) + node(2, 0)).counts).toEqual({
      failed: 2,
      ran: 4,
      skipped: 0,
    });
    const vitest = " Test Files  1 passed (1)\n      Tests  5 passed (5)\n";
    expect(readTestOutput(`${vitest}2 failed, 3 passed in 0.1s`).counts).toMatchObject({
      failed: 2,
      ran: 10,
    });
    expect(readTestOutput(" Test Files  2 failed | 1 passed (3)\n").failedFiles).toBe(2);
  });

  it("a long output takes no long time", () => {
    const from = performance.now();
    for (const line of ["\n", " ", "Tests ", "ok  ", "1 ", "a line of a test\n", "# pass 1\n"])
      readTestOutput(line.repeat(600_000 / line.length));
    expect(performance.now() - from).toBeLessThan(3_000);
  });
});
