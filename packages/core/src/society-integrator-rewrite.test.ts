// The rewriting integrator (`integratorMode: "rewrite"`): set explicitly, a team run is the run the society gave by
// default before the verifier-only mode existed: `integrate` is called once and answers, the record shapes are the
// ones pinned here, and no verifier-only field appears. A run with no integrating step is the same under every mode.
// Deterministic members, clock and ids; no network.
//
// Every id and time source a run reads is frozen, so its bytes are the same every time and comparing them means something:
// node:crypto's randomUUID (phase and run ids), Web Crypto's randomUUID (createId: message ids) and Date (nowIso: the
// orchestration plan's createdAt, which its fingerprint, planId and receiptId hash) each restart from a fixed value
// before every run. "Two runs, byte for byte" checks the freezing itself. One thing in the compared bytes is masked: the
// working folder (process.cwd()), shown as <cwd>, which the default durable dispatch puts in its queue file's path
// (durableDispatch.queueFilePath) and which differs from one checkout to the next.
//
// Each kept run is compared with society-integrator-rewrite.golden.json: the same run's frozen bytes recorded from the
// source before integratorMode existed (commit 8b3a5c1b, whose default team run was the rewrite). So the rewrite run is
// checked against the earlier build's default run, byte for byte. OMEGA_INTEGRATOR_IDENTITY_DIR, when set, also
// receives each run's bytes, so a proof can record them again from any source.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { TraceEvent, TraceSink } from "./types.js";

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
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
/** Restarts every frozen source, so the run that follows reads the same ids and time as any other. */
function refreeze(): void {
  frozen.state.uuids = 0;
  vi.setSystemTime(frozen.time);
}

const candidates = [
  { id: "alpha", name: "Alpha", capabilities: "research planning" },
  { id: "beta", name: "Beta", capabilities: "implement code" },
  { id: "gamma", name: "Gamma", capabilities: "test review" },
];
const parts = [
  { id: "p1", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "parser ready" },
  { id: "p2", objective: "Write the formatter", role: "implement", dependsOn: [], successCriterion: "formatter ready" },
  { id: "p3", objective: "Review both", role: "review", dependsOn: ["p1", "p2"], successCriterion: "review ready" },
];
/** The fields the verifier-only path adds; a rewrite run carries none of them. */
const VERIFIER_ONLY_FIELDS = ["integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "memberConflict", "memberConflictPaths", "integratorVerified", "integratorChecksRun", "uncheckedNote", "joined unchecked"];

/** A team run with every source of variation fixed: its clock, its ids, its members, its integrator and its check. */
function deterministic(extra: Record<string, unknown> = {}): SocietyRuntimeOptions {
  refreeze();
  let tick = 0;
  let id = 0;
  return {
    roles: [
      { name: "researcher", description: "research planning", required: true },
      { name: "implementer", description: "implement code", required: true },
      { name: "critic", description: "test review", required: true },
    ],
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(parts),
    checkQuotedCriteria: false, checkExecutionClaims: false, maxConcurrentSubtasks: 2,
    workerExecutor: async (input) => `${input.assignee} wrote ${input.subtaskId}`,
    integrate: async (input) => `one answer from ${input.parts.length} parts`,
    completionCheck: async () => ({ passed: true }),
    clock: () => (tick += 1),
    nowIso: () => new Date(Date.UTC(2026, 0, 1) + tick).toISOString(),
    idGen: () => `id-${(id += 1)}`,
    termination: { maxRounds: 10, maxSubtaskRuns: 20, maxMessages: 200, maxWallClockMs: 60_000, perSubtaskMs: 15_000 },
    ...extra,
  } as SocietyRuntimeOptions;
}

/** A value as JSON, every byte of it: ids and times are frozen; only the working folder is shown as <cwd>. */
function bytes(value: unknown): string {
  const cwd = process.cwd();
  return JSON.stringify(value, (_key, field: unknown) => (typeof field === "string" ? field.split(cwd).join("<cwd>") : field));
}

/** Writes `value`'s bytes to the identity folder when a proof asks for them. */
function keep(name: string, value: unknown): void {
  const dir = process.env["OMEGA_INTEGRATOR_IDENTITY_DIR"];
  if (dir !== undefined && dir !== "") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `core-${name}.json`), `${bytes(value)}\n`);
  }
  // The earlier build's bytes for this run: equal, byte for byte. Soft, so every kept run is written before the test fails.
  expect.soft(bytes(value)).toBe(GOLDEN[name]);
}

/** The frozen bytes of each kept run, recorded from the source before integratorMode existed. */
const GOLDEN = JSON.parse(readFileSync(new URL("./society-integrator-rewrite.golden.json", import.meta.url), "utf8")) as Record<string, string>;

/** The decision events' types, in order. */
function decisions(result: SocietyRunResult): unknown[] {
  return result.trace.events.map((event) => (event.metadata as Record<string, unknown> | undefined)?.["type"]);
}

/** Each phase boundary and report a run records, in order, without its ids or timings. */
async function phases(extra: Record<string, unknown>): Promise<string[]> {
  const events: TraceEvent[] = [];
  const sink: TraceSink = { record: (event: TraceEvent) => { events.push(event); } };
  await runSociety("goal", candidates, { societyId: "phases" }, deterministic({ ...extra, phaseTrace: { sink, runId: "phases" } }));
  return events.map((event) => event.data.type === "society.phase"
    ? `${String(event.data.phase)}:${String(event.data.boundary)}:${String(event.data.partId ?? "")}:${String(event.data.outcome ?? "")}`
    : String(event.data.type));
}

describe("integratorMode: rewrite, set explicitly", () => {
  it("calls integrate once and answers with its text", async () => {
    const integrate = vi.fn(async () => "one rewritten answer");
    const result = await runSociety("goal", candidates, { societyId: "rewrite" }, deterministic({ integrate, integratorMode: "rewrite" }));
    expect(integrate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("completed");
    expect(result.finalAnswer).toBe("one rewritten answer");
  });

  it("keeps the record shapes and adds no verifier-only field", async () => {
    const result = await runSociety("goal", candidates, { societyId: "shapes" }, deterministic({ integratorMode: "rewrite" }));
    keep("rewrite-result", { result, decisions: decisions(result) });
    expect(Object.keys(result.integration!)).toEqual(["outcome", "readSubtaskIds"]);
    expect(Object.keys(result.telemetry!.integrator!)).toEqual(["memberId", "runs", "by", "modelCalls", "tokens", "costUsd"]);
    expect(result.telemetry!.integrator!.by).toBe("host");
    const integration = result.trace.events.find((event) => (event.metadata as Record<string, unknown> | undefined)?.["type"] === "society-integration");
    expect(Object.keys(integration!.metadata!)).toEqual(["type", "societyId", "outcome", "read", "unfinished"]);
    const serialized = bytes(result);
    for (const field of [...VERIFIER_ONLY_FIELDS, "verifierInputPaths"]) expect(serialized).not.toContain(field);
  });

  it("records the integrator phase once and one spend event", async () => {
    const recorded = await phases({ integratorMode: "rewrite" });
    keep("rewrite-phases", recorded);
    expect(recorded.filter((entry) => entry.startsWith("integrator:"))).toEqual(["integrator:started:(integrate):", "integrator:finished:(integrate):success"]);
    expect(recorded.filter((entry) => entry === "society.spend")).toHaveLength(1);
  });

  it("is what an unset mode without a verifier runs, byte for byte", async () => {
    const unset = await runSociety("goal", candidates, { societyId: "unset-unverified" }, deterministic());
    keep("unset-unverified-result", { result: unset, decisions: decisions(unset) });
    const rewrite = await runSociety("goal", candidates, { societyId: "unset-unverified" }, deterministic({ integratorMode: "rewrite" }));
    expect(bytes(unset)).toBe(bytes(rewrite));
    expect(decisions(unset)).toEqual(decisions(rewrite));
  });

  it("gives the same result, byte for byte, in two runs", async () => {
    const first = await runSociety("goal", candidates, { societyId: "same" }, deterministic({ integratorMode: "rewrite" }));
    const second = await runSociety("goal", candidates, { societyId: "same" }, deterministic({ integratorMode: "rewrite" }));
    expect(bytes(second)).toBe(bytes(first));
  });
});

describe("a run with no integrating step is the same under every mode", () => {
  it("at a width of 2", async () => {
    const plain = { integrate: undefined, completionCheck: undefined };
    const unset = await runSociety("goal", candidates, { societyId: "inert" }, deterministic(plain));
    keep("no-integrate-result", unset);
    for (const integratorMode of ["rewrite", "verifier-only"]) {
      const set = await runSociety("goal", candidates, { societyId: "inert" }, deterministic({ ...plain, integratorMode, integrationVerifier: async () => ({ passed: false }) }));
      expect(bytes(set)).toBe(bytes(unset));
      expect(set.telemetry).not.toHaveProperty("integrator");
      expect(set).not.toHaveProperty("integration");
    }
  });

  it("at a width of 1", async () => {
    const plain = { integrate: undefined, completionCheck: undefined, maxConcurrentSubtasks: 1 };
    const unset = await runSociety("goal", candidates, { societyId: "width-1" }, deterministic(plain));
    for (const integratorMode of ["rewrite", "verifier-only"]) {
      const set = await runSociety("goal", candidates, { societyId: "width-1" }, deterministic({ ...plain, integratorMode }));
      expect(bytes(set)).toBe(bytes(unset));
    }
  });
});
