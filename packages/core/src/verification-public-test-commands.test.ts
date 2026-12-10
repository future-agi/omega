import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createExecutedAdversarialVerifier,
  parseContract,
  type SpecExecFn,
  type SpecVerificationAttempt
} from "./spec-grounded-verify.js";

const publicCommands = [
  "python3 /app/tests/test_solution.py",
  "python3 tests/test_solution.py",
  "python3 ./tests/test_solution.py",
  "python3 /app/test_solution.py",
  "python3 /app/solution_test.py",
  "python3 /app/test_outputs.py",
  "bash /app/run-tests.sh",
  "bash run-tests.sh",
  "bash /app/test.sh",
  "pytest -c /app/pytest.ini /app/conftest.py",
  "tox -c /app/tox.ini",
  "python3 /app/check.py --config /app/setup.cfg"
];
const privateCommands = [
  "python3 /tests/test_outputs.py",
  "python3 '/tests/test_outputs.py'",
  "python3 /app/tests/private_grader.py",
  "python3 /app/hidden-tests/test_solution.py"
];
const emptyContract = { deliverables: [], statedCheck: null, properties: [], sizeLimits: [] };
const exitZero = { kind: "exit_zero" } as const;
type Representation = "statedCheck" | "runs";

function contractFor(command: string, representation: Representation): string {
  return JSON.stringify({
    ...emptyContract,
    deliverables: ["/app/solution.py"],
    ...(representation === "statedCheck"
      ? { statedCheck: { command, expected: exitZero } }
      : { properties: [{ kind: "runs", command }] })
  });
}

describe("public task-stated project tests", () => {
  it.each(publicCommands)("preserves the exact public acceptance command %s in both representations", (command) => {
    const task = `Create /app/solution.py and pass the provided public acceptance test \`${command}\` with exit 0; this is not a private grader.`;
    const contract = parseContract(JSON.stringify({
      ...emptyContract,
      statedCheck: { command, expected: exitZero },
      properties: [{ kind: "runs", command }]
    }), task);

    expect(contract?.statedCheck).toEqual({ command, expected: exitZero });
    expect(contract?.properties).toEqual([{ kind: "runs", command }]);
  });

  it("preserves public test artifacts, limits, expected output, and produced paths after normalization", () => {
    const path = "tests/expected.txt";
    const command = "cat /app/result.txt";
    const contract = parseContract(JSON.stringify({
      deliverables: [path],
      statedCheck: { command, expected: { kind: "equals_file", path } },
      properties: [
        { kind: "lines", path, lineCount: 2 },
        { kind: "runs", command, produces: [path] }
      ],
      sizeLimits: [{ path, maxBytes: 1024 }]
    }), `Create public fixture ${path} with 2 lines, at most 1024 bytes. Run \`${command}\`; its output must equal ${path}.`);

    expect(contract?.deliverables).toEqual(["/app/tests/expected.txt"]);
    expect(contract?.statedCheck).toEqual({ command, expected: { kind: "equals_file", path: "/app/tests/expected.txt" } });
    expect(contract?.properties).toEqual([
      { kind: "lines", path: "/app/tests/expected.txt", lineCount: 2 },
      { kind: "runs", command, produces: ["/app/tests/expected.txt"] }
    ]);
    expect(contract?.sizeLimits).toEqual([{ path: "/app/tests/expected.txt", maxBytes: 1024 }]);
  });

  it("keeps the public acceptance requirement attached to its strong check", () => {
    const command = "python3 /app/tests/test_solution.py";
    const requirement = `Run the public acceptance command \`${command}\` with exit 0.`;
    const contract = parseContract(JSON.stringify({
      ...emptyContract,
      statedCheck: { command, expected: exitZero },
      requiredMechanisms: [requirement],
      mechanismGroundings: [{ mechanism: requirement, check: { kind: "statedCheck" } }]
    }), requirement);

    expect(contract?.requiredMechanisms).toEqual([requirement]);
    expect(contract?.mechanismGroundings).toEqual([
      { mechanism: requirement, check: { kind: "statedCheck" } }
    ]);
  });

  it.each(privateCommands)("still excludes a genuinely private grader even if the task mentions %s", (command) => {
    const requirement = `Do not run the private grader \`${command}\`.`;
    const contract = parseContract(JSON.stringify({
      ...emptyContract,
      statedCheck: { command, expected: exitZero },
      properties: [{ kind: "runs", command }],
      requiredMechanisms: [requirement]
    }), requirement);

    expect(contract?.statedCheck).toBeNull();
    expect(contract?.properties).toEqual([]);
    expect(contract?.requiredMechanisms).toEqual([]);
  });

  it("still excludes task-mentioned private grader artifacts and comparison files", () => {
    const path = "/app/tests/private_grader.py";
    const contract = parseContract(JSON.stringify({
      deliverables: [path],
      statedCheck: { command: "cat /app/result.txt", expected: { kind: "equals_file", path } },
      properties: [
        { kind: "lines", path, lineCount: 2 },
        { kind: "runs", command: "cat /app/result.txt", produces: [path] }
      ],
      sizeLimits: [{ path, maxBytes: 1024 }]
    }), `Run \`cat /app/result.txt\`. The private grader ${path} has 2 lines and a 1024 byte limit; do not use it.`);

    expect(contract?.deliverables).toEqual([]);
    expect(contract?.statedCheck).toBeNull();
    expect(contract?.properties).toEqual([{ kind: "runs", command: "cat /app/result.txt" }]);
    expect(contract?.sizeLimits).toEqual([]);
  });

  it("does not authorize an extractor-invented test command absent from the public task", () => {
    const command = "python3 /app/tests/test_solution.py";
    for (const representation of ["statedCheck", "runs"] as const) {
      const contract = parseContract(contractFor(command, representation), "Create /app/solution.py.");
      expect(contract?.deliverables).toEqual(["/app/solution.py"]);
      expect(contract?.statedCheck).toBeNull();
      expect(contract?.properties).toEqual([]);
    }
  });

  it("preserves conservative legacy parsing when no public task is supplied", () => {
    const command = "python3 /app/tests/test_solution.py";
    for (const representation of ["statedCheck", "runs"] as const) {
      const contract = parseContract(contractFor(command, representation));
      expect(contract?.statedCheck).toBeNull();
      expect(contract?.properties).toEqual([]);
    }
  });

  it("keeps an ordinary task-stated acceptance command unchanged", () => {
    const command = "python3 /app/check.py";
    const contract = parseContract(contractFor(command, "statedCheck"), `Create /app/solution.py and run \`${command}\`.`);
    expect(contract?.statedCheck).toEqual({ command, expected: exitZero });
  });
});

/** Real shell/Python execution in a fresh copy; the witness distinguishes execution from missing tools. */
function isolatedProject(answer: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-public-tests-")));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "tests"), { recursive: true });
  writeFileSync(join(workspace, "solution.py"), `ANSWER = ${answer}\n`);
  const test = [
    "from pathlib import Path",
    "import runpy",
    "workspace = Path(__file__).resolve().parents[1]",
    "with (workspace / 'public-check-ran').open('a') as witness:",
    "    witness.write('executed\\n')",
    "assert runpy.run_path(str(workspace / 'solution.py'))['ANSWER'] == 42",
    ""
  ].join("\n");
  writeFileSync(join(workspace, "tests", "test_solution.py"), test);
  writeFileSync(join(workspace, "tests", "private_grader.py"), test);
  writeFileSync(join(workspace, "run-tests.sh"), "exec python3 tests/test_solution.py\n");
  writeFileSync(join(workspace, "check.py"), "import runpy\nrunpy.run_path('tests/test_solution.py')\n");
  const attempts: string[] = [];
  const witnesses: string[] = [];

  return {
    workspace,
    attempts,
    witnesses,
    beginAttempt: async (): Promise<SpecVerificationAttempt> => {
      const copy = join(root, `attempt-${attempts.length}`);
      cpSync(workspace, copy, { recursive: true });
      attempts.push(copy);
      const exec: SpecExecFn = async (command, timeoutMs) => {
        // Give each local copy the private scratch files a container's /tmp would provide.
        const isolatedCommand = command.replaceAll("/tmp/omega_v_", `${copy}/.omega_v_`);
        try {
          return {
            stdout: execFileSync("bash", ["-c", isolatedCommand], {
              cwd: copy, encoding: "utf8", timeout: timeoutMs ?? 20_000, stdio: ["ignore", "pipe", "pipe"]
            }),
            exitCode: 0
          };
        } catch (error) {
          const failed = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer };
          if (typeof failed.status !== "number") throw error;
          return { stdout: String(failed.stdout ?? ""), stderr: String(failed.stderr ?? ""), exitCode: failed.status };
        }
      };
      return {
        workspaceRoot: copy,
        exec,
        dispose: async () => {
          const witness = join(copy, "public-check-ran");
          witnesses.push(existsSync(witness) ? readFileSync(witness, "utf8") : "");
          rmSync(copy, { recursive: true, force: true });
        }
      };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

describe.each(["statedCheck", "runs"] as const)("executed public acceptance via %s", (representation) => {
  it.each([
    "python3 /app/tests/test_solution.py",
    "bash /app/run-tests.sh",
    "python3 /app/check.py" // Existing ordinary-command behavior is a passing RED control.
  ])("runs %s and refutes a nonempty but incorrect solution", async (command) => {
    const project = isolatedProject(0);
    try {
      const verifier = createExecutedAdversarialVerifier({
        generate: async () => contractFor(command, representation),
        beginAttempt: project.beginAttempt,
        onError: "block"
      });
      const result = await verifier.verify({
        task: `Create /app/solution.py and pass the provided public acceptance test \`${command}\` with exit 0; this is not a private grader.`,
        claimedSolution: "done"
      });

      expect(result).toMatchObject({ accept: false, verdict: "likely_wrong", executedVerificationStatus: "failed" });
      expect(result.verificationUnavailable).toBeUndefined();
      expect(project.witnesses).toEqual(["executed\n"]);
      expect(project.attempts).toHaveLength(1);
      expect(existsSync(project.attempts[0]!)).toBe(false);
      expect(existsSync(join(project.workspace, "public-check-ran"))).toBe(false);
    } finally {
      project.cleanup();
    }
  });

  it("accepts a correct solution only after the public test actually passes", async () => {
    const project = isolatedProject(42);
    const command = "python3 /app/tests/test_solution.py";
    try {
      const verifier = createExecutedAdversarialVerifier({
        generate: async () => contractFor(command, representation),
        beginAttempt: project.beginAttempt,
        onError: "block"
      });
      const result = await verifier.verify({
        task: `Create /app/solution.py and run the public test \`${command}\` with exit 0.`,
        claimedSolution: "done"
      });

      expect(result).toMatchObject({ accept: true, verdict: "likely_correct", executedVerificationStatus: "passed" });
      expect(project.witnesses).toEqual(["executed\n"]);
      expect(existsSync(project.attempts[0]!)).toBe(false);
    } finally {
      project.cleanup();
    }
  });

  it("never executes a task-mentioned private grader or counts it as a public check", async () => {
    const project = isolatedProject(0);
    const command = "python3 /app/tests/private_grader.py";
    try {
      const verifier = createExecutedAdversarialVerifier({
        generate: async () => contractFor(command, representation),
        beginAttempt: project.beginAttempt,
        onError: "block"
      });
      const result = await verifier.verify({
        task: `Create /app/solution.py. The private grader \`${command}\` is held out and must not be run.`,
        claimedSolution: "done"
      });

      expect(result).toMatchObject({ accept: true, verdict: "uncertain", executedVerificationStatus: "not-run" });
      expect(project.witnesses).toEqual([""]);
      expect(existsSync(project.attempts[0]!)).toBe(false);
    } finally {
      project.cleanup();
    }
  });
});
