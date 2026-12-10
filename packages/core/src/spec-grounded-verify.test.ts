import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  OMEGA_SANDBOX_EXECUTED_VERIFICATION_INCONCLUSIVE,
  SandboxExecutedVerificationInconclusiveError
} from "./types.js";

import {
  OMEGA_EXECUTED_SPEC_VERIFIER_ISOLATION_CANARY_COMMAND,
  composeCheck,
  composeProperty,
  createExecutedAdversarialVerifier as createIsolatedExecutedAdversarialVerifier,
  extractContract,
  mapLogicalWorkspacePathsInCommand,
  parseContract,
  propertyStrength,
  referencesGraderPath,
  specRunFinalStateCheck,
  specRunTemplateExampleChecks,
  verifyAgainstSpec,
  type ExecutedAdversarialVerifierOptions,
  type SpecExecFn,
  type SpecExecResult,
  type SpecProperty,
  type SpecVerificationAttempt
} from "./spec-grounded-verify.js";

type TestExecutedAdversarialVerifierOptions = Omit<ExecutedAdversarialVerifierOptions, "beginAttempt"> & {
  readonly exec: SpecExecFn;
  readonly beginAttempt?: () => Promise<SpecVerificationAttempt>;
};

function createExecutedAdversarialVerifier(options: TestExecutedAdversarialVerifierOptions) {
  const { exec, beginAttempt, ...isolatedOptions } = options;
  return createIsolatedExecutedAdversarialVerifier({
    ...isolatedOptions,
    beginAttempt: beginAttempt ?? (async () => ({
      exec,
      workspaceRoot: "/app",
      async dispose() {}
    }))
  });
}

// Is a real python3 available? The io_example normalize logic is composed Python; the honest test runs it.
const HAS_PYTHON3 = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Run a composed property check for real (bash → python3) and return its exit code + combined output. */
function runComposed(p: SpecProperty, cwd?: string, workspaceRoot?: string): { code: number; out: string } {
  try {
    const requiresCwd = p.kind === "runs" && p.cwd !== undefined;
    const out = execFileSync("bash", ["-lc", composeProperty(p, cwd, requiresCwd, workspaceRoot)], { encoding: "utf8", timeout: 30000 });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: String(err.stdout ?? "") + String(err.stderr ?? "") };
  }
}

function runComposedCheck(check: Parameters<typeof composeCheck>[0]): { code: number; out: string } {
  try {
    const out = execFileSync("bash", ["-lc", composeCheck(check)], { encoding: "utf8", timeout: 30000 });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: String(err.stdout ?? "") + String(err.stderr ?? "") };
  }
}

// A deliverable-only contract (WEAK only): verifyAgainstSpec runs the `test -s` existence probe,
// so the fake exec just decides EXISTS vs MISSING via the OMEGA_EXISTS/OMEGA_MISSING marker the module greps.
const DELIVERABLE_CONTRACT_JSON =
  '{"deliverables":["/app/out.txt"],"statedCheck":null,"properties":[],"sizeLimits":[]}';
const EMPTY_CONTRACT_JSON = '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}';
// EXAMPLE-ONLY: the spec states ground-truth cases but names no deliverable, no acceptance command and
// no runnable property — the shape every "write a function; here are its examples" task extracts to
// (HumanEval / BigCodeBench / EvalPlus, and any chat request phrased the same way).
const EXAMPLE_ONLY_CONTRACT_JSON = JSON.stringify({
  deliverables: [],
  statedCheck: null,
  properties: [],
  sizeLimits: [],
  examples: [
    { description: "grades to letters", input: "[4.0, 3, 1.7, 2, 3.5]", expected: "['A+','B','C-','C','A-']" }
  ]
});
// A STRONG-only contract: the spec's own stated acceptance check (composeCheck) — bounce-worthy on failure.
const STATED_CHECK_CONTRACT_JSON =
  '{"deliverables":[],"statedCheck":{"command":"cat /app/out.txt","expected":{"kind":"exit_zero"}},"properties":[],"sizeLimits":[]}';
// A STRONG property contract: python_callable (the module must import + expose the named callable).
const PYTHON_CALLABLE_CONTRACT_JSON =
  '{"deliverables":[],"statedCheck":null,"properties":[{"kind":"python_callable","path":"/app/m.py","functions":["f"]}],"sizeLimits":[]}';
// MIXED: a WEAK deliverable + a STRONG python_callable property — used to prove strength-based bouncing.
const MIXED_CONTRACT_JSON =
  '{"deliverables":["/app/out.txt"],"statedCheck":null,"properties":[{"kind":"python_callable","path":"/app/m.py","functions":["f"]}],"sizeLimits":[]}';
// A STRONG browser_assert-only contract: the produced HTML must render safely (no JS dialog fires).
const BROWSER_ASSERT_CONTRACT_JSON =
  '{"deliverables":[],"statedCheck":null,"properties":[{"kind":"browser_assert","path":"/app/out.html"}],"sizeLimits":[]}';
// A WEAK-ONLY contract: a `json` array-SHAPE property (no values) — passes on shape alone, never a decisive check.
const WEAK_JSON_ARRAY_CONTRACT_JSON =
  '{"deliverables":[],"statedCheck":null,"properties":[{"kind":"json","path":"/app/re.json","jsonType":"array"}],"sizeLimits":[]}';

const passingExec: SpecExecFn = async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_EXISTS\n", exitCode: 0 });
const failingExec: SpecExecFn = async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_MISSING\n", exitCode: 1 });

/**
 * A command-routing fake exec: classifies the composed command by its embedded marker so a single fake
 * can pass/fail each check independently. Branch order matters — the deliverable probe carries both
 * OMEGA_EXISTS and OMEGA_MISSING (match OMEGA_EXISTS first); composeProperty carries OMEGA_PROP; composeCheck
 * (statedCheck) carries OMEGA_V_OK but none of the above, so it lands in the else branch.
 */
function routedExec(routes: {
  deliverable?: boolean;
  property?: boolean;
  stated?: boolean;
}): SpecExecFn {
  return async (cmd: string): Promise<SpecExecResult> => {
    if (cmd.includes("OMEGA_EXISTS")) {
      return routes.deliverable === false
        ? { stdout: "OMEGA_MISSING\n", exitCode: 1 }
        : { stdout: "OMEGA_EXISTS\n", exitCode: 0 };
    }
    if (cmd.includes("OMEGA_PROP")) {
      return routes.property === false
        ? { stdout: "OMEGA_V_PROP_FAIL: nope\n", exitCode: 1 }
        : { stdout: "OMEGA_V_OK\n", exitCode: 0 };
    }
    // statedCheck (composeCheck)
    return routes.stated === false
      ? { stdout: "OMEGA_V_DIFF\n", exitCode: 1 }
      : { stdout: "OMEGA_V_OK\n", exitCode: 0 };
  };
}

describe("parseContract", () => {
  it("recovers a contract from fenced JSON with surrounding prose and absolutizes paths", () => {
    const c = parseContract('here:\n```json\n{"deliverables":["out.txt"],"statedCheck":null,"properties":[],"sizeLimits":[]}\n```');
    expect(c).toBeDefined();
    expect(c?.deliverables).toEqual(["/app/out.txt"]);
  });

  it("keeps every property kind including ssh_shell and image_similarity", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [
          { kind: "ssh_shell", port: 2222, user: "alice", password: "pw" },
          { kind: "image_similarity", path: "out.ppm", reference: "ref.ppm", minSimilarity: 0.95, build: "make", run: "./a.out" },
          { kind: "json", path: "d.json", jsonType: "array", count: 3 }
        ],
        sizeLimits: []
      })
    );
    expect(c?.properties.map((p) => p.kind)).toEqual(["ssh_shell", "image_similarity", "json"]);
    const ssh = c?.properties.find((p) => p.kind === "ssh_shell");
    expect(ssh).toMatchObject({ kind: "ssh_shell", port: 2222, user: "alice", password: "pw", host: "localhost" });
    const img = c?.properties.find((p) => p.kind === "image_similarity");
    expect(img).toMatchObject({ kind: "image_similarity", path: "/app/out.ppm", reference: "/app/ref.ppm", minSimilarity: 0.95 });
  });

  it("returns undefined when no JSON object can be recovered", () => {
    expect(parseContract("not json at all")).toBeUndefined();
  });
});

describe("referencesGraderPath (anti-grader-contamination)", () => {
  it("matches grader/test harness patterns (case-insensitive)", () => {
    for (const s of [
      "python /app/test_outputs.py",
      "/app/test_outputs.py",
      "/app/model_test.py",
      "pytest /app/tests/",
      "/app/tests/expected.json",
      "bash run-tests.sh",
      "/app/conftest.py",
      "/app/pytest.ini",
      "/app/tox.ini",
      "/app/setup.cfg",
      "bash /app/test.sh"
    ]) {
      expect(referencesGraderPath(s)).toBe(true);
    }
  });

  it("does not match ordinary deliverables/commands", () => {
    for (const s of [
      "pip install numpy",
      "/app/out.json",
      "/app/solution.py",
      "/app/latest.py",
      "/usr/local/bin/povray",
      "python /app/build.py",
      "/app/data/output.csv"
    ]) {
      expect(referencesGraderPath(s)).toBe(false);
    }
  });
});

describe("parseContract anti-grader-contamination", () => {
  it("DROPS a statedCheck whose command invokes the grader's test file (→ statedCheck=null)", () => {
    const c = parseContract(
      '{"deliverables":[],"statedCheck":{"command":"python /app/test_outputs.py","expected":{"kind":"exit_zero"}},"properties":[],"sizeLimits":[]}'
    );
    expect(c).toBeDefined();
    expect(c?.statedCheck).toBeNull();
  });

  it("KEEPS a normal statedCheck command", () => {
    const c = parseContract(
      '{"deliverables":[],"statedCheck":{"command":"pip install -r /app/requirements.txt","expected":{"kind":"exit_zero"}},"properties":[],"sizeLimits":[]}'
    );
    expect(c?.statedCheck?.command).toBe("pip install -r /app/requirements.txt");
  });

  it("strips grader/test paths from deliverables but keeps real ones", () => {
    const c = parseContract(
      '{"deliverables":["/app/tests/expected.json","/app/out.json"],"statedCheck":null,"properties":[],"sizeLimits":[]}'
    );
    expect(c?.deliverables).toEqual(["/app/out.json"]);
  });

  it("drops a property pointed at a grader/test file and a runs command that invokes it", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [
          { kind: "python_callable", path: "/app/test_helpers.py", functions: ["f"] },
          { kind: "runs", command: "pytest /app/tests/" },
          { kind: "python_callable", path: "/app/solver.py", functions: ["solve"] }
        ],
        sizeLimits: []
      })
    );
    // only the legitimate solver.py python_callable survives
    expect(c?.properties.map((p) => ("path" in p ? p.path : p.kind))).toEqual(["/app/solver.py"]);
  });

  it("does not shift a dropped property's grounding onto a surviving check", () => {
    const privateRequirement = "Run the private test harness.";
    const publicRequirement = "Run the public command `omega --public-command`.";
    const c = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [
        { kind: "runs", command: "pytest /app/tests/" },
        { kind: "runs", command: "omega --public-command" }
      ],
      requiredMechanisms: [privateRequirement, publicRequirement],
      mechanismGroundings: [
        { mechanism: privateRequirement, check: { kind: "property", index: 0 } },
        { mechanism: publicRequirement, check: { kind: "property", index: 1 } }
      ],
      sizeLimits: []
    }), `${privateRequirement}\n${publicRequirement}`);

    expect(c?.properties).toEqual([{ kind: "runs", command: "omega --public-command" }]);
    expect(c?.mechanismGroundings).toEqual([
      { mechanism: publicRequirement, check: { kind: "property", propertyIndex: 0 } }
    ]);
  });

  it("drops executable strings that were not copied from the public task", () => {
    const requirement = "Create /app/out.txt.";
    const c = parseContract(JSON.stringify({
      deliverables: ["/app/out.txt"],
      statedCheck: { command: "true", expected: { kind: "exit_zero" } },
      properties: [
        { kind: "runs", command: "echo fabricated-pass" },
        { kind: "runs", command: "cat /app/out.txt" }
      ],
      requiredMechanisms: [requirement],
      mechanismGroundings: [{ mechanism: requirement, check: { kind: "property", index: 1 } }],
      sizeLimits: []
    }), `${requirement}\nVerify it with \`cat /app/out.txt\`.`);

    expect(c?.statedCheck).toBeNull();
    expect(c?.properties).toEqual([{ kind: "runs", command: "cat /app/out.txt" }]);
  });

  it("drops invented strong-check targets, predicates, expected values, and examples", () => {
    const task = "Create /app/out.txt and expose callable publicFn from /app/public.py.";
    const c = parseContract(JSON.stringify({
      deliverables: ["/app/out.txt", "/app/invented.txt"],
      statedCheck: { command: "cat /app/out.txt", expected: { kind: "equals_text", text: "fabricated" } },
      properties: [
        { kind: "python_callable", path: "/app/unrelated.py", functions: ["publicFn"] },
        { kind: "python_callable", path: "/app/public.py", functions: ["inventedFn"] },
        { kind: "python_callable", path: "/app/public.py", functions: ["publicFn"] }
      ],
      requiredMechanisms: [],
      mechanismGroundings: [],
      examples: [{ input: "invented input", expected: "invented output" }],
      sizeLimits: []
    }), `${task}\nVerify with \`cat /app/out.txt\`.`);

    expect(c?.deliverables).toEqual(["/app/out.txt"]);
    expect(c?.statedCheck).toBeNull();
    expect(c?.properties).toEqual([
      { kind: "python_callable", path: "/app/public.py", functions: ["publicFn"] }
    ]);
    expect(c?.examples).toEqual([]);
  });

  it("does not ground a requirement with source-present but unrelated command and output fragments", () => {
    const requirement = "Implement feature X.";
    const explicitCheck = "Run `printf YES`; stdout must equal `YES`.";
    const c = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: { command: "printf YES", expected: { kind: "equals_text", text: "YES" } },
      properties: [],
      requiredMechanisms: [requirement],
      mechanismGroundings: [{ mechanism: requirement, check: { kind: "statedCheck" } }],
      sizeLimits: []
    }), `${requirement}\n${explicitCheck}`);

    expect(c?.statedCheck).toEqual({ command: "printf YES", expected: { kind: "equals_text", text: "YES" } });
    expect(c?.mechanismGroundings).toEqual([]);
  });

  it("grounds an adjacent multi-line public check when it shares a concrete authority anchor", () => {
    const mechanism = "webserver running on port 8080";
    const command = "curl http://server:8080/hello.html";
    const task = [
      `Have this data pushed to a ${mechanism} so if I run`,
      `    ${command}`,
      'then I see the output "hello world".'
    ].join("\n");
    const c = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: { command, expected: { kind: "equals_text", text: "hello world" } },
      properties: [],
      requiredMechanisms: [mechanism],
      mechanismGroundings: [],
      sizeLimits: []
    }), task);

    expect(c?.mechanismGroundings).toEqual([
      { mechanism, check: { kind: "statedCheck" } }
    ]);
  });

  it("requires an expected value to be stated independently from the command that contains it", () => {
    const weakRequirement = "For diagnostics, run `printf YES`.";
    const strongRequirement = "Run `printf YES`; stdout must equal `YES`.";
    const raw = (requirement: string) => JSON.stringify({
      deliverables: [],
      statedCheck: { command: "printf YES", expected: { kind: "equals_text", text: "YES" } },
      properties: [],
      requiredMechanisms: [requirement],
      mechanismGroundings: [{ mechanism: requirement, check: { kind: "statedCheck" } }],
      sizeLimits: []
    });

    expect(parseContract(raw(weakRequirement), weakRequirement)?.mechanismGroundings).toEqual([]);
    expect(parseContract(raw(strongRequirement), strongRequirement)?.mechanismGroundings).toEqual([
      { mechanism: strongRequirement, check: { kind: "statedCheck" } }
    ]);
  });

  it("drops an invented io normalization that would weaken the public comparison", () => {
    const task = "Run `cat` with input ` padded `; stdout must be exactly ` padded `.";
    const c = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{
        kind: "io_example",
        driver: "cat",
        input: " padded ",
        expectedOutput: " padded ",
        normalize: "trim"
      }],
      sizeLimits: []
    }), task);

    expect(c?.properties).toEqual([]);
  });
});

describe("required public mechanism grounding", () => {
  const noOpMechanism = "Run `omega --dry-run`; for input `unchanged`, stdout must be exactly `unchanged`.";
  const noOpTask = `${noOpMechanism}\n`;

  it("keeps only verbatim public mechanisms and rejects invented or private grader mappings", async () => {
    const contract = await extractContract({
      spec: noOpTask,
      generate: async () => JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{
          kind: "io_example",
          driver: "omega --dry-run",
          input: "unchanged",
          expectedOutput: "unchanged"
        }],
        requiredMechanisms: [
          noOpMechanism,
          "Use an invented private interface.",
          "Run /app/tests/private_grader.py."
        ],
        mechanismGroundings: [
          { mechanism: noOpMechanism, check: { kind: "property", index: 0 } },
          { mechanism: "Use an invented private interface.", check: { kind: "property", index: 0 } },
          { mechanism: "Run /app/tests/private_grader.py.", check: { kind: "property", index: 0 } }
        ],
        sizeLimits: []
      })
    });

    expect(contract.requiredMechanisms).toEqual([noOpMechanism]);
    expect(contract.mechanismGroundings).toEqual([
      { mechanism: noOpMechanism, check: { kind: "property", propertyIndex: 0 } }
    ]);
  });

  it("fails an unchanged-output mechanism as unverified when it has no distinct executed witness", async () => {
    const rawContract = {
      deliverables: [],
      statedCheck: null,
      properties: [{
        kind: "io_example",
        driver: "omega --dry-run",
        input: "unchanged",
        expectedOutput: "unchanged"
      }],
      requiredMechanisms: [noOpMechanism],
      mechanismGroundings: [{ mechanism: noOpMechanism, check: { kind: "property", index: 0 } }],
      sizeLimits: []
    };
    const contract = parseContract(JSON.stringify(rawContract), noOpTask)!;
    const verified = await verifyAgainstSpec({ contract, exec: routedExec({ property: true }) });

    expect(verified.passed).toBe(true);
    expect(verified.requirementToCheckEvidence).toEqual([{
      requirement: noOpMechanism,
      checkId: "property:0",
      checkKind: "io_example",
      status: "verified"
    }]);

    const ungrounded = { ...contract, mechanismGroundings: [] };
    const unverified = await verifyAgainstSpec({ contract: ungrounded, exec: routedExec({ property: true }) });

    expect(unverified.passed).toBe(false);
    expect(unverified.requirementToCheckEvidence).toEqual([{
      requirement: noOpMechanism,
      status: "unverified"
    }]);
    expect(unverified.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "requiredMechanism", strength: "strong" })
    ]));
  });

  it("recovers an omitted mapping when the public requirement uniquely grounds the strong check", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{
          kind: "io_example",
          driver: "omega --dry-run",
          input: "unchanged",
          expectedOutput: "unchanged"
        }],
        requiredMechanisms: [noOpMechanism],
        mechanismGroundings: [],
        sizeLimits: []
      }),
      exec: routedExec({ property: true })
    });

    await expect(verifier.verify({ task: noOpTask, claimedSolution: "done" })).resolves.toMatchObject({
      accept: true,
      verdict: "likely_correct",
      requirementToCheckEvidence: [{
        requirement: noOpMechanism,
        checkId: "property:0",
        checkKind: "io_example",
        status: "verified"
      }]
    });
  });

  it("rejects a many-to-one mechanism mapping even when its shared strong check passes", async () => {
    const first = "The public first command must be exercised.";
    const second = "The public second command must be exercised.";
    const task = `${first}\n${second}\n`;
    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{
        kind: "io_example",
        driver: "omega --first",
        input: "same\n",
        expectedOutput: "same\n"
      }],
      requiredMechanisms: [first, second],
      mechanismGroundings: [
        { mechanism: first, check: { kind: "property", index: 0 } },
        { mechanism: second, check: { kind: "property", index: 0 } }
      ],
      sizeLimits: []
    }), task)!;

    expect(contract.mechanismGroundings).toEqual([]);
    const result = await verifyAgainstSpec({ contract, exec: routedExec({ property: true }) });
    expect(result.passed).toBe(false);
    expect(result.requirementToCheckEvidence).toEqual([
      { requirement: first, status: "unverified" },
      { requirement: second, status: "unverified" }
    ]);
  });
});

describe("io_example (STRONG behavioral check)", () => {
  it("is classified STRONG", () => {
    expect(propertyStrength("io_example")).toBe("strong");
  });

  it("parses a complete io_example and keeps only spec-quoted fields", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [
          { kind: "io_example", driver: "python /app/run.py", input: "2 3\n", expectedOutput: "5\n", normalize: "trim" }
        ],
        sizeLimits: []
      })
    );
    expect(c?.properties[0]).toMatchObject({
      kind: "io_example",
      driver: "python /app/run.py",
      input: "2 3\n",
      expectedOutput: "5\n",
      normalize: "trim"
    });
  });

  it("DROPS an io_example missing any of driver/input/expectedOutput (never degrades to weak)", () => {
    for (const bad of [
      { kind: "io_example", driver: "", input: "x", expectedOutput: "y" },
      { kind: "io_example", driver: "run", input: "", expectedOutput: "y" },
      { kind: "io_example", driver: "run", input: "x", expectedOutput: "" }
    ]) {
      const c = parseContract(JSON.stringify({ deliverables: [], statedCheck: null, properties: [bad], sizeLimits: [] }));
      expect(c?.properties).toHaveLength(0);
    }
  });

  it("DROPS an io_example with an invalid normalize, and one whose driver invokes the grader", () => {
    const badNorm = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "io_example", driver: "run", input: "x", expectedOutput: "y", normalize: "bogus" }],
        sizeLimits: []
      })
    );
    expect(badNorm?.properties).toHaveLength(0);
    const grader = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "io_example", driver: "python /app/test_outputs.py", input: "x", expectedOutput: "y" }],
        sizeLimits: []
      })
    );
    expect(grader?.properties).toHaveLength(0);
  });

  it("composes a python harness that feeds input to the driver and carries the FEN set-compare", () => {
    const cmd = composeProperty({ kind: "io_example", driver: "cat", input: "a", expectedOutput: "a" });
    expect(cmd).toContain("OMEGA_PROP=");
    expect(cmd).toContain("python3");
    expect(cmd).toContain("_fenset");
    expect(cmd).toContain('input=inp');
  });

  it("classifies a failed io_example as a STRONG failure in verifyAgainstSpec", async () => {
    const contract = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "io_example", driver: "python /app/run.py", input: "x", expectedOutput: "y" }],
        sizeLimits: []
      })
    )!;
    // routedExec maps the composeProperty command (carries OMEGA_PROP) to the property branch.
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ property: false }) });
    expect(r.passed).toBe(false);
    expect(r.failures?.[0]).toMatchObject({ kind: "io_example", strength: "strong" });
  });

  // EXECUTED tests: run the composed Python for real so the normalize semantics are actually exercised.
  // `cat` echoes stdin, so got === input; we vary input/expectedOutput/normalize to probe each rule.
  const itExec = HAS_PYTHON3 ? it : it.skip;

  itExec("PASSES on an exact-output match and FAILS on a wrong-but-nonempty output", () => {
    expect(runComposed({ kind: "io_example", driver: "cat", input: "5\n", expectedOutput: "5\n" }).out).toContain(
      "OMEGA_V_OK"
    );
    const wrong = runComposed({ kind: "io_example", driver: "cat", input: "4\n", expectedOutput: "5\n" });
    expect(wrong.code).not.toBe(0);
    expect(wrong.out).toContain("OMEGA_V_PROP_FAIL");
  });

  itExec("FAILS when the driver exits nonzero even if stdout matches", () => {
    const result = runComposed({
      kind: "io_example",
      driver: "sh -c 'cat; exit 7'",
      input: "matching output\n",
      expectedOutput: "matching output\n"
    });
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("io_example driver exited 7");
  });

  itExec("normalize=trim ignores surrounding whitespace", () => {
    expect(
      runComposed({ kind: "io_example", driver: "cat", input: "  5  \n", expectedOutput: "5", normalize: "trim" }).out
    ).toContain("OMEGA_V_OK");
  });

  itExec("normalize=sort_lines is order-independent", () => {
    expect(
      runComposed({ kind: "io_example", driver: "cat", input: "b\na\n", expectedOutput: "a\nb", normalize: "sort_lines" })
        .out
    ).toContain("OMEGA_V_OK");
  });

  itExec("normalize=fen_strip_move_counts drops move counts and compares as an order-independent set", () => {
    // two FEN lines, different order AND different (irrelevant) halfmove/fullmove counts → must still match
    const input = "8/8/8/8/8/8/8/8 w - - 5 12\nrnbqkbnr/8/8/8/8/8/8/RNBQKBNR b KQkq - 9 30\n";
    const expected = "rnbqkbnr/8/8/8/8/8/8/RNBQKBNR b KQkq - 0 1\n8/8/8/8/8/8/8/8 w - - 0 1";
    expect(
      runComposed({ kind: "io_example", driver: "cat", input, expectedOutput: expected, normalize: "fen_strip_move_counts" })
        .out
    ).toContain("OMEGA_V_OK");
    // a genuinely different position (extra piece) must FAIL even under move-count stripping
    const wrongPos = "8/8/8/8/8/8/8/8 w - - 0 1\nrnbqkbnr/8/8/8/8/8/8/RNBQKBNR1 b KQkq - 0 1";
    expect(
      runComposed({ kind: "io_example", driver: "cat", input, expectedOutput: wrongPos, normalize: "fen_strip_move_counts" })
        .code
    ).not.toBe(0);
  });
});

describe("source_text (STRONG explicit artifact directives)", () => {
  it("keeps only bounded literal source patterns and canonicalizes the artifact_structure alias", () => {
    const tooLong = "x".repeat(241);
    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{
        kind: "artifact_structure",
        path: "runner.sh",
        requiredAll: ["set -eu", "", tooLong],
        requiredAny: ["#!/bin/sh", "#!/usr/bin/env bash"],
        forbidden: ["unsafe-mode"]
      }],
      sizeLimits: []
    }));

    expect(contract?.properties).toEqual([{
      kind: "source_text",
      path: "/app/runner.sh",
      requiredAll: ["set -eu"],
      requiredAny: ["#!/bin/sh", "#!/usr/bin/env bash"],
      forbidden: ["unsafe-mode"]
    }]);
  });

  it("treats every explicit source directive as a strong independent requirement", async () => {
    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "source_text", path: "/app/runner.sh", requiredAll: ["set -eu"] }],
      sizeLimits: []
    }))!;
    const result = await verifyAgainstSpec({ contract, exec: routedExec({ property: false }) });

    expect(propertyStrength("source_text")).toBe("strong");
    expect(result.failures).toEqual([expect.objectContaining({ kind: "source_text", strength: "strong" })]);
  });

  it("checks required-all, required-any, and forbidden literals without interpolating source data into shell", () => {
    const path = join(mkdtempSync(join(tmpdir(), "omega-source-text-")), "runner.sh");
    writeFileSync(path, "#!/bin/sh\nprintf ready\\n\n");
    const property: SpecProperty = {
      kind: "source_text",
      path,
      requiredAll: ["set -eu"],
      requiredAny: ["#!/bin/sh", "#!/usr/bin/env bash"],
      forbidden: ["unsafe-mode"]
    };

    const composed = composeProperty(property);
    expect(composed).toContain("OMEGA_PROP=");
    expect(composed).not.toContain("unsafe-mode");
    expect(runComposed(property).code).not.toBe(0);

    writeFileSync(path, "#!/bin/sh\nset -eu\nprintf ready\\n");
    expect(runComposed(property).out).toContain("OMEGA_V_OK");
    expect(runComposed({ ...property, forbidden: ["printf ready"] }).code).not.toBe(0);
  });
});

describe("browser_assert (STRONG safe-render check)", () => {
  it("is classified STRONG (a fired JS dialog is a true defect)", () => {
    expect(propertyStrength("browser_assert")).toBe("strong");
  });

  it("round-trips a browser_assert property (path absolutized, optional build/run kept)", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "browser_assert", path: "out.html", build: "make", run: "./gen.sh" }],
        sizeLimits: []
      })
    );
    expect(c?.properties[0]).toMatchObject({
      kind: "browser_assert",
      path: "/app/out.html",
      build: "make",
      run: "./gen.sh"
    });
  });

  it("DROPS a browser_assert whose path references a grader/test harness", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "browser_assert", path: "/app/tests/out.html" }],
        sizeLimits: []
      })
    );
    expect(c?.properties).toHaveLength(0);
  });

  it("DROPS a browser_assert whose build/run invokes the grader", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "browser_assert", path: "/app/out.html", build: "pytest /app/tests/" }],
        sizeLimits: []
      })
    );
    expect(c?.properties).toHaveLength(0);
  });

  it("composes a python harness with a dialog handler and the no-driver OMEGA_V_INSUFFICIENT branch", () => {
    const cmd = composeProperty({ kind: "browser_assert", path: "/app/out.html" });
    expect(cmd).toContain("OMEGA_PROP=");
    expect(cmd).toContain("python3");
    // a real dialog handler is registered (playwright + the inline node puppeteer both use the "dialog" event)
    expect(cmd).toContain('on("dialog"');
    expect(cmd).toContain("playwright");
    // the CRITICAL no-driver path: inconclusive, never install a browser, never fail
    expect(cmd).toContain("OMEGA_V_INSUFFICIENT: no headless browser driver available");
    expect(cmd).toContain("sys.exit(0)");
    // FAILS only when a dialog actually fires
    expect(cmd).toContain("dialog fired");
  });

  it("SKIPS the property (overall passed stays true) when it reports OMEGA_V_INSUFFICIENT", async () => {
    const contract = parseContract(BROWSER_ASSERT_CONTRACT_JSON)!;
    const insufficientExec: SpecExecFn = async () => ({
      stdout: "OMEGA_V_INSUFFICIENT: no headless browser driver available\n",
      exitCode: 0
    });
    const r = await verifyAgainstSpec({ contract, exec: insufficientExec });
    expect(r.passed).toBe(true);
    expect(r.failures).toBeUndefined();
  });

  it("FAILS (strong) when a dialog actually fires (OMEGA_V_PROP_FAIL ⇒ passed false)", async () => {
    const contract = parseContract(BROWSER_ASSERT_CONTRACT_JSON)!;
    const failExec: SpecExecFn = async () => ({
      stdout: "OMEGA_V_PROP_FAIL: dialog fired on headless load of /app/out.html (alert)\n",
      exitCode: 1
    });
    const r = await verifyAgainstSpec({ contract, exec: failExec });
    expect(r.passed).toBe(false);
    expect(r.failures).toHaveLength(1);
    expect(r.failures?.[0]).toMatchObject({ kind: "browser_assert", strength: "strong" });
  });

  it("INSUFFICIENT is keyed ONLY on the explicit marker — a real fail without it is still a fail", async () => {
    const contract = parseContract(BROWSER_ASSERT_CONTRACT_JSON)!;
    // exit 1, no OMEGA_V_OK, no OMEGA_V_INSUFFICIENT marker ⇒ must be treated as a genuine failure, never skipped.
    const opaqueFailExec: SpecExecFn = async () => ({ stdout: "boom\n", exitCode: 1 });
    const r = await verifyAgainstSpec({ contract, exec: opaqueFailExec });
    expect(r.passed).toBe(false);
    expect(r.failures?.[0]).toMatchObject({ kind: "browser_assert", strength: "strong" });
  });

  it("does NOT skip a real failure whose output merely echoes the token (exit 1 ⇒ still a fail)", async () => {
    const contract = parseContract(BROWSER_ASSERT_CONTRACT_JSON)!;
    // A build/run error whose spliced output happens to contain the marker text, but exits non-zero: the skip is
    // gated on exit 0, so this is a genuine STRONG failure — never silently converted into a pass.
    const tokenButFailExec: SpecExecFn = async () => ({
      stdout: "OMEGA_V_PROP_FAIL: build failed: echo OMEGA_V_INSUFFICIENT\n",
      exitCode: 1
    });
    const r = await verifyAgainstSpec({ contract, exec: tokenButFailExec });
    expect(r.passed).toBe(false);
    expect(r.failures?.[0]).toMatchObject({ kind: "browser_assert", strength: "strong" });
  });

  // EXECUTED smoke test: run the composed Python for REAL on a SAFE (no-script) HTML file. This is the only
  // thing that catches an indentation/syntax slip in the shared heredoc (one bad line breaks ALL property kinds).
  // Environment-independent: a headless driver present → OMEGA_V_OK; absent/broken → OMEGA_V_INSUFFICIENT; either
  // way exit 0 with no traceback and no false OMEGA_V_PROP_FAIL.
  const itExec = HAS_PYTHON3 ? it : it.skip;
  itExec("executes cleanly on a safe HTML file (OK or INSUFFICIENT, never a traceback/false-fail)", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-ba-"));
    const html = join(dir, "out.html");
    writeFileSync(html, "<!doctype html><html><body><h1>safe</h1><p>no scripts here</p></body></html>");
    const res = runComposed({ kind: "browser_assert", path: html });
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/OMEGA_V_OK|OMEGA_V_INSUFFICIENT/);
    expect(res.out).not.toMatch(/Traceback|SyntaxError|IndentationError|OMEGA_V_PROP_ERR|OMEGA_V_PROP_FAIL/);
  }, 15_000);

  itExec("FAILS for real on an XSS HTML that fires an alert (when a driver is present)", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-ba-xss-"));
    const html = join(dir, "x.html");
    writeFileSync(html, "<!doctype html><html><body><script>alert('xss')</script></body></html>");
    const res = runComposed({ kind: "browser_assert", path: html });
    // If no driver is available this is inconclusive (exit 0); otherwise it MUST detect the fired dialog and fail.
    if (/OMEGA_V_INSUFFICIENT/.test(res.out)) {
      expect(res.code).toBe(0);
    } else {
      expect(res.code).not.toBe(0);
      expect(res.out).toContain("OMEGA_V_PROP_FAIL");
      expect(res.out).toContain("dialog fired");
    }
  }, 15_000);
});

describe("composeCheck / composeProperty", () => {
  it("verifies a public git commit procedure from durable final state", () => {
    expect(specRunFinalStateCheck({ kind: "runs", command: 'git commit -m "add hello.html"' })).toEqual({
      command: 'test -z "$(git status --porcelain)" && git log -1 --format=%s',
      expected: { kind: "equals_text", text: "add hello.html" }
    });
    expect(specRunFinalStateCheck({ kind: "runs", command: "git commit --message='release v1'" })).toEqual({
      command: 'test -z "$(git status --porcelain)" && git log -1 --format=%s',
      expected: { kind: "equals_text", text: "release v1" }
    });
    expect(specRunFinalStateCheck({ kind: "runs", command: "git commit -m release && git push" })).toBeUndefined();
  });

  it("materializes public command metavariables only from public examples", () => {
    expect(specRunTemplateExampleChecks(
      { kind: "runs", command: "python3 /app/polyglot/main.py.c N" },
      [
        { description: "base zero", input: "0", expected: "0" },
        { description: "base one", input: "1", expected: "1" }
      ]
    )).toEqual([
      {
        command: "python3 /app/polyglot/main.py.c 0",
        expected: { kind: "equals_text", text: "0" }
      },
      {
        command: "python3 /app/polyglot/main.py.c 1",
        expected: { kind: "equals_text", text: "1" }
      }
    ]);
    expect(specRunTemplateExampleChecks(
      { kind: "runs", command: "printf '%s' \"$PATH\"" },
      [{ description: "unrelated", input: "0", expected: "0" }]
    )).toEqual([]);
  });

  it("composes a deterministic equals_file check that greps the success marker", () => {
    const cmd = composeCheck({ command: "cat /app/out.txt", expected: { kind: "equals_file", path: "/app/exp.txt" } });
    expect(cmd).toContain("cmp -s");
    expect(cmd).toContain("OMEGA_V_OK");
  });

  it("accepts one terminal newline for prose equals_text but not additional output", () => {
    const expected = { kind: "equals_text" as const, text: "hello world" };
    const terminalLine = runComposedCheck({ command: "printf 'hello world\\n'", expected });
    const additionalOutput = runComposedCheck({ command: "printf 'hello world\\n\\n'", expected });

    expect(terminalLine.code).toBe(0);
    expect(terminalLine.out).toContain("OMEGA_V_OK");
    expect(additionalOutput.code).not.toBe(0);
    expect(additionalOutput.out).toContain("OMEGA_V_DIFF");
  });

  it("composes a python property check carrying the base64 payload", () => {
    const cmd = composeProperty({ kind: "json", path: "/app/d.json", jsonType: "array", count: 3 });
    expect(cmd).toContain("OMEGA_PROP=");
    expect(cmd).toContain("python3");
  });

  it("emits the OMEGA_V_OK success marker on a passing exit_zero check (gate agreement)", () => {
    // The statedCheck gate accepts iff exitCode===0 && /OMEGA_V_OK/; the exit_zero branch must therefore
    // print the marker on success, or a genuinely passing check is misread as a STRONG failure and bounces.
    const cmd = composeCheck({ command: "test -s /app/out.txt", expected: { kind: "exit_zero" } });
    expect(cmd).toContain("if [ $rc -eq 0 ]; then echo OMEGA_V_OK; fi");
    expect(cmd).toContain("exit $rc");
  });

  it("runs an explicitly contextual next check in a directory created by a prior command that did not cd", () => {
    const workspace = mkdtempSync(join(tmpdir(), "omega-spec-cwd-"));
    const first = runComposed({ kind: "runs", command: "mkdir server" }, workspace);
    expect(first.code).toBe(0);
    expect(first.out).toContain(`OMEGA_V_CWD=${workspace}`);

    const nextCwd = join(workspace, "server");
    const second = runComposed({
      kind: "runs",
      command: "test \"$(pwd -P)\" = " + JSON.stringify(realpathSync(nextCwd)),
      cwd: nextCwd
    }, nextCwd, workspace);
    expect(second.code).toBe(0);
    expect(second.out).toContain("OMEGA_V_OK");
  });

  it("fails a contextual command whose lexically safe workspace path resolves through a symlink escape", () => {
    const workspace = mkdtempSync(join(tmpdir(), "omega-spec-symlink-"));
    const escaped = join(workspace, "escape");
    symlinkSync(tmpdir(), escaped);

    const result = runComposed({ kind: "runs", command: "true", cwd: escaped }, escaped, workspace);
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain("OMEGA_V_OK");
  });

  it("keeps a failed exit_zero check nonzero after emitting its cwd marker", () => {
    const result = runComposedCheck({ command: "false", expected: { kind: "exit_zero" } });
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("OMEGA_V_EXIT=1");
    expect(result.out).toContain("OMEGA_V_CWD=");
    expect(result.out).not.toContain("OMEGA_V_OK");
  });
});

describe("verifyAgainstSpec", () => {
  it("maps unquoted argument and assignment path operands into an isolated workspace", () => {
    expect(mapLogicalWorkspacePathsInCommand(
      "tool /app/input.txt --output=/app/out.txt OUT=/app/final.txt",
      "/workspace"
    )).toBe("tool /workspace/input.txt --output=/workspace/out.txt OUT=/workspace/final.txt");
  });

  it("maps single- and double-quoted path arguments plus POSIX redirection targets", () => {
    expect(mapLogicalWorkspacePathsInCommand(
      "printf '%s\\n' '/app/literal' \"/app/also-literal\" >/app/out 2>/app/log >> /app/more </app/input",
      "/workspace"
    )).toBe(
      "printf '%s\\n' '/workspace/literal' \"/workspace/also-literal\" >/workspace/out 2>/workspace/log >> /workspace/more </workspace/input"
    );
  });

  it("maps quoted assignments, redirects, and a nested shell program without re-mapping an attempt command", () => {
    const mapped = mapLogicalWorkspacePathsInCommand(
      "OUT=\"/app/out.txt\" sh -c 'literal /app/script.txt' >\"/app/redirect.txt\"",
      "/workspace"
    );
    expect(mapped).toBe("OUT=\"/workspace/out.txt\" sh -c 'literal /workspace/script.txt' >\"/workspace/redirect.txt\"");
    expect(mapLogicalWorkspacePathsInCommand(mapped, "/workspace")).toBe(mapped);
  });

  it("parses env wrappers and rebases static sh -c programs idempotently", () => {
    const mapped = mapLogicalWorkspacePathsInCommand(
      "env -i MODE=test sh -lc 'cat \"/app/out.txt\" > /app/log.txt'",
      "/workspace"
    );
    expect(mapped).toBe("env -i MODE=test sh -lc 'cat \"/workspace/out.txt\" > /workspace/log.txt'");
    expect(mapLogicalWorkspacePathsInCommand(mapped, "/workspace")).toBe(mapped);
    expect(mapLogicalWorkspacePathsInCommand(
      "command -p env sh -c 'cat /app/out.txt'",
      "/workspace"
    )).toBe("command -p env sh -c 'cat /workspace/out.txt'");
  });

  it("rejects variable-selected interpreters and dynamic sh -c programs", () => {
    expect(() => mapLogicalWorkspacePathsInCommand(
      "env \"$SHELL\" -c 'cat /app/out.txt'",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "env sh -c \"$PROGRAM\"",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "SCRIPT='cat /app/out.txt' env sh -c '$SCRIPT'",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "env sh -c 'cat $(printf /app/out.txt)'",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "nice sh -c 'cat /app/out.txt'",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "env -C \"$UNTRUSTED_DIR\" sh -c 'cat /app/out.txt'",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
  });

  it("maps literal workspace prefixes followed by safe parameter expansions", () => {
    expect(mapLogicalWorkspacePathsInCommand(
      "cat \"/app/${NAME:-out.txt}\" '/app/static.txt'",
      "/workspace"
    )).toBe("cat \"/workspace/${NAME:-out.txt}\" '/workspace/static.txt'");
  });

  it("recursively maps path operands inside command substitutions", () => {
    expect(mapLogicalWorkspacePathsInCommand(
      "cat \"$(printf '%s' /app/out.txt)\"",
      "/workspace"
    )).toBe("cat \"$(printf '%s' /workspace/out.txt)\"");
  });

  it("fails closed on parameter expressions that can still evaluate to /app", () => {
    expect(() => mapLogicalWorkspacePathsInCommand(
      "cat \"${ROOT:-/app}/out.txt\"",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
    expect(() => mapLogicalWorkspacePathsInCommand(
      "cat \"$ROOT/app/out.txt\"",
      "/workspace"
    )).toThrow(/Unsafe logical workspace path expression/u);
  });

  it("preserves embedded non-path literal text containing /app", () => {
    const command = "printf '%s\\n' 'literal /app/out.txt' \"prefix /app/log\" '${ROOT:-/app}'";
    expect(mapLogicalWorkspacePathsInCommand(command, "/workspace")).toBe(command);
  });

  it("maps canonical /app deliverables and stated commands to an isolated /workspace attempt", async () => {
    const contract = parseContract(JSON.stringify({
      deliverables: ["/app/out.txt"],
      statedCheck: { command: "cat /app/out.txt", expected: { kind: "exit_zero" } },
      properties: [],
      sizeLimits: []
    }))!;
    const commands: string[] = [];
    const result = await verifyAgainstSpec({
      contract,
      workspaceRoot: "/workspace",
      exec: async (command) => {
        commands.push(command);
        return command.includes("OMEGA_EXISTS")
          ? { stdout: "OMEGA_EXISTS\n", exitCode: 0 }
          : { stdout: "OMEGA_V_EXIT=0\nOMEGA_V_OK\nOMEGA_V_CWD=/workspace\n", exitCode: 0 };
      }
    });

    expect(result.passed).toBe(true);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain("/workspace/out.txt");
    expect(commands[0]).not.toContain("/app/out.txt");
    expect(commands[1]).toContain("cat /workspace/out.txt");
    expect(commands[1]).not.toContain("cat /app/out.txt");
  });

  it("does not rerun a non-idempotent public git commit after the final state exists", async () => {
    const commands: string[] = [];
    const result = await verifyAgainstSpec({
      contract: {
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "runs", command: 'git commit -m "add hello.html"' }],
        sizeLimits: [],
        examples: []
      },
      exec: async (command) => {
        commands.push(command);
        return { stdout: "OMEGA_V_OK\n", exitCode: 0 };
      }
    });

    expect(result).toMatchObject({ passed: true, strongVerified: true, decisiveKinds: ["runs"] });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("git status --porcelain");
    expect(commands[0]).toContain("git log -1 --format=%s");
    expect(commands[0]).not.toContain("git commit -m");
  });

  it("executes public examples instead of a literal command-template metavariable", async () => {
    const commands: string[] = [];
    const result = await verifyAgainstSpec({
      contract: {
        deliverables: [],
        statedCheck: null,
        properties: [{ kind: "runs", command: "python3 /app/polyglot/main.py.c N" }],
        sizeLimits: [],
        examples: [
          { description: "base zero", input: "0", expected: "0" },
          { description: "base one", input: "1", expected: "1" }
        ]
      },
      exec: async (command) => {
        commands.push(command);
        return { stdout: "OMEGA_V_OK\n", exitCode: 0 };
      }
    });

    expect(result).toMatchObject({ passed: true, strongVerified: true, decisiveKinds: ["runs"] });
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain("python3 /app/polyglot/main.py.c 0");
    expect(commands[1]).toContain("python3 /app/polyglot/main.py.c 1");
    expect(commands.join("\n")).not.toMatch(/main\.py\.c N\b/);
  });

  it("passes when the deliverable exists", async () => {
    const contract = parseContract(DELIVERABLE_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: passingExec });
    expect(r.passed).toBe(true);
  });

  it("fails when the deliverable is missing and classifies it as a WEAK failure", async () => {
    const contract = parseContract(DELIVERABLE_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: failingExec });
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/missing or empty/);
    expect(r.failures).toHaveLength(1);
    expect(r.failures?.[0]).toMatchObject({ kind: "deliverable", strength: "weak" });
  });

  it("classifies a failed stated acceptance check as STRONG", async () => {
    const contract = parseContract(STATED_CHECK_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ stated: false }) });
    expect(r.passed).toBe(false);
    expect(r.failures).toHaveLength(1);
    expect(r.failures?.[0]).toMatchObject({ kind: "statedCheck", strength: "strong" });
  });

  it("classifies a failed python_callable property as STRONG", async () => {
    const contract = parseContract(PYTHON_CALLABLE_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ property: false }) });
    expect(r.passed).toBe(false);
    expect(r.failures).toHaveLength(1);
    expect(r.failures?.[0]).toMatchObject({ kind: "python_callable", strength: "strong" });
  });

  it("runs ALL checks (no early-exit) and surfaces the STRONG failure first in reason", async () => {
    // WEAK deliverable miss + STRONG python_callable miss: both collected, reason prefers the strong one.
    const contract = parseContract(MIXED_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ deliverable: false, property: false }) });
    expect(r.passed).toBe(false);
    expect(r.failures).toHaveLength(2);
    expect(r.failures?.map((f) => f.strength).sort()).toEqual(["strong", "weak"]);
    // reason surfaces the strong failure (python_callable), not the weak deliverable miss
    expect(r.reason).toMatch(/python_callable/);
  });

  it("orders a public clone procedure and carries its inferred destination in an isolated client workspace", async () => {
    const task = [
      "Run `git clone user@server:/git/server`.",
      "Then run `echo \"hello world\" > hello.html`.",
      "Then run `git add hello.html`.",
      "Then run `git commit -m \"add hello.html\"`.",
      "Finally run `git push origin master`."
    ].join(" ");
    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [
        { kind: "runs", command: "git push origin master" },
        { kind: "runs", command: "git clone user@server:/git/server" },
        { kind: "runs", command: "git commit -m \"add hello.html\"" },
        { kind: "runs", command: "echo \"hello world\" > hello.html" },
        { kind: "runs", command: "git add hello.html" }
      ],
      sizeLimits: []
    }), task)!;
    expect(contract.properties).toEqual([
      { kind: "runs", command: "git clone user@server:/git/server", nextCwd: "/app/server" },
      { kind: "runs", command: "echo \"hello world\" > hello.html" },
      { kind: "runs", command: "git add hello.html" },
      { kind: "runs", command: "git commit -m \"add hello.html\"" },
      { kind: "runs", command: "git push origin master" }
    ]);
    const commands: string[] = [];
    const result = await verifyAgainstSpec({
      contract,
      exec: async (command) => {
        commands.push(command);
        if (command.includes("OMEGA_V_PROC=")) {
          return {
            stdout: "OMEGA_V_ROOT=/app\nOMEGA_V_PROC=/app/.omega-verifier-client.TEST\n",
            exitCode: 0
          };
        }
        return {
          stdout: "OMEGA_V_OK\nOMEGA_V_CWD=/app/.omega-verifier-client.TEST/server\n",
          exitCode: 0
        };
      }
    });

    expect(result.passed).toBe(true);
    expect(commands).toHaveLength(6);
    expect(commands[0]).toContain(".omega-verifier-client.XXXXXX");
    expect(commands[1]).toContain("cd -P /app/.omega-verifier-client.TEST");
    expect(commands.slice(2).every((command) =>
      command.includes("cd -P /app/.omega-verifier-client.TEST/server")
    )).toBe(true);
  });

  it("rejects unsafe runs cwd metadata and never adopts failed or out-of-workspace cwd markers", async () => {
    const task = "Run `mkdir server` in `../outside`.";
    const rejected = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "runs", command: "mkdir server", cwd: "../outside" }],
      sizeLimits: []
    }), task)!;
    expect(rejected.properties).toEqual([]);
    const outside = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "runs", command: "mkdir server", cwd: "/tmp/outside" }],
      sizeLimits: []
    }), `${task} /tmp/outside`)!;
    expect(outside.properties).toEqual([]);

    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "runs", command: "first", nextCwd: "server" }, { kind: "runs", command: "second" }],
      sizeLimits: []
    }))!;
    const commands: string[] = [];
    let invocation = 0;
    await verifyAgainstSpec({
      contract,
      exec: async (command) => {
        commands.push(command);
        invocation += 1;
        return invocation === 1
          ? { stdout: "OMEGA_V_PROP_FAIL: nope\nOMEGA_V_CWD=/tmp/escape\n", exitCode: 1 }
          : { stdout: "OMEGA_V_OK\nOMEGA_V_CWD=/app\n", exitCode: 0 };
      }
    });
    expect(commands[1]).toContain('OMEGA_V_CWD="$PWD"');
    expect(commands[1]).not.toContain("cd -P /app/server");
  });

  it("reports inconclusive when no runnable check exists", async () => {
    const contract = parseContract(EMPTY_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: passingExec });
    expect(r.passed).toBe(false);
    expect(r.executedVerificationStatus).toBe("not-run");
    expect(r.inconclusive).toBe(true);
    expect(r.failures).toBeUndefined();
    // FAIL-CLOSED: an inconclusive result is never decisively verified.
    expect(r.strongVerified).toBe(false);
    expect(r.decisiveKinds).toEqual([]);
  });

  // INVARIANT (the D6 defect, stated as a law rather than a case): `inconclusive` says NOTHING is
  // runnable and `strongChecksExpected` says something decisive was EXPECTED. A contract asserting
  // both demands a check it has already proven it cannot run — the agent can never satisfy it, so
  // every permitted repair round is spent and the turn is lost. Examples used to set
  // `strongChecksExpected` on their own, which made that contradiction the GUARANTEED outcome for
  // every example-only spec.
  it("never reports a decisive check as EXPECTED while reporting nothing was runnable", async () => {
    for (const json of [EMPTY_CONTRACT_JSON, EXAMPLE_ONLY_CONTRACT_JSON]) {
      const r = await verifyAgainstSpec({ contract: parseContract(json)!, exec: passingExec });
      expect(r.inconclusive).toBe(true);
      expect(r.strongChecksExpected).toBe(false);
    }
  });

  // Examples ARE decisive once the spec also publishes a carrier to run them through — the `runs`
  // command template `specRunTemplateExampleChecks` materializes. The fix must not blunt that.
  it("still expects a decisive check when examples have a runnable carrier", async () => {
    const contract = parseContract(JSON.stringify({
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "runs", command: "python3 /app/solve.py INPUT" }],
      sizeLimits: [],
      examples: [{ description: "case", input: "2", expected: "4" }]
    }))!;
    const r = await verifyAgainstSpec({ contract, exec: passingExec });
    expect(r.inconclusive).toBeFalsy();
    expect(r.strongChecksExpected).toBe(true);
  });

  // (a) WEAK-ONLY pass: the deliverable merely EXISTS → passed may be true, but strongVerified MUST be false
  // (this is exactly the regex-chess failure — existence-only "passed" must not count as verified).
  it("a deliverable-existence-only pass is passed:true but strongVerified:false (no decisive check)", async () => {
    const contract = parseContract(DELIVERABLE_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: passingExec });
    expect(r.passed).toBe(true);
    expect(r.strongVerified).toBe(false);
    expect(r.decisiveKinds).toEqual([]);
  });

  // A `json` array-SHAPE check that passes is still WEAK — shape alone is not a decisive verification.
  it("a json array-shape-only pass is passed:true but strongVerified:false", async () => {
    const contract = parseContract(WEAK_JSON_ARRAY_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ property: true }) });
    expect(r.passed).toBe(true);
    expect(r.strongVerified).toBe(false);
    expect(r.decisiveKinds).toEqual([]);
  });

  // (b) STRONG pass: the spec's own stated acceptance check passes → strongVerified true, decisiveKinds non-empty.
  it("a passing STRONG stated check ⇒ strongVerified:true with decisiveKinds non-empty", async () => {
    const contract = parseContract(STATED_CHECK_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ stated: true }) });
    expect(r.passed).toBe(true);
    expect(r.strongVerified).toBe(true);
    expect(r.decisiveKinds).toContain("statedCheck");
  });

  // (b') STRONG pass via a behavioral property (python_callable) ⇒ strongVerified true, the kind recorded.
  it("a passing STRONG python_callable property ⇒ strongVerified:true and the kind is decisive", async () => {
    const contract = parseContract(PYTHON_CALLABLE_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ property: true }) });
    expect(r.passed).toBe(true);
    expect(r.strongVerified).toBe(true);
    expect(r.decisiveKinds).toContain("python_callable");
  });

  // MIXED: a WEAK deliverable miss alongside a STRONG passing property ⇒ overall NOT passed, so strongVerified
  // is false even though a strong check passed (decisiveKinds still records the strong pass for telemetry).
  it("a strong pass alongside a weak FAILURE is not strongVerified (run did not fully pass)", async () => {
    const contract = parseContract(MIXED_CONTRACT_JSON)!;
    const r = await verifyAgainstSpec({ contract, exec: routedExec({ deliverable: false, property: true }) });
    expect(r.passed).toBe(false);
    expect(r.strongVerified).toBe(false);
    expect(r.decisiveKinds).toContain("python_callable");
  });
});

describe("createExecutedAdversarialVerifier", () => {
  const generateDeliverable = async (): Promise<string> => DELIVERABLE_CONTRACT_JSON;
  const generateEmpty = async (): Promise<string> => EMPTY_CONTRACT_JSON;
  const generateStated = async (): Promise<string> => STATED_CHECK_CONTRACT_JSON;
  const generateMixed = async (): Promise<string> => MIXED_CONTRACT_JSON;
  const statedTask = "produce /app/out.txt; verify it with `cat /app/out.txt`.";

  // (a) STRONG check failure → bounce (accept:false) with a concrete refutation.
  it("refuses (accept:false) with a refutation when a STRONG check fails", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateStated, exec: routedExec({ stated: false }) });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(false);
    expect(v.executedVerificationStatus).toBe("failed");
    expect(typeof v.refutation).toBe("string");
    expect((v.refutation ?? "").length).toBeGreaterThan(0);
    expect(v.refutation).toMatch(/stated acceptance check/);
  });

  // (b) WEAK-only check failure (no strong check) → ACCEPT (advisory only, never bounce). This is the
  // churn-regression fix: a weak shape/existence miss must NOT force the agent to "fix" correct work.
  it("accepts (accept:true) when ONLY a WEAK check fails (the churn fix)", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateDeliverable, exec: failingExec });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(true);
    expect(v.refutation).toBeUndefined();
  });

  it("can promote missing deliverables into bounce-worthy failures for benchmark workers", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateDeliverable,
      exec: failingExec,
      treatMissingDeliverablesAsStrong: true
    });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(false);
    expect(v.executedVerificationStatus).toBe("failed");
    expect(v.refutation).toMatch(/required deliverable missing or empty/);
  });

  // (b') WEAK fails but STRONG passes → still ACCEPT (the strong evidence governs).
  it("accepts (accept:true) when a WEAK check fails but the STRONG check passes", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateMixed,
      exec: routedExec({ deliverable: false, property: true })
    });
    const v = await verifier.verify({
      task: "Produce /app/out.txt and expose callable f from /app/m.py.",
      claimedSolution: "done"
    });
    expect(v.accept).toBe(true);
    expect(v.refutation).toBeUndefined();
  });

  // (c) STRONG fail + WEAK fail → bounce (the strong failure wins); refutation carries ONLY the strong one.
  it("refuses (accept:false) when a STRONG check fails alongside a WEAK failure", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateMixed,
      exec: routedExec({ deliverable: false, property: false })
    });
    const v = await verifier.verify({
      task: "Produce /app/out.txt and expose callable f from /app/m.py.",
      claimedSolution: "done"
    });
    expect(v.accept).toBe(false);
    expect(v.refutation).toMatch(/python_callable/);
    // the refutation is built from the STRONG failures only — the weak deliverable miss is not in it
    expect(v.refutation).not.toMatch(/missing or empty/);
  });

  it("accepts (accept:true) when the executed check passes", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateDeliverable, exec: passingExec });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(true);
    expect(v.refutation).toBeUndefined();
  });

  it("accepts (accept:true) when a STRONG stated exit_zero check passes", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateStated, exec: routedExec({ stated: true }) });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(true);
    expect(v.executedVerificationStatus).toBe("passed");
    expect(v.refutation).toBeUndefined();
  });

  // (d) Inconclusive (no runnable check) → accept.
  it("accepts (accept:true) when the contract is inconclusive (no runnable check)", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateEmpty, exec: passingExec });
    const v = await verifier.verify({ task: "do something unverifiable", claimedSolution: "done" });
    expect(v.accept).toBe(true);
    expect(v.executedVerificationStatus).toBe("not-run");
  });

  // LIVE REGRESSION (campaign corpus10k): "write this function; here are its examples" is the whole
  // shape of HumanEval/BigCodeBench/EvalPlus and of the same request asked in chat. It extracted to an
  // example-only contract, which declined with "no executable witness was available" — and because the
  // contract is memoized on the UNCHANGED task spec, every repair round re-derived the identical
  // verdict. Eleven of 117 graded attempts burned their whole repair budget this way; six of them held
  // answers the benchmarks' own official graders then passed.
  it("abstains instead of refuting when the spec publishes only examples", async () => {
    const generateExampleOnly = async (): Promise<string> => EXAMPLE_ONLY_CONTRACT_JSON;
    const verifier = createExecutedAdversarialVerifier({ generate: generateExampleOnly, exec: passingExec });
    const v = await verifier.verify({
      task: "Write numerical_letter_grade(grades). Example: [4.0, 3, 1.7, 2, 3.5] -> ['A+','B','C-','C','A-']",
      claimedSolution: "def numerical_letter_grade(grades): ..."
    });
    expect(v.accept).toBe(true);
    expect(v.refutation).toBeUndefined();
    expect(v.executedVerificationStatus).toBe("not-run");
  });

  // HONESTY: zero checks ran, so the run is UNVERIFIED. Accepting is right; recording it as `verified`
  // is not — the runtime keys its receipt off `verificationUnavailable`, and without it an abstention
  // was written into the durable record as a verified completion.
  it("types an inconclusive acceptance as an abstention, never as a verified completion", async () => {
    const verifier = createExecutedAdversarialVerifier({ generate: generateEmpty, exec: passingExec });
    const v = await verifier.verify({ task: "do something unverifiable", claimedSolution: "done" });
    expect(v.accept).toBe(true);
    expect(v.verificationUnavailable).toBe("executable_witness");
  });

  it("executes an isolation canary and disposes the attempt when the contract has no checks", async () => {
    const commands: string[] = [];
    let disposed = false;
    const verifier = createIsolatedExecutedAdversarialVerifier({
      generate: generateEmpty,
      beginAttempt: async () => ({
        workspaceRoot: "/app",
        exec: async (command) => {
          commands.push(command);
          return { stdout: "", exitCode: 0 };
        },
        dispose: async () => {
          disposed = true;
        }
      }),
      onError: "block"
    });

    const result = await verifier.verify({ task: "say hello", claimedSolution: "hello" });

    expect(result).toMatchObject({ accept: true, verdict: "uncertain" });
    expect(commands).toEqual([OMEGA_EXECUTED_SPEC_VERIFIER_ISOLATION_CANARY_COMMAND]);
    expect(disposed).toBe(true);
  });

  it("accepts (accept:true) fail-open when the extractor/exec throws", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: async () => {
        throw new Error("sandbox down");
      }
    });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(true);
  });

  it("refuses malformed extractor output when configured fail-closed", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => "not json",
      exec: passingExec,
      onError: "block"
    });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(false);
    expect(v.executedVerificationStatus).toBe("not-run");
    expect(v.refutation).toMatch(/fail-closed/);
  });

  it("refuses sandbox execution errors when configured fail-closed", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: async () => {
        throw new Error("sandbox down");
      },
      onError: "block"
    });
    const v = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(v.accept).toBe(false);
    expect(v.executedVerificationStatus).toBe("not-run");
    expect(v.refutation).toMatch(/fail-closed/);
  });

  it("restores a fresh verifier attempt before a retry can observe checker-created state", async () => {
    const contract = JSON.stringify({
      deliverables: [],
      statedCheck: { command: "false", expected: { kind: "exit_zero" } },
      properties: [{ kind: "runs", command: "clone-public-client" }],
      sizeLimits: []
    });
    let checkerCreatedClient = false;
    let attempts = 0;
    let restores = 0;
    const execute = async (command: string): Promise<SpecExecResult> => {
      if (command.includes("OMEGA_PROP=")) {
        if (checkerCreatedClient) {
          return { stdout: "OMEGA_V_PROP_FAIL: checker client already exists\nOMEGA_V_CWD=/app\n", exitCode: 1 };
        }
        checkerCreatedClient = true;
        return { stdout: "OMEGA_V_OK\nOMEGA_V_CWD=/app/client\n", exitCode: 0 };
      }
      return { stdout: "OMEGA_V_EXIT=1\nOMEGA_V_CWD=/app/client\n", exitCode: 1 };
    };
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      beginAttempt: async () => {
        attempts += 1;
        const before = checkerCreatedClient;
        return {
          exec: execute,
          workspaceRoot: "/app",
          dispose: async () => {
            checkerCreatedClient = before;
            restores += 1;
          }
        };
      },
      exec: execute
    });

    const task = "Run `clone-public-client`; then run `false`.";
    const first = await verifier.verify({ task, claimedSolution: "first" });
    const second = await verifier.verify({ task, claimedSolution: "second" });

    expect(first.accept).toBe(false);
    expect(second.accept).toBe(false);
    expect(attempts).toBe(2);
    expect(restores).toBe(2);
    expect(checkerCreatedClient).toBe(false);
    expect(second.refutation).not.toContain("already exists");
  });

  it("fails closed without leaking executed output when isolated attempt cleanup also fails", async () => {
    const execute = routedExec({ stated: false });
    const secret = "provider-dispose-secret-91f6a";
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: execute,
      beginAttempt: async () => ({
        exec: execute,
        workspaceRoot: "/app",
        dispose: async () => {
          throw new Error(`provider dispose failed; token=${secret}`);
        }
      }),
      onError: "block"
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.refutation).toBe(
      "executed verification attempt cleanup failed (fail-closed); verifier resources may remain"
    );
    expect(result.refutation).not.toContain(secret);
  });

  it("never fail-opens or leaks an isolated attempt staging failure", async () => {
    const secret = "staging-cleanup-secret-6ccf2d";
    let executeCalls = 0;
    const execute: SpecExecFn = async (...args) => {
      executeCalls += 1;
      return passingExec(...args);
    };
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: execute,
      beginAttempt: async () => {
        throw new Error(`failed to unpause source; token=${secret}`);
      },
      isolationUnavailable: "abstain"
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.verdict).toBe("uncertain");
    expect(result.refutation).toBe(
      "executed verification attempt staging failed (fail-closed); verifier containment could not be certified"
    );
    expect(result.refutation).not.toContain(secret);
    expect(executeCalls).toBe(0);
  });

  it("refuses direct callers that omit the required isolated attempt boundary", async () => {
    const verifier = createIsolatedExecutedAdversarialVerifier({
      generate: generateStated
    } as ExecutedAdversarialVerifierOptions);

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });

    expect(result).toMatchObject({ verdict: "uncertain", accept: false });
    expect(result.refutation).toMatch(/verification attempt staging failed/);
  });

  it.each([
    ["abstain", true],
    ["block", false]
  ] as const)("maps a typed isolated dependency gap through the %s policy", async (policy, expectedAccept) => {
    let executeCalls = 0;
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: async (...args) => {
        executeCalls += 1;
        return passingExec(...args);
      },
      beginAttempt: async () => {
        throw new SandboxExecutedVerificationInconclusiveError("source-network-enabled");
      },
      isolationUnavailable: policy
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });

    expect(result).toMatchObject({
      verdict: "uncertain",
      accept: expectedAccept,
      verificationUnavailable: "isolated_source_dependencies"
    });
    expect(result.refutation).not.toContain("source-network-enabled");
    expect(executeCalls).toBe(0);
  });

  it("recognizes a typed dependency gap from a separately resolved core package", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: passingExec,
      beginAttempt: async () => {
        throw {
          code: OMEGA_SANDBOX_EXECUTED_VERIFICATION_INCONCLUSIVE,
          reason: "source-services-required"
        };
      },
      isolationUnavailable: "abstain"
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });

    expect(result).toMatchObject({
      verdict: "uncertain",
      accept: true,
      verificationUnavailable: "isolated_source_dependencies"
    });
  });

  it("never fail-opens an isolated attempt cleanup failure after checks pass", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: passingExec,
      beginAttempt: async () => ({
        exec: passingExec,
        workspaceRoot: "/app",
        dispose: async () => {
          throw new Error("verifier container still exists");
        }
      })
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.verdict).toBe("uncertain");
    expect(result.refutation).toBe(
      "executed verification attempt cleanup failed (fail-closed); verifier resources may remain"
    );
    expect(result.refutation).not.toContain("verifier container still exists");
  });

  it("never fail-opens a combined execution and isolated cleanup failure", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: passingExec,
      beginAttempt: async () => ({
        exec: async () => {
          throw new Error("verifier exec transport failed");
        },
        workspaceRoot: "/app",
        dispose: async () => {
          throw new Error("verifier cleanup confirmation failed");
        }
      })
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.refutation).toBe(
      "executed verification execution and cleanup both failed (fail-closed); verifier containment could not be certified"
    );
    expect(result.refutation).not.toContain("verifier exec transport failed");
    expect(result.refutation).not.toContain("verifier cleanup confirmation failed");
  });

  it("withholds executed check stdout and stderr from verifier refutations", async () => {
    const secret = "omega-verifier-secret-4f529a";
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: async () => ({
        stdout: `OMEGA_V_EXIT=1 token=${secret}\n`,
        stderr: `authorization: Bearer ${secret}\n`,
        exitCode: 1
      }),
      onError: "block"
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.refutation).toContain("stdout and stderr withheld");
    expect(result.refutation).toContain("exit_code=1");
    expect(result.refutation).not.toContain(secret);
  });

  it("withholds thrown verifier transport details from fail-closed refutations", async () => {
    const secret = "omega-transport-secret-a89c2c";
    const verifier = createExecutedAdversarialVerifier({
      generate: generateStated,
      exec: async () => {
        throw new Error(`transport failed with token ${secret}`);
      },
      onError: "block"
    });

    const result = await verifier.verify({ task: statedTask, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.refutation).toContain("error output withheld");
    expect(result.refutation).not.toContain(secret);
  });

  it("still accepts a valid empty contract in fail-closed mode", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: generateEmpty,
      exec: passingExec,
      onError: "block"
    });
    const v = await verifier.verify({ task: "answer a casual question", claimedSolution: "done" });
    expect(v.accept).toBe(true);
  });

  // WAS: "fails closed when public examples exist but no example executor is available", asserting
  // `accept: false`. That expectation was measured wrong on campaign corpus10k. Failing closed here is
  // not a safety property, because there is no unsafe act to prevent and no state the agent can reach
  // that would change the answer: the contract is memoized on the UNCHANGED task spec, so every repair
  // round re-derives the identical "nothing runnable" verdict until the budget is gone. The behaviour
  // it pinned destroyed 11 of 117 graded attempts, 6 of them holding answers the benchmarks' own
  // official graders then passed. The subject is still covered — more strictly, since the abstention
  // must now also be TYPED so the durable record cannot call it verified.
  it("abstains, typed, when public examples exist but no example executor is available", async () => {
    const task = "For input `one`, the expected result is `two`.";
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        requiredMechanisms: [],
        mechanismGroundings: [],
        examples: [{ input: "one", expected: "two" }],
        sizeLimits: []
      }),
      exec: passingExec
    });

    await expect(verifier.verify({ task, claimedSolution: "done" })).resolves.toMatchObject({
      // Accept, because refusing here discards work on the strength of never having looked.
      accept: true,
      verdict: "uncertain",
      executedVerificationStatus: "not-run",
      // Still TYPED as absence of evidence, so the loop can tell "I looked and found a flaw" from
      // "I never looked", and so the receipt reads `abstained` rather than `verified`.
      verificationUnavailable: "executable_witness"
    });
    // An abstention is not a refutation: nothing may be reported as a flaw in the answer.
    await expect(verifier.verify({ task, claimedSolution: "done" })).resolves.not.toHaveProperty("refutation");
  });

  it("does not invent a phantom example check after every executable strong check passes", async () => {
    const requirement = "git server";
    const checkedRequirement = "curl http://server:8080/hello.html";
    const task = [
      `Create /app/server as a ${requirement}.`,
      `Run \`${checkedRequirement}\` and expect \`hello world\`.`
    ].join("\n");
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => JSON.stringify({
        deliverables: ["/app/server"],
        statedCheck: {
          command: "curl http://server:8080/hello.html",
          expected: { kind: "equals_text", text: "hello world" }
        },
        properties: [],
        requiredMechanisms: [requirement, checkedRequirement],
        mechanismGroundings: [{ mechanism: checkedRequirement, check: { kind: "statedCheck" } }],
        examples: [{ input: "curl http://server:8080/hello.html", expected: "hello world" }],
        sizeLimits: []
      }),
      exec: routedExec({ deliverable: true, stated: true }),
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    await expect(verifier.verify({ task, claimedSolution: "done" })).resolves.toMatchObject({
      accept: true,
      verdict: "uncertain",
      requirementToCheckEvidence: [
        { requirement, status: "unverified" },
        { requirement: checkedRequirement, status: "unverified" }
      ]
    });
  });

  it("honestly abstains when public behavior has no spec-stated executable witness", async () => {
    const requirement = "Support interactive programs and Ctrl-C without terminating the shell.";
    const task = `Create /app/headless-terminal. ${requirement}`;
    const contract = JSON.stringify({
      deliverables: ["/app/headless-terminal"],
      statedCheck: null,
      properties: [],
      requiredMechanisms: [requirement],
      mechanismGroundings: [],
      sizeLimits: []
    });
    let generateCalls = 0;
    const commands: string[] = [];
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => {
        generateCalls += 1;
        return contract;
      },
      exec: async (command) => {
        commands.push(command);
        return { stdout: "OMEGA_EXISTS\n", exitCode: 0 };
      },
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    const result = await verifier.verify({ task, claimedSolution: "done" });

    expect(result).toMatchObject({
      accept: true,
      verdict: "uncertain",
      requirementToCheckEvidence: [{ requirement, status: "unverified" }]
    });
    expect(result.refutation).toBeUndefined();
    expect(generateCalls).toBe(2);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("test -s /app/headless-terminal");
  });

  it("honestly abstains on remaining commandless behavior after every structured strong check passes", async () => {
    const importRequirement = "from headless_terminal import HeadlessTerminal";
    const behaviorRequirement = "Supports interactive programs";
    const task = [
      `Create /app/headless_terminal.py so it can be imported with ${importRequirement}.`,
      behaviorRequirement
    ].join("\n");
    const contract = JSON.stringify({
      deliverables: ["/app/headless_terminal.py"],
      statedCheck: null,
      properties: [{
        kind: "python_callable",
        path: "/app/headless_terminal.py",
        functions: ["HeadlessTerminal"]
      }],
      requiredMechanisms: [importRequirement, behaviorRequirement],
      mechanismGroundings: [{ mechanism: importRequirement, check: { kind: "property", index: 0 } }],
      sizeLimits: []
    });
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      exec: routedExec({ deliverable: true, property: true }),
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    await expect(verifier.verify({ task, claimedSolution: "done" })).resolves.toMatchObject({
      accept: true,
      verdict: "uncertain",
      requirementToCheckEvidence: [
        { requirement: importRequirement, checkId: "property:0", status: "verified" },
        { requirement: behaviorRequirement, status: "unverified" }
      ]
    });
  });

  it("honestly abstains when unrelated strong checks pass but terminal behavior publishes no witness", async () => {
    const shellRequirement = "Mimics a terminal that starts as an interactive bash shell.";
    const programRequirement = "Supports interactive programs.";
    const task = [
      "Create /app/headless_terminal.py and expose HeadlessTerminal.",
      shellRequirement,
      programRequirement
    ].join("\n");
    const contract = JSON.stringify({
      deliverables: ["/app/headless_terminal.py"],
      statedCheck: null,
      properties: [{
        kind: "python_callable",
        path: "/app/headless_terminal.py",
        functions: ["HeadlessTerminal"]
      }],
      requiredMechanisms: [shellRequirement, programRequirement],
      mechanismGroundings: [],
      sizeLimits: []
    });
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      exec: routedExec({ deliverable: true, property: true }),
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    await expect(verifier.verify({ task, claimedSolution: "done" })).resolves.toMatchObject({
      accept: true,
      verdict: "uncertain",
      requirementToCheckEvidence: [
        { requirement: shellRequirement, status: "unverified" },
        { requirement: programRequirement, status: "unverified" }
      ]
    });

    const failingVerifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      exec: routedExec({ deliverable: true, property: false }),
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });
    await expect(failingVerifier.verify({ task, claimedSolution: "done" })).resolves.toMatchObject({
      accept: false,
      verdict: "likely_wrong",
      refutation: expect.stringMatching(/python_callable/)
    });
  });

  it("does not abstain past a structured strong check that could not run", async () => {
    const importRequirement = "from headless_terminal import HeadlessTerminal";
    const behaviorRequirement = "Supports interactive programs";
    const task = `Create /app/headless_terminal.py. ${importRequirement}. ${behaviorRequirement}.`;
    const contract = JSON.stringify({
      deliverables: ["/app/headless_terminal.py"],
      statedCheck: null,
      properties: [{
        kind: "python_callable",
        path: "/app/headless_terminal.py",
        functions: ["HeadlessTerminal"]
      }],
      requiredMechanisms: [importRequirement, behaviorRequirement],
      mechanismGroundings: [{ mechanism: importRequirement, check: { kind: "property", index: 0 } }],
      sizeLimits: []
    });
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      exec: async (command) => command.includes("OMEGA_EXISTS")
        ? { stdout: "OMEGA_EXISTS\n", exitCode: 0 }
        : { stdout: "OMEGA_V_INSUFFICIENT: python unavailable\n", exitCode: 0 },
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    const result = await verifier.verify({ task, claimedSolution: "done" });
    expect(result.accept).toBe(false);
    expect(result.requirementToCheckEvidence).toEqual([
      { requirement: importRequirement, checkId: "property:0", checkKind: "python_callable", status: "unverified" },
      { requirement: behaviorRequirement, status: "unverified" }
    ]);
  });

  it("does not abstain past a missing deliverable in strict benchmark mode", async () => {
    const requirement = "Support interactive programs and Ctrl-C without terminating the shell.";
    const task = `Create /app/headless-terminal. ${requirement}`;
    const contract = JSON.stringify({
      deliverables: ["/app/headless-terminal"],
      statedCheck: null,
      properties: [],
      requiredMechanisms: [requirement],
      mechanismGroundings: [],
      sizeLimits: []
    });
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => contract,
      exec: async () => ({ stdout: "OMEGA_MISSING\n", exitCode: 1 }),
      onError: "block",
      treatMissingDeliverablesAsStrong: true
    });

    const result = await verifier.verify({ task, claimedSolution: "done" });

    expect(result).toMatchObject({ accept: false, verdict: "likely_wrong" });
    expect(result.refutation).toMatch(/required deliverable missing or empty/);
  });
});

describe("parseContract examples (spec-stated ground-truth cases)", () => {
  it("parses an examples array into contract.examples with the right entries (description defaults to \"\")", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        sizeLimits: [],
        examples: [
          { description: "matches an email", input: "a@b.com", expected: "match" },
          { input: "not-an-email", expected: "no match" } // no description → defaults to ""
        ]
      })
    );
    expect(c?.examples).toEqual([
      { description: "matches an email", input: "a@b.com", expected: "match" },
      { description: "", input: "not-an-email", expected: "no match" }
    ]);
  });

  it("drops malformed/partial example entries (missing/non-string input or expected, non-objects)", () => {
    const c = parseContract(
      JSON.stringify({
        deliverables: [],
        statedCheck: null,
        properties: [],
        sizeLimits: [],
        examples: [
          { description: "ok", input: "x", expected: "y" },
          { description: "missing expected", input: "x" },
          { description: "missing input", expected: "y" },
          { description: "non-string input", input: 5, expected: "y" },
          "not an object",
          null
        ]
      })
    );
    expect(c?.examples).toEqual([{ description: "ok", input: "x", expected: "y" }]);
  });

  it("defaults examples to [] when absent", () => {
    const c = parseContract('{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}');
    expect(c?.examples).toEqual([]);
  });
});

describe("extractContract", () => {
  it("parses the extractor's output via the injected generate", async () => {
    const c = await extractContract({ spec: "make /app/out.txt", generate: async () => DELIVERABLE_CONTRACT_JSON });
    expect(c.deliverables).toEqual(["/app/out.txt"]);
  });

  it("returns the empty contract when generate throws", async () => {
    const c = await extractContract({
      spec: "x",
      generate: async () => {
        throw new Error("model down");
      }
    });
    expect(c.deliverables).toEqual([]);
    expect(c.statedCheck).toBeNull();
  });

  it("throws on malformed output when strict extraction is requested", async () => {
    await expect(extractContract({
      spec: "x",
      generate: async () => "not json",
      onError: "throw"
    })).rejects.toThrow(/malformed output/);
  });

  it("repairs a strict contract whose public mechanisms lack distinct spec-derived strong checks", async () => {
    const requirement = "Expose callable f from /app/m.py.";
    const spec = `${requirement}\n`;
    let calls = 0;
    const contract = await extractContract({
      spec,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return JSON.stringify(calls === 1
          ? {
              deliverables: [],
              statedCheck: null,
              properties: [],
              requiredMechanisms: [requirement],
              mechanismGroundings: [],
              sizeLimits: []
            }
          : {
              deliverables: [],
              statedCheck: null,
              properties: [{ kind: "python_callable", path: "/app/m.py", functions: ["f"] }],
              requiredMechanisms: [requirement],
              mechanismGroundings: [{ mechanism: requirement, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            });
      }
    });

    expect(calls).toBe(2);
    expect(contract.mechanismGroundings).toEqual([
      { mechanism: requirement, check: { kind: "property", propertyIndex: 0 } }
    ]);
  });

  it("keeps public shell order when a repair response adds missing procedure steps", async () => {
    const requirement = "Complete the client procedure.";
    const spec = [
      requirement,
      "Run `git clone user@server:/git/server`.",
      "Run `echo \"hello world\" > hello.html`.",
      "Run `git add hello.html`.",
      "Run `git commit -m \"add hello.html\"`.",
      "Run `git push origin master`."
    ].join(" ");
    let calls = 0;
    const contract = await extractContract({
      spec,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return JSON.stringify({
          deliverables: [],
          statedCheck: null,
          properties: calls === 1
            ? [
                { kind: "runs", command: "git clone user@server:/git/server" },
                { kind: "runs", command: "git push origin master" }
              ]
            : [
                { kind: "runs", command: "git commit -m \"add hello.html\"" },
                { kind: "runs", command: "git add hello.html" },
                { kind: "runs", command: "echo \"hello world\" > hello.html" }
              ],
          requiredMechanisms: [requirement],
          mechanismGroundings: [],
          sizeLimits: []
        });
      }
    });

    expect(calls).toBe(2);
    expect(contract.properties).toEqual([
      { kind: "runs", command: "git clone user@server:/git/server", nextCwd: "/app/server" },
      { kind: "runs", command: "echo \"hello world\" > hello.html" },
      { kind: "runs", command: "git add hello.html" },
      { kind: "runs", command: "git commit -m \"add hello.html\"" },
      { kind: "runs", command: "git push origin master" }
    ]);
  });

  it("does not let a repair response drop an initially extracted public mechanism", async () => {
    const requirement = "The public command must be exercised.";
    let calls = 0;
    const contract = await extractContract({
      spec: `${requirement}\n`,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return JSON.stringify({
          deliverables: [],
          statedCheck: null,
          properties: [],
          requiredMechanisms: calls === 1 ? [requirement] : [],
          mechanismGroundings: [],
          sizeLimits: []
        });
      }
    });

    expect(calls).toBe(2);
    expect(contract.requiredMechanisms).toEqual([requirement]);
    expect(contract.mechanismGroundings).toEqual([]);
  });

  it("does not let a repair response erase an initial deliverable or stated check", async () => {
    const requirement = "Expose callable f from /app/m.py.";
    const task = `Create /app/out.txt and verify it with \`cat /app/out.txt\`. ${requirement}`;
    let calls = 0;
    const contract = await extractContract({
      spec: task,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return JSON.stringify(calls === 1
          ? {
              deliverables: ["/app/out.txt"],
              statedCheck: { command: "cat /app/out.txt", expected: { kind: "exit_zero" } },
              properties: [],
              requiredMechanisms: [requirement],
              mechanismGroundings: [],
              sizeLimits: []
            }
          : {
              deliverables: [],
              statedCheck: null,
              properties: [{ kind: "python_callable", path: "/app/m.py", functions: ["f"] }],
              requiredMechanisms: [requirement],
              mechanismGroundings: [{ mechanism: requirement, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            });
      }
    });

    expect(contract.deliverables).toEqual(["/app/out.txt"]);
    expect(contract.statedCheck).toEqual({ command: "cat /app/out.txt", expected: { kind: "exit_zero" } });
    expect(contract.properties).toEqual([{ kind: "python_callable", path: "/app/m.py", functions: ["f"] }]);
    expect(contract.mechanismGroundings).toEqual([
      { mechanism: requirement, check: { kind: "property", propertyIndex: 0 } }
    ]);
  });

  it("does not let a repair grounding collision erase a valid floor mapping", async () => {
    const first = "Expose callable first and callable alternate from /app/first.py.";
    const second = "Expose callable second from /app/second.py.";
    let calls = 0;
    const contract = await extractContract({
      spec: `${first}\n${second}`,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return JSON.stringify(calls === 1
          ? {
              deliverables: [],
              statedCheck: null,
              properties: [{ kind: "python_callable", path: "/app/first.py", functions: ["first"] }],
              requiredMechanisms: [first, second],
              mechanismGroundings: [{ mechanism: first, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            }
          : {
              deliverables: [],
              statedCheck: null,
              properties: [
                { kind: "python_callable", path: "/app/first.py", functions: ["alternate"] },
                { kind: "python_callable", path: "/app/second.py", functions: ["second"] }
              ],
              requiredMechanisms: [first, second],
              mechanismGroundings: [
                { mechanism: first, check: { kind: "property", index: 0 } },
                { mechanism: second, check: { kind: "property", index: 1 } }
              ],
              sizeLimits: []
            });
      }
    });

    expect(calls).toBe(2);
    expect(contract.mechanismGroundings).toEqual([
      { mechanism: first, check: { kind: "property", propertyIndex: 0 } },
      { mechanism: second, check: { kind: "property", propertyIndex: 2 } }
    ]);
  });

  it("keeps the first sanitized contract when the optional repair is malformed", async () => {
    const requirement = "Support interactive programs without terminating the shell.";
    let calls = 0;
    const contract = await extractContract({
      spec: `Create /app/headless-terminal. ${requirement}`,
      onError: "throw",
      generate: async () => {
        calls += 1;
        return calls === 1
          ? JSON.stringify({
              deliverables: ["/app/headless-terminal"],
              statedCheck: null,
              properties: [],
              requiredMechanisms: [requirement],
              mechanismGroundings: [],
              sizeLimits: []
            })
          : "not json";
      }
    });

    expect(calls).toBe(2);
    expect(contract.deliverables).toEqual(["/app/headless-terminal"]);
    expect(contract.requiredMechanisms).toEqual([requirement]);
  });

  it("keeps a per-task requirement floor across verifier retries", async () => {
    const requirement = "Support interactive programs without terminating the shell.";
    let generateCalls = 0;
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => {
        generateCalls += 1;
        return JSON.stringify({
          deliverables: [],
          statedCheck: null,
          properties: [],
          requiredMechanisms: generateCalls <= 2 ? [requirement] : [],
          mechanismGroundings: [],
          sizeLimits: []
        });
      },
      exec: passingExec,
      onError: "block"
    });

    const first = await verifier.verify({ task: requirement, claimedSolution: "first" });
    const second = await verifier.verify({ task: requirement, claimedSolution: "second" });

    expect(first.requirementToCheckEvidence).toEqual([{ requirement, status: "unverified" }]);
    expect(second.requirementToCheckEvidence).toEqual([{ requirement, status: "unverified" }]);
    expect(generateCalls).toBe(3);
  });

  it("does not accept a passed result when a decisive check was expected but abstained", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => PYTHON_CALLABLE_CONTRACT_JSON,
      exec: async () => ({ stdout: "OMEGA_V_INSUFFICIENT: no python interpreter\n", exitCode: 0 })
    });

    await expect(verifier.verify({ task: "Expose callable f from /app/m.py.", claimedSolution: "done" }))
      .resolves.toMatchObject({
        accept: false,
        verdict: "uncertain",
        refutation: expect.stringMatching(/decisive.*expected/i)
      });
  });

  it("does not accept a weak failure when every expected strong check abstained", async () => {
    const verifier = createExecutedAdversarialVerifier({
      generate: async () => MIXED_CONTRACT_JSON,
      exec: async (command) => command.includes("OMEGA_EXISTS")
        ? { stdout: "OMEGA_MISSING\n", exitCode: 1 }
        : { stdout: "OMEGA_V_INSUFFICIENT: no python interpreter\n", exitCode: 0 }
    });

    await expect(verifier.verify({ task: "Produce /app/out.txt and expose f from /app/m.py.", claimedSolution: "done" }))
      .resolves.toMatchObject({
        accept: false,
        verdict: "uncertain",
        refutation: expect.stringMatching(/decisive executed check was expected/i)
      });
  });

});
