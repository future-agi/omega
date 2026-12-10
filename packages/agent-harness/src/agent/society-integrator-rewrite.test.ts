// A flat society task with `SocietyConfig.integratorMode: "rewrite"` set explicitly runs as a team ran by default before
// the verifier-only mode existed: core receives `integratorMode: "rewrite"` (core's own default is verifier-only, so the
// harness passes the mode it resolved) and no verifier, one integrating run answers, and the record
// shapes are the ones pinned here, with no verifier-only field. At a width of 1, or with no width set, every value runs
// the same, and the society declaration is the same. Core's real runSociety, called through a spy; only the model and
// the member runner are scripted.
//
// The rewrite run's bytes, and the keys of the options core received less the mode this build states, are compared with
// society-integrator-rewrite.golden.json: the same run's frozen bytes recorded from the source before integratorMode
// existed (commit 8b3a5c1b, whose default team run was the rewrite). OMEGA_INTEGRATOR_IDENTITY_DIR, when set, also
// receives them, so a proof can record them again from any source.
//
// Every id and time source a run reads is frozen, so its bytes are the same every time and comparing them means something:
// node:crypto's randomUUID (phase and run ids), Web Crypto's randomUUID (createId: message ids) and Date (nowIso: the
// orchestration plan's createdAt, which its fingerprint, planId and receiptId hash) each restart from a fixed value
// before every run. "Two runs, byte for byte" checks the freezing itself.
// Two folders are masked wherever a path holds them: the run's temporary folder (mkdtemp gives each run its own name),
// shown as <root>, and the working folder (process.cwd()), shown as <cwd>, which the default durable dispatch puts in its
// queue file's path (durableDispatch.queueFilePath) and which differs from one checkout to the next.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";

/** The frozen sources: one counter for every uuid, and the fixed time every run starts at. */
const frozen = vi.hoisted(() => {
  const state = { uuids: 0 };
  const uuid = (): `${string}-${string}-${string}-${string}-${string}` => `00000000-0000-4000-8000-${String(++state.uuids).padStart(12, "0")}`;
  return { state, uuid, time: Date.UTC(2026, 0, 1) };
});
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, default: { ...actual, randomUUID: frozen.uuid }, randomUUID: frozen.uuid };
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: frozen.time });
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(frozen.uuid);
});

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  // Core's own engine, called through a spy so a test can read the options it received.
  return { ...actual, runSociety: vi.fn((...args: Parameters<typeof actual.runSociety>) => actual.runSociety(...args)) };
});
const { runSociety } = await import("@omega/core");
const { runSocietyTask } = await import("./society.js");
const { harnessSocietyDeclaration, societyProfile } = await import("./profiles.js");

const SOCIETY_PLANNER = "You are the planner for a society of agents";
const LANES = [
  { id: "parser", objective: "Write parser.txt", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "parser written" },
  { id: "formatter", objective: "Write formatter.txt", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "formatter written" },
];

function teamModel() {
  const plan = JSON.stringify({ mode: "society", rationale: "two independent lanes", subtasks: LANES });
  return functionModel({ id: "integrator-default", respond: (request: ModelRequest) => {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    return { content: text.includes(SOCIETY_PLANNER) ? plan : "done", usage: { inputTokens: 50, outputTokens: 5, costUsd: 0.002 } };
  } });
}

/** Each run writes `<part>.txt` in its workdir and answers `<part> done`; it records every task it is given. */
function workingRunner() {
  const tasks: AgentTaskInput[] = [];
  const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    tasks.push(task);
    const part = String(task.metadata?.["subtaskId"]);
    if (task.workdir !== undefined && part !== "(integrate)") writeFileSync(join(task.workdir, `${part}.txt`), `the ${part}\n`);
    return {
      taskId: task.taskId, status: "completed", output: `${part} done`, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0,
      artifacts: [], startedAtMs: 0, endedAtMs: 1, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, costUsd: 0.001 },
    };
  };
  return { runner, tasks };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.mocked(runSociety).mockClear();
  vi.useRealTimers();
  vi.mocked(globalThis.crypto.randomUUID).mockRestore();
});

/** One task run, and what core received; paths, ids and times are made comparable across runs. */
async function run(config: SocietyConfig) {
  const root = mkdtempSync(join(tmpdir(), "harness-integrator-default-")); roots.push(root);
  const workdir = join(root, "work"); mkdirSync(workdir);
  const working = workingRunner();
  vi.mocked(runSociety).mockClear();
  // Every frozen source restarts, so this run reads the same ids and time as any other.
  frozen.state.uuids = 0;
  vi.setSystemTime(frozen.time);
  const result = await runSocietyTask({ taskId: "team", goal: "goal", workdir }, { provider: teamModel(), config, runner: working.runner });
  const received = vi.mocked(runSociety).mock.calls[0]![3]!;
  // The two masks: the run's temporary folder, then the working folder. A function is shown by name, as JSON would
  // leave it out.
  const cwd = process.cwd();
  const comparable = (value: unknown): string => JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "string" ? field.split(root).join("<root>").split(cwd).join("<cwd>") : typeof field === "function" ? "<function>" : field);
  return {
    result, working, received, optionKeys: Object.keys(received),
    bytes: comparable(result), options: comparable(received),
    integratingRuns: working.tasks.filter((task) => task.metadata?.["subtaskId"] === "(integrate)").length,
  };
}

const TWO: SocietyConfig = { maxConcurrentSubtasks: 2, maxWallClockMs: 60_000, perSubtaskMs: 10_000 };
const ONE: SocietyConfig = { maxConcurrentSubtasks: 1, maxWallClockMs: 60_000, perSubtaskMs: 10_000 };
const REWRITE = { ...TWO, integratorMode: "rewrite" } as SocietyConfig;

/** Writes `bytes` to the identity folder when a proof asks for them. */
function keep(name: string, bytes: string): void {
  const dir = process.env["OMEGA_INTEGRATOR_IDENTITY_DIR"];
  if (dir !== undefined && dir !== "") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `harness-${name}.json`), `${bytes}\n`);
  }
  // The earlier build's bytes for this run: equal, byte for byte. Soft, so every kept run is written before the test fails.
  expect.soft(bytes).toBe(GOLDEN[name]);
}

/** The frozen bytes of each kept run, recorded from the source before integratorMode existed. */
const GOLDEN = JSON.parse(readFileSync(new URL("./society-integrator-rewrite.golden.json", import.meta.url), "utf8")) as Record<string, string>;

describe("flat society integrator mode: rewrite, set explicitly", () => {
  it("passes core no verifier, makes one integrating run and answers with it", async () => {
    const rewrite = await run(REWRITE);
    keep("rewrite-result", rewrite.bytes);
    // The harness passes core the mode it resolved; the other options are the ones the earlier build passed.
    const { integratorMode, ...earlier } = rewrite.received as Record<string, unknown>;
    keep("rewrite-options", JSON.stringify(Object.keys(earlier)));
    expect(integratorMode).toBe("rewrite");
    expect(rewrite.result.status).toBe("completed");
    expect(rewrite.integratingRuns).toBe(1);
    expect(rewrite.optionKeys).not.toContain("integrationVerifier");
    expect(rewrite.result.output).toContain("(integrate) done");
    const again = await run(REWRITE);
    expect(again.options).toBe(rewrite.options);
    expect(again.bytes).toBe(rewrite.bytes);
  });

  it("calls the integrating run exactly once at a width of 3 with a workdir, and its answer is the team's", async () => {
    const three = await run({ ...REWRITE, maxConcurrentSubtasks: 3 } as SocietyConfig);
    expect(three.received.integratorMode).toBe("rewrite");
    expect(three.integratingRuns).toBe(1);
    expect(three.result.status).toBe("completed");
    expect(three.result.output).toBe("(integrate) done");
    expect(three.result.societyMemberRuns?.filter((row) => row.subtaskId === "(integrate)")).toHaveLength(1);
    expect(three.result.societyWork?.integration).toEqual({ outcome: "integrated", readSubtaskIds: ["parser", "formatter"] });
  });

  it("keeps the record shapes and adds no verifier-only field", async () => {
    const { result } = await run(REWRITE);
    expect(Object.keys(result.societyTelemetry!.integrator!)).toEqual(["memberId", "runs", "tokens", "costUsd", "costSource"]);
    expect(result.societyTelemetry!.integrator).toMatchObject({ runs: 1, tokens: { input: 10, output: 2, total: 12 }, costUsd: 0.001 });
    expect(Object.keys(result.societyWork!.integration!)).toEqual(["outcome", "readSubtaskIds"]);
    for (const field of ["integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "memberConflict", "integratorVerified", "integratorChecksRun", "uncheckedNote", "verifierInputPaths"]) {
      expect(JSON.stringify(result)).not.toContain(field);
    }
  });

  it("runs a width of 1 the same whatever the mode, unset included", async () => {
    const unset = await run(ONE);
    for (const integratorMode of ["rewrite", "verifier-only"] as const) {
      const set = await run({ ...ONE, integratorMode } as SocietyConfig);
      expect(set.optionKeys).toEqual(unset.optionKeys);
      expect(set.options).toBe(unset.options);
      expect(set.bytes).toBe(unset.bytes);
      expect(set.result).not.toHaveProperty("societyTelemetry");
      expect(set.integratingRuns).toBe(0);
    }
  });

  it("runs a society with no width set the same whatever the mode", async () => {
    const none: SocietyConfig = { maxWallClockMs: 60_000, perSubtaskMs: 10_000 };
    const unset = await run(none);
    for (const integratorMode of ["rewrite", "verifier-only"] as const) {
      const set = await run({ ...none, integratorMode } as SocietyConfig);
      expect(set.options).toBe(unset.options);
      expect(set.bytes).toBe(unset.bytes);
    }
  });

  it("declares rewrite as it always has, and a width of 1 the same whatever the mode", () => {
    const plain = societyProfile();
    const withMode = (society: SocietyConfig) => ({ ...plain, society } as typeof plain);
    // Rewrite declares the fields the earlier build declared, and no integrator mode.
    expect(harnessSocietyDeclaration(withMode({ maxConcurrentSubtasks: 3, integratorMode: "rewrite" })))
      .toStrictEqual({ mechanism: "harness-orchestrated/v1", mode: "flat", maxPeerRounds: null, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile" });
    // At a width of 1 there is no integrating step, so every mode declares the same.
    for (const integratorMode of ["rewrite", "verifier-only"] as const) {
      expect(harnessSocietyDeclaration(withMode({ maxConcurrentSubtasks: 1, integratorMode })))
        .toStrictEqual(harnessSocietyDeclaration(withMode({ maxConcurrentSubtasks: 1 })));
    }
    // Verifier-only at a width above 1 says so, so the two arms' records differ.
    expect(harnessSocietyDeclaration(withMode({ maxConcurrentSubtasks: 3, integratorMode: "verifier-only" })))
      .toMatchObject({ integratorMode: "verifier-only" });
  });
});
