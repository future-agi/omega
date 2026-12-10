// The integrating step's verifier-only mode, the default (`SOCIETY_INTEGRATOR_MODE_DEFAULT`): no step rewrites the
// members' parts; they are joined in plan order and `integrationVerifier`, when set, checks them. The rewriting
// integrator is not called, the telemetry's integrator says which path ran and whether members' changes to one path
// were left as a conflict, and `societyRequiredOutputsVerifier` reads only the folders the required outputs name.
// Deterministic members and verifiers, real temporary folders; no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// The mode's own exports are read off the module, so a build without them fails each test by name.
import * as society from "./society-runtime.js";
import { createMockDecompositionProvider, runSociety, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest, TraceEvent, TraceSink } from "./types.js";

const candidates = [
  { id: "alpha", name: "Alpha", capabilities: "research planning" },
  { id: "beta", name: "Beta", capabilities: "implement code" },
  { id: "gamma", name: "Gamma", capabilities: "test review" },
];
const parts = [
  { id: "p1", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "parser ready" },
  { id: "p2", objective: "Write the formatter", role: "implement", dependsOn: [], successCriterion: "formatter ready" },
];
const roles = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement code", required: true },
  { name: "critic", description: "test review", required: true },
];
/** The model integrator's instructions begin so (SOCIETY_INTEGRATOR_INSTRUCTIONS). */
const INTEGRATOR_PROMPT = "You integrate the work of a society of agents";

/** Each member answers `<member> wrote <part>`. */
const work: NonNullable<SocietyRuntimeOptions["workerExecutor"]> = async (input) => `${input.assignee} wrote ${input.subtaskId}`;

/** The run's options; `extra` is untyped so a test can pass a value the types refuse. */
function options(extra: Record<string, unknown> = {}): SocietyRuntimeOptions {
  return {
    roles,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(parts),
    checkQuotedCriteria: false, checkExecutionClaims: false, maxConcurrentSubtasks: 2,
    workerExecutor: work,
    termination: { maxRounds: 10, maxSubtaskRuns: 20, maxMessages: 200, maxWallClockMs: 60_000, perSubtaskMs: 15_000 },
    ...extra,
  } as SocietyRuntimeOptions;
}

/** The fields this mode adds to the telemetry's integrator, read off a result. */
function wiringOf(result: SocietyRunResult): Record<string, unknown> {
  const integrator = result.telemetry?.integrator as Record<string, unknown> | undefined;
  return {
    by: integrator?.["by"],
    integratorMode: integrator?.["integratorMode"],
    integratorRan: integrator?.["integratorRan"],
    integratorVerifyCalls: integrator?.["integratorVerifyCalls"],
    integratorRewriteCalls: integrator?.["integratorRewriteCalls"],
    memberConflict: integrator?.["memberConflict"],
    memberConflictPaths: integrator?.["memberConflictPaths"],
    integratorVerified: integrator?.["integratorVerified"],
    integratorChecksRun: integrator?.["integratorChecksRun"],
  };
}
/** The wiring of a verifier-only run with no conflict: verified only when the verifier checked at least one required output. */
const ran = (verifyCalls: number, integratorRan = true, checksRun = 0) => ({
  by: "verifier", integratorMode: "verifier-only", integratorRan, integratorVerifyCalls: verifyCalls, integratorRewriteCalls: 0,
  memberConflict: false, memberConflictPaths: 0, integratorVerified: checksRun > 0, integratorChecksRun: checksRun,
});
/** The integration record's note when a verifier ran and checked no required output. */
const CHECKED_NOTHING = "The parts were joined unchecked: the verifier checked no required output.";
/** The integration record's note when the parts were joined with no verifier to check them. */
const UNCHECKED = "The parts were joined unchecked: no integrationVerifier checked them.";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "society-verifier-only-"));
  folders.push(root);
  return root;
}

describe("integratorMode: verifier-only", () => {
  it("is the mode an unset integratorMode resolves to when a verifier is given: no integrate call, the verifier runs, the wiring says so", async () => {
    const integrate = vi.fn(async () => "a rewritten answer");
    const verifier = vi.fn(async () => ({ passed: true, checksRun: 1 }));
    const result = await runSociety("goal", candidates, { societyId: "unset" }, options({ integrate, integrationVerifier: verifier }));
    expect(integrate).not.toHaveBeenCalled();
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(result.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["p1", "p2"], mode: "verifier-only", verified: true });
    expect(wiringOf(result)).toEqual(ran(1, true, 1));
    expect(result.finalAnswer).not.toContain(UNCHECKED);
    expect(society.SOCIETY_INTEGRATOR_MODE_DEFAULT).toBe("verifier-only");
  });

  it("does not run verifier-only with no verifier unless asked: an unset mode without integrationVerifier rewrites", async () => {
    const integrate = vi.fn(async () => "a rewritten answer");
    const result = await runSociety("goal", candidates, { societyId: "unset-unverified" }, options({ integrate }));
    expect(integrate).toHaveBeenCalledTimes(1);
    expect(result.finalAnswer).toBe("a rewritten answer");
    expect(result.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["p1", "p2"] });
    expect(result.telemetry?.integrator?.by).toBe("host");
    expect(wiringOf(result)).toMatchObject({ integratorMode: undefined, integratorRan: undefined, integratorVerifyCalls: undefined });
  });

  it("does not call integrate and answers with the members' parts joined in plan order", async () => {
    const integrate = vi.fn(async () => "a rewritten answer");
    const result = await runSociety("goal", candidates, { societyId: "joined" }, options({ integrate, integratorMode: "verifier-only" }));
    const plain = await runSociety("goal", candidates, { societyId: "joined" }, options());
    expect(integrate).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
    // The answer is the joined parts exactly; the record's note says nothing checked them (an explicit verifier-only with no verifier).
    expect(result.finalAnswer).toBe(plain.finalAnswer);
    expect(result.finalAnswer).toContain("wrote p1");
    expect(result.finalAnswer).toContain("wrote p2");
    expect(result.finalAnswer).not.toContain("a rewritten answer");
    expect(result.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["p1", "p2"], mode: "verifier-only", verified: false, uncheckedNote: UNCHECKED });
    expect(wiringOf(result)["integratorVerified"]).toBe(false);
  });

  it("sends the society's model no integrating request with integrate: true", async () => {
    const requests: string[] = [];
    const model: ModelProvider = {
      id: "verifier-only-model", supports: ["text"], billing: "free",
      async generate(request: ModelRequest) {
        requests.push(request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n"));
        return { content: "done" };
      },
    };
    const rewrite = await runSociety("goal", candidates, { societyId: "model-rewrite" }, options({ workerExecutor: undefined, workerProvider: model, integrate: true }));
    expect(rewrite.integration?.outcome).toBe("integrated");
    expect(requests.some((text) => text.includes(INTEGRATOR_PROMPT))).toBe(true);
    requests.length = 0;
    const result = await runSociety("goal", candidates, { societyId: "model-verify" }, options({ workerExecutor: undefined, workerProvider: model, integrate: true, integratorMode: "verifier-only" }));
    expect(result.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only" });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some((text) => text.includes(INTEGRATOR_PROMPT))).toBe(false);
  });

  it("is not verified when the verifier checked no required output: the record says so, and the answer is the joined parts", async () => {
    const plain = await runSociety("goal", candidates, { societyId: "checked-nothing" }, options());
    const result = await runSociety("goal", candidates, { societyId: "checked-nothing" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: async () => ({ passed: true, checksRun: 0 }),
    }));
    expect(wiringOf(result)).toEqual(ran(1, true, 0));
    expect(result.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["p1", "p2"], mode: "verifier-only", verified: false, uncheckedNote: CHECKED_NOTHING });
    expect(result.finalAnswer).toBe(plain.finalAnswer);
  });

  it("calls the verifier once with the joined answer and the parts, and a pass integrates", async () => {
    const verifier = vi.fn(async () => ({ passed: true, inputPaths: ["."], checksRun: 2 }));
    const result = await runSociety("goal", candidates, { societyId: "verified" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: verifier,
    }));
    expect(verifier).toHaveBeenCalledTimes(1);
    const input = (verifier.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(input["answer"]).toBe(result.finalAnswer);
    expect((input["parts"] as { subtaskId: string }[]).map((part) => part.subtaskId)).toEqual(["p1", "p2"]);
    expect(input["signal"]).toBeInstanceOf(AbortSignal);
    expect(result.status).toBe("completed");
    expect(result.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["p1", "p2"], verifierInputPaths: ["."], mode: "verifier-only", verified: true });
  });

  it("fails the integrating step when the verifier does not pass, throws or gives no decision", async () => {
    const cases: { readonly verifier: () => unknown; readonly reason: string }[] = [
      { verifier: async () => ({ passed: false, reason: "a part is missing its file" }), reason: "the verifier did not pass the joined parts: a part is missing its file" },
      { verifier: async () => { throw new Error("verifier crashed"); }, reason: "the verifier did not finish: verifier crashed" },
      { verifier: async () => undefined, reason: "the verifier gave no decision" },
    ];
    for (const { verifier, reason } of cases) {
      const result = await runSociety("goal", candidates, { societyId: "refused" }, options({
        integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: verifier,
      }));
      expect(result.integration).toMatchObject({ outcome: "failed", reason, mode: "verifier-only" });
      expect(result.status).not.toBe("completed");
      expect(result.finalAnswer).toContain(reason);
      expect(result.finalAnswer).toContain("wrote p1");
    }
  });

  it("records which path ran on the telemetry's integrator: verifier calls, no rewrite, and a known 0 with no verifier", async () => {
    const unchecked = await runSociety("goal", candidates, { societyId: "unchecked" }, options({ integrate: async () => "unused", integratorMode: "verifier-only" }));
    expect(wiringOf(unchecked)).toEqual(ran(0));
    expect(unchecked.telemetry?.integrator).toMatchObject({ runs: 1, modelCalls: 0, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0 });

    // A host verifier spends through the host's own provider: without a shared spend ledger its figures are unknown, not 0.
    const checked = await runSociety("goal", candidates, { societyId: "checked" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: async () => ({ passed: true }),
    }));
    expect(wiringOf(checked)).toEqual(ran(1));
    const integrator = checked.telemetry!.integrator!;
    expect(integrator.tokens).toEqual({ input: "unknown", output: "unknown", total: "unknown" });
    expect(integrator.costUsd).toBe("unknown");
    expect(integrator.costUsd).not.toBe(0);

    // A verifier that declares it made no model call: a known 0.
    const declared = await runSociety("goal", candidates, { societyId: "declared" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: async () => ({ passed: true, modelCalls: 0 }),
    }));
    expect(wiringOf(declared)).toEqual(ran(1));
    expect(declared.telemetry?.integrator).toMatchObject({ modelCalls: 0, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0 });
  });

  it("says the step did not run when no member produced a result", async () => {
    const result = await runSociety("goal", candidates, { societyId: "empty" }, options({
      workerExecutor: async () => { throw new Error("member unavailable"); }, integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: async () => ({ passed: true }),
    }));
    expect(result.integration).toMatchObject({ outcome: "not-run", mode: "verifier-only" });
    expect(wiringOf(result)).toEqual(ran(0, false));
    expect(result.telemetry?.integrator?.runs).toBe(0);
  });

  it("checks the joined parts again after the fix round, still without a rewrite", async () => {
    const verifier = vi.fn(async () => ({ passed: true }));
    let checks = 0;
    const result = await runSociety("goal", candidates, { societyId: "fixed" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: verifier,
      completionCheck: async () => (++checks === 1 ? { passed: false, reason: "p2 needs another pass", failedSubtaskIds: ["p2"] } : { passed: true }),
    }));
    expect(result.fixRound).toMatchObject({ outcome: "ran", checkPassed: true });
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(wiringOf(result)).toEqual(ran(2));
    expect(result.telemetry?.integrator?.runs).toBe(2);
    expect(result.status).toBe("completed");
  });

  it("resets the checks for each pass: a second pass that cannot run reports 0 checks and is not verified", async () => {
    // The first pass checks two required outputs; the fix call then uses up the run's clock, so the second pass cannot run.
    let now = 1_000_000;
    let checks = 0;
    const verifier = vi.fn(async () => ({ passed: true, checksRun: 2 }));
    const result = await runSociety("goal", candidates, { societyId: "early-exit" }, options({
      clock: () => now,
      workerExecutor: async (input: { readonly subtaskId: string; readonly assignee: string; readonly context: { readonly fixRound?: unknown } }) => {
        if (input.context.fixRound !== undefined) now += 10_000_000;
        return `${input.assignee} wrote ${input.subtaskId}`;
      },
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: verifier,
      completionCheck: async () => (++checks === 1 ? { passed: false, reason: "p2 needs another pass", failedSubtaskIds: ["p2"] } : { passed: true }),
    }));
    expect(result.fixRound).toMatchObject({ outcome: "ran" });
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(result.integration).toMatchObject({ outcome: "not-run", mode: "verifier-only", verified: false });
    expect(result.integration).not.toHaveProperty("uncheckedNote");
    expect(result.telemetry?.integrator).toMatchObject({ integratorVerifyCalls: 1, integratorChecksRun: 0, integratorVerified: false });
  });

  it("is not verified when the verifier checked outputs and failed the parts", async () => {
    const result = await runSociety("goal", candidates, { societyId: "checked-and-failed" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only",
      integrationVerifier: async () => ({ passed: false, reason: "out/summary.txt is missing", checksRun: 1 }),
    }));
    expect(result.integration).toMatchObject({ outcome: "failed", mode: "verifier-only", verified: false });
    expect(result.telemetry?.integrator).toMatchObject({ integratorChecksRun: 1, integratorVerified: false });
  });

  it("does not call an integrationVerifier that only Object.prototype holds", async () => {
    const inherited = vi.fn(async () => ({ passed: true, checksRun: 5 }));
    const prototype = Object.prototype as Record<string, unknown>;
    prototype["integrationVerifier"] = inherited;
    try {
      const result = await runSociety("goal", candidates, { societyId: "polluted" }, options({ integrate: async () => "unused", integratorMode: "verifier-only" }));
      expect(inherited).not.toHaveBeenCalled();
      expect(result.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only", verified: false });
      expect(result.telemetry?.integrator).toMatchObject({ integratorVerifyCalls: 0, integratorChecksRun: 0 });
    } finally {
      delete prototype["integrationVerifier"];
    }
  });

  it("records the wiring in the society.spend event and the integration decision, with numbers, ids and paths only", async () => {
    const events: TraceEvent[] = [];
    const sink: TraceSink = { record: (event: TraceEvent) => { events.push(event); } };
    const result = await runSociety("PRIVATE GOAL", candidates, { societyId: "traced" }, options({
      integrate: async () => "unused", integratorMode: "verifier-only", integrationVerifier: async () => ({ passed: true, inputPaths: ["."], checksRun: 1 }),
      phaseTrace: { sink, runId: "verifier-only-run" },
    }));
    const spend = events.filter((event) => event.data.type === "society.spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]!.data.integrator).toEqual(JSON.parse(JSON.stringify(result.telemetry!.integrator)));
    expect(spend[0]!.data.integrator).toMatchObject({ integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: 1, integratorRewriteCalls: 0, memberConflict: false, memberConflictPaths: 0, integratorVerified: true, integratorChecksRun: 1 });
    expect(events.some((event) => event.data.type === "society.phase" && event.data.phase === "integrator" && event.data.boundary === "finished")).toBe(true);
    const decision = result.trace.events.find((event) => (event.metadata as Record<string, unknown> | undefined)?.["type"] === "society-integration");
    expect(decision?.metadata).toMatchObject({ outcome: "integrated", mode: "verifier-only", verifyCalls: 1, rewriteCalls: 0, verifierInputPaths: ["."] });
    expect(JSON.stringify(spend)).not.toContain("PRIVATE GOAL");
  });

  it("marks a path members changed differently as a member conflict, a count with no path, and does not complete", async () => {
    const root = folder();
    writeFileSync(join(root, "shared.txt"), "before\n");
    const result = await runSociety("goal", candidates, { societyId: "conflicted" }, options({
      workDirectory: root, memberWorkDirectories: { parentDirectory: folder() },
      // Both parts of the one wave write the same file, each its own way.
      workerExecutor: async (input: { readonly subtaskId: string; readonly assignee: string; readonly context: { readonly workDirectory?: string } }) => {
        writeFileSync(join(input.context.workDirectory!, "shared.txt"), `${input.subtaskId} version\n`);
        return `${input.assignee} wrote ${input.subtaskId}`;
      },
      integrate: async () => "unused", integrationVerifier: async () => ({ passed: true }),
    }));
    expect(result.workDirectory?.conflicts.map((conflict) => conflict.path)).toEqual(["shared.txt"]);
    expect(result.workDirectory?.conflicts.some((conflict) => conflict.resolved === true)).toBe(false);
    expect(result.status).not.toBe("completed");
    expect(wiringOf(result)).toEqual({ ...ran(1), memberConflict: true, memberConflictPaths: 1 });
    expect(JSON.stringify(result.telemetry)).not.toContain("shared.txt");
  });

  it("refuses a mode or a verifier it does not know before the society plans", async () => {
    const decompose = vi.fn();
    const planner: ModelProvider = { id: "unused-planner", supports: ["text"], billing: "free", async generate() { decompose(); return { content: "{}" }; } };
    await expect(runSociety("goal", candidates, { societyId: "bad-mode" }, options({ decompositionProvider: planner, integratorMode: "sideways" })))
      .rejects.toThrow(TypeError);
    await expect(runSociety("goal", candidates, { societyId: "bad-verifier" }, options({ decompositionProvider: planner, integratorMode: "verifier-only", integrationVerifier: "check it" })))
      .rejects.toThrow(/integrationVerifier must be a function/);
    expect(decompose).not.toHaveBeenCalled();
  });
});

describe("societyRequiredOutputsVerifier", () => {
  const signal = new AbortController().signal;
  const input = (workDirectory: string | undefined) => ({
    societyId: "s", goal: "g", successCriteria: [], parts: [], joinedArtifact: "", unfinishedSubtasks: [], workDirectoryConflicts: [],
    memberId: "alpha", signal, answer: "joined", ...(workDirectory !== undefined ? { workDirectory } : {}),
  });
  /** A work directory with the required output (when `withOutput`) and decoy grader files the verifier must not read. */
  function workDirectory(withOutput: boolean): string {
    const root = folder();
    mkdirSync(join(root, "out"));
    if (withOutput) writeFileSync(join(root, "out", "summary.txt"), "the summary\n");
    mkdirSync(join(root, "grading"));
    writeFileSync(join(root, "grading", "expected_checks.txt"), "decoy grader checks\n");
    writeFileSync(join(root, "grading", "last_result.txt"), "decoy grader output\n");
    return root;
  }

  it("passes when every required output is present, and lists only the folders those paths name", async () => {
    const verify = society.societyRequiredOutputsVerifier(["out/summary.txt"]);
    const verdict = await verify(input(workDirectory(true)));
    expect(verdict).toMatchObject({ passed: true, inputPaths: [".", "out"], modelCalls: 0, checksRun: 1 });
    for (const path of verdict.inputPaths!) expect(path.startsWith("/") || path.split("/").includes("..")).toBe(false);
    expect(verdict.receipt).toMatchObject({ status: "met", missingOutputs: [], uncheckedPaths: [] });
    expect(verdict.inputPaths!.some((path) => path.startsWith("grading"))).toBe(false);
  });

  it("fails naming a missing output, and still reads no grader file", async () => {
    const verify = society.societyRequiredOutputsVerifier(["out/summary.txt"]);
    const verdict = await verify(input(workDirectory(false)));
    expect(verdict).toMatchObject({ passed: false, reason: "the task's required outputs are missing: out/summary.txt", inputPaths: [".", "out"], checksRun: 1 });
    expect(verdict.receipt).toMatchObject({ status: "unmet", missingOutputs: ["out/summary.txt"] });
    expect(verdict.inputPaths!.some((path) => path.startsWith("grading"))).toBe(false);
  });

  it("passes with no required outputs and reads nothing; refuses a path outside the work directory and a missing directory", async () => {
    expect(await society.societyRequiredOutputsVerifier([])(input(workDirectory(false)))).toEqual({ passed: true, inputPaths: [], modelCalls: 0, checksRun: 0 });
    const outside = await society.societyRequiredOutputsVerifier(["../elsewhere.txt"])(input(workDirectory(true)));
    expect(outside).toMatchObject({ passed: false, inputPaths: [] });
    expect(outside.reason).toContain("..");
    expect(await society.societyRequiredOutputsVerifier(["out/summary.txt"])(input(undefined)))
      .toEqual({ passed: false, reason: "there is no work directory to check the task's required outputs in", inputPaths: [], modelCalls: 0, checksRun: 0 });
  });

});
