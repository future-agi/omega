import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  composeProperty,
  createExecutedAdversarialVerifier,
  parseContract,
  verifyAgainstSpec,
  type SpecExecResult,
  type SpecProperty
} from "./spec-grounded-verify.js";

// Run the actual composed Bash -> Python -> command path. Bash and Python are required:
// missing interpreters must fail these tests, not silently remove the regression cases.
// On Debian/Ubuntu, /bin/sh is dash, so the [[ cases expose Python's implicit shell directly.
describe("verification property shell semantics", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "omega-verification-shell-")));
    writeFileSync(join(workspace, "out.txt"), "synthetic output\n");
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  function execute(command: string, timeoutMs = 20_000): SpecExecResult {
    const result = spawnSync("bash", ["-c", command], {
      cwd: workspace,
      encoding: "utf8",
      timeout: timeoutMs,
      // Use the test workspace and the Python on PATH, not a caller's virtualenv or Bash startup file.
      env: { ...process.env, VIRTUAL_ENV: "", BASH_ENV: "" }
    });
    if (result.error) throw result.error;
    if (result.status === null) throw new Error(`Bash did not exit normally: ${result.signal}`);
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
  }

  function runProperty(property: SpecProperty): SpecExecResult {
    return execute(composeProperty(property, workspace, true, workspace));
  }

  function expectPassed(result: SpecExecResult): void {
    expect(result.exitCode, result.stdout + (result.stderr ?? "")).toBe(0);
    expect(result.stdout).toMatch(/^OMEGA_V_OK$/m);
    expect(result.stdout).not.toContain("OMEGA_V_PROP_FAIL");
    expect(result.stdout).not.toContain("OMEGA_V_INSUFFICIENT");
  }

  it("runs a Bash-only [[ check on a nonempty deliverable", () => {
    expectPassed(runProperty({ kind: "runs", command: "[[ -s out.txt ]]" }));
  });

  it("starts Bash in its normal mode, not sh compatibility mode", () => {
    // Also catches the defect on macOS, where /bin/sh is Bash in POSIX mode rather than dash.
    expectPassed(runProperty({
      kind: "runs",
      command: '[[ -n "$BASH_VERSION" ]] && ! shopt -qo posix'
    }));
  });

  it("feeds stdin to a Bash io_example driver and compares its output", () => {
    expectPassed(runProperty({
      kind: "io_example",
      driver: 'read -r -a words; [[ ${words[0]} == shell ]] && printf "%s\\n" "${words[1]}"',
      input: "shell ready\n",
      expectedOutput: "ready\n"
    }));
  });

  for (const kind of ["image_similarity", "browser_assert"] as const) {
    for (const phase of ["build", "run"] as const) {
      it(`uses Bash for the ${kind} ${phase} command`, () => {
        const commands = {
          [phase]: `[[ -s out.txt ]] && printf '${phase}-ok\\n' > ${phase}.marker`
        };
        const path = join(workspace, "not-produced");
        const property: SpecProperty = kind === "image_similarity"
          ? { kind, path, reference: join(workspace, "reference.ppm"), ...commands }
          : { kind, path, ...commands };
        const result = runProperty(property);

        // Deliberately stop at the missing output assertion AFTER the command. This exercises
        // both real build/run call sites without requiring NumPy, an image library, or a browser.
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain(kind === "image_similarity"
          ? "no output image produced"
          : "no HTML produced");
        expect(readFileSync(join(workspace, `${phase}.marker`), "utf8")).toBe(`${phase}-ok\n`);
      });
    }
  }

  it("keeps successful POSIX commands working", () => {
    expectPassed(runProperty({ kind: "runs", command: "[ -s out.txt ]" }));
  });

  it("keeps a POSIX stdin/stdout driver working", () => {
    expectPassed(runProperty({
      kind: "io_example",
      driver: "cat",
      input: "shell ready\n",
      expectedOutput: "shell ready\n"
    }));
  });

  it("preserves nonzero command status and stderr", () => {
    const result = runProperty({
      kind: "runs",
      command: "printf 'synthetic command failure' >&2; (exit 7)"
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("command exited 7: synthetic command failure");
    expect(result.stdout).not.toMatch(/^OMEGA_V_OK$/m);
  });

  it("still rejects an io_example output mismatch", () => {
    const result = runProperty({
      kind: "io_example",
      driver: "cat",
      input: "actual\n",
      expectedOutput: "expected\n"
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("io_example mismatch");
  });

  it("still rejects a failing io_example driver even if stdout matches", () => {
    const result = runProperty({
      kind: "io_example",
      driver: "printf 'ready\\n'; (exit 7)",
      input: "ignored\n",
      expectedOutput: "ready\n"
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("io_example driver exited 7");
  });

  it("still rejects a successful command that did not produce its required file", () => {
    const result = runProperty({
      kind: "runs",
      command: ":",
      produces: [join(workspace, "missing.txt")]
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("did not produce non-empty");
  });

  it("carries the child working directory to the next property", async () => {
    mkdirSync(join(workspace, "nested"));
    writeFileSync(join(workspace, "nested", "inside.txt"), "synthetic nested output\n");
    const result = await verifyAgainstSpec({
      contract: {
        deliverables: [],
        statedCheck: null,
        properties: [
          { kind: "runs", command: "cd nested" },
          { kind: "runs", command: "[ -s inside.txt ]" }
        ],
        sizeLimits: []
      },
      workspaceRoot: workspace,
      exec: async (command, timeoutMs) => execute(command, timeoutMs)
    });
    expect(result).toMatchObject({
      passed: true,
      strongVerified: true,
      executedVerificationStatus: "passed",
      decisiveKinds: ["runs", "runs"]
    });
  });

  it.each(["nonempty", "empty", "missing"] as const)(
    "returns the executed verdict for a %s deliverable using the documented Bash port",
    async (state) => {
      if (state === "empty") writeFileSync(join(workspace, "out.txt"), "");
      if (state === "missing") rmSync(join(workspace, "out.txt"));
      const command = "[[ -s /app/out.txt ]]";
      const task = `Create a nonempty /app/out.txt and run the Bash check \`${command}\`.`;
      const extracted = JSON.stringify({
        deliverables: ["/app/out.txt"],
        statedCheck: null,
        properties: [{ kind: "runs", command }],
        sizeLimits: []
      });
      expect(parseContract(extracted, task)?.properties).toEqual([{ kind: "runs", command }]);
      let disposed = false;
      const verifier = createExecutedAdversarialVerifier({
        generate: async () => extracted,
        onError: "accept",
        beginAttempt: async () => ({
          workspaceRoot: workspace,
          exec: async (script, timeoutMs) => execute(script, timeoutMs),
          dispose: async () => {
            rmSync(workspace, { recursive: true, force: true });
            disposed = true;
          }
        })
      });
      const result = await verifier.verify({ task, claimedSolution: "Created /app/out.txt." });
      const correct = state === "nonempty";
      expect(result).toMatchObject({
        accept: correct,
        verdict: correct ? "likely_correct" : "likely_wrong",
        executedVerificationStatus: correct ? "passed" : "failed"
      });
      expect(result.verificationUnavailable).toBeUndefined();
      expect(disposed).toBe(true);
    }
  );
});
