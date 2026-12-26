import { describe, expect, it } from "vitest";
import { stepEnd } from "./step-words.js";

const failed = (output: string) =>
  stepEnd(
    { id: "c", name: "shell", state: "failed", detail: "npm test", output, summary: "exit 1" },
    () => undefined,
  );

describe("why a command failed", () => {
  it.each([
    [
      "node, a module that is missing",
      [
        "node:internal/modules/cjs/loader:1228",
        "  throw err;",
        "  ^",
        "",
        "Error: Cannot find module './total.js'",
        "Require stack:",
        "- /work/shop/index.js",
        "    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)",
        "  code: 'MODULE_NOT_FOUND',",
        "  requireStack: []",
        "}",
        "",
        "Node.js v22.18.0",
      ],
      ["Error: Cannot find module './total.js'", "Require stack:", "- /work/shop/index.js"],
    ],
    [
      "node, the line of the program stands above the message",
      [
        "/work/a.js:3",
        '    throw new TypeError("no total");',
        "    ^",
        "",
        "TypeError: no total",
        "    at a.js:3:11",
      ],
      ["    ^", "TypeError: no total", "    at a.js:3:11"],
    ],
    [
      "python",
      [
        "Traceback (most recent call last):",
        '  File "/work/a.py", line 9, in total',
        '    raise ValueError("no price")',
        "ValueError: no price",
      ],
      [
        '  File "/work/a.py", line 9, in total',
        '    raise ValueError("no price")',
        "ValueError: no price",
      ],
    ],
    [
      "typescript",
      [
        "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "",
        "Found 1 error.",
      ],
      [
        "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "Found 1 error.",
      ],
    ],
    [
      "rust, in colour",
      [
        "   Compiling shop v0.1.0",
        "\u001b[31merror[E0308]\u001b[0m: mismatched types",
        " --> src/main.rs:4:5",
      ],
      ["   Compiling shop v0.1.0", "error[E0308]: mismatched types", " --> src/main.rs:4:5"],
    ],
    [
      "tests: a count of zero and the name of a file are no reason",
      [
        "✓ src/ErrorBoundary.test.tsx (3 tests)",
        "✓ src/Error.tsx",
        "unit: 12 passed, 0 failed",
        "lint: no errors",
        "✗ adds the tax",
        "AssertionError: expected 19 to be 21",
      ],
      ["lint: no errors", "✗ adds the tax", "AssertionError: expected 19 to be 21"],
    ],
    [
      "node --test: a test that passed is no reason, whatever its name says",
      [
        "✔ throws TypeError on text (0.4ms)",
        "✔ adds two numbers (0.2ms)",
        "✖ keeps the list as it was (1.1ms)",
        "ℹ tests 3",
        "ℹ pass 2",
        "ℹ fail 1",
      ],
      ["✖ keeps the list as it was (1.1ms)", "ℹ tests 3", "ℹ pass 2"],
    ],
    [
      "vitest",
      [
        " ✓ src/upload.test.ts > shows a failed upload 3ms",
        " × src/cart.test.ts > adds the tax 5ms",
        "   → expected 119 to be 118",
        "",
        " FAIL  src/cart.test.ts > adds the tax",
        "AssertionError: expected 119 to be 118",
      ],
      [
        " × src/cart.test.ts > adds the tax 5ms",
        "   → expected 119 to be 118",
        " FAIL  src/cart.test.ts > adds the tax",
      ],
    ],
    [
      "jest",
      [
        "PASS src/errors.test.js",
        "  ✓ returns an Error for null (2 ms)",
        "FAIL src/sum.test.js",
        "  ● sum › adds",
        "    Expected: 3",
        "    Received: 4",
      ],
      ["FAIL src/sum.test.js", "  ● sum › adds", "    Expected: 3"],
    ],
    [
      "pytest",
      [
        "test_login.py::test_failed_login PASSED     [ 33%]",
        "test_cart.py::test_total FAILED     [100%]",
        ">       assert total([1]) == 2",
        "E       assert 1 == 2",
      ],
      [
        "test_cart.py::test_total FAILED     [100%]",
        ">       assert total([1]) == 2",
        "E       assert 1 == 2",
      ],
    ],
    [
      "go",
      [
        "--- PASS: TestFailed (0.00s)",
        "=== RUN   TestSum",
        "--- FAIL: TestSum (0.00s)",
        "FAIL",
        "exit status 1",
      ],
      ["--- FAIL: TestSum (0.00s)", "FAIL", "exit status 1"],
    ],
    [
      "cargo",
      [
        "test parse::returns_error ... ok",
        "test a_failed_read_is_told ... ok",
        "test sum ... FAILED",
        "failures:",
        "---- sum stdout ----",
      ],
      ["test sum ... FAILED", "failures:", "---- sum stdout ----"],
    ],
    [
      "TAP",
      [
        "ok 1 - gives an Error back",
        "ok 2 - failed request is sent again",
        "not ok 3 - adds",
        "  ---",
        "  error: 'should be equal'",
      ],
      ["not ok 3 - adds", "  ---", "  error: 'should be equal'"],
    ],
    [
      "npm, also inside docker",
      [
        "#5 3.1 npm warn deprecated old@1.0.0",
        "#5 9.9 npm error code ERESOLVE",
        "#5 9.9 npm error ERESOLVE unable to resolve dependency tree",
        "#5 9.9 npm error",
      ],
      [
        "#5 9.9 npm error code ERESOLVE",
        "#5 9.9 npm error ERESOLVE unable to resolve dependency tree",
        "#5 9.9 npm error",
      ],
    ],
    [
      "the words `failed`",
      ["step 1 done", "Migration 0042 failed, rolled back", "cleaning up", "done", "bye"],
      ["Migration 0042 failed, rolled back", "cleaning up", "done"],
    ],
    [
      "nothing says it: its last lines",
      ["one", "two", "three", "bash: line 1: nosuch: command not found"],
      ["two", "three", "bash: line 1: nosuch: command not found"],
    ],
    [
      "what Omega wrote into a long output is no reason",
      [
        "[Output too long to show whole: 90 chars omitted. Saving the full output failed (EACCES); rerun it.]",
        "first",
        "[… 90 chars omitted (lines 2-9 of 12) …]",
        "last",
      ],
      ["first", "[… 90 chars omitted (lines 2-9 of 12) …]", "last"],
    ],
  ])("%s", (_name, output, tail) => {
    expect(failed(output.join("\n")).tail).toEqual(tail);
  });

  it("says the reason in the row of the step, and the last line when there is none", () => {
    expect(failed("Error: no such table\nat a.js\n}").result).toBe("Error: no such table");
    expect(failed("$ node a.js\nTypeError: no total\n    at a.js:3").result).toBe(
      "TypeError: no total",
    );
    expect(failed("one\ntwo").result).toBe("two");
  });
});
