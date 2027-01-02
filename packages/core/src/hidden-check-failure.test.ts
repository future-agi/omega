// A check behind a pipe or a `;` that failed although the line exited 0 is no verified checkpoint for the budget controller.
import { describe, expect, it } from "vitest";
import { extractTurnTelemetryForPid } from "./clth-headless-policy.js";

function verified(command: string, stdout: string, stderr = ""): boolean {
  const call = { id: "c1", name: "shell", arguments: { command } };
  const result = {
    id: "c1",
    name: "shell",
    ok: true,
    content: { exitCode: 0, timedOut: false, stdout, stderr },
  };
  return extractTurnTelemetryForPid([{ call, result, isError: false, isReadOnly: false }])
    .verifiedCheckpoint;
}

describe("a check whose exit code the line hides", () => {
  it.each([
    ["pytest -q | tail -5", "F.\n1 failed, 1 passed in 0.10s\n"],
    ["pytest -q || true", "ERROR tests/test_a.py\n1 error in 0.10s\n"],
    ["cd app && go test ./... 2>&1 | tail -5", "ok  \tx/a\t0.002s\nFAIL\tx/b\t0.002s\nFAIL\n"],
    ["npm test; echo done", "# pass 1\n# fail 1\nnot ok 2 - b\ndone\n"],
    ["cargo test | tail -3", "test result: FAILED. 1 passed; 1 failed\n"],
    ["npx tsc --noEmit | head -20", "src/a.ts(1,2): error TS2322: Type 'string'\n"],
    ["python -m unittest | tail -3", "", "Ran 2 tests in 0.001s\n\nFAILED (failures=1)\n"],
  ])("is not verified when its output reports a failure: %s", (command, stdout, stderr = "") => {
    expect(verified(command, stdout, stderr)).toBe(false);
  });

  it.each([
    ["pytest -q | tail -5", "2 passed in 0.10s\n"],
    ["go test ./... 2>&1 | tail -5", "ok  \tx/a\t0.002s\n"],
    ["cargo test; echo done", "test result: ok. 4 passed; 0 failed; 0 ignored\ndone\n"],
    ["npm test 2>&1 | tail -20", "# pass 2\n# fail 0\n"],
    ["npx eslint src | tail -2", "0 errors, 2 warnings\n"],
  ])("is verified as before when it does not: %s", (command, stdout) => {
    expect(verified(command, stdout)).toBe(true);
  });

  it("is judged by its exit code alone when the line does not hide it", () => {
    // The word is in what a passing run printed.
    expect(verified("pytest -q -s", "handled 3 failed logins\n2 passed in 0.10s\n")).toBe(true);
    expect(
      verified(
        "set -o pipefail; pytest -q -s | tail -5",
        "handled 3 failed logins\n2 passed in 0.10s\n",
      ),
    ).toBe(true);
  });

  it("leaves a line it cannot follow as it was", () => {
    expect(verified("for f in a b; do pytest $f; done", "1 failed in 0.10s\n")).toBe(true);
  });
});
