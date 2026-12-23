/**
 * `omega society run` reports a stop at its time limit on each sign of it alone (SOC-S6-b, R2).
 *
 * A run that did not deliver stopped at its time limit when any one of three things holds: the fixed runner's
 * execution outcome is `deadline`; the runner's reason names its wall clock (core's `maxWallClockMs:<ms>`, the chat
 * bound's "wall-clock deadline"); or the run used its whole time. society-run-max-seconds.test.ts stops real runners at
 * their limit, where all three hold at once, so it cannot tell whether each one counts. Here each route's runner is
 * replaced by one that returns a chosen outcome, so each test has exactly one of the three. No model is called.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import { EMPTY_SOCIETY_TREE } from "./society/contract.js";
import { runElasticSocietyChatTurn } from "./society/elastic-turn.js";
import { runSociety } from "./society/run-society.js";
import { runSocietyChatTurn } from "./society/society-turn.js";
import { societyCommand } from "./society-command.js";

vi.mock("./society/society-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./society/society-turn.js")>()),
  runSocietyChatTurn: vi.fn()
}));
vi.mock("./society/elastic-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./society/elastic-turn.js")>()),
  runElasticSocietyChatTurn: vi.fn()
}));
vi.mock("./society/run-society.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./society/run-society.js")>()),
  runSociety: vi.fn()
}));

const GOAL = "Compare two rate limiters";
const NO_USAGE = { inputTokens: 0, outputTokens: 0 };
/** What a runner's reason or text must not hold when a test leaves the wall-clock clause out. */
const WALL_CLOCK_WORDS = /maxWallClockMs|wall-clock/u;
/** The runners are replaced, so a model call would be a test fault. */
const NO_MODEL: ModelProvider = {
  id: "no-model",
  supports: ["text"],
  generate: async () => { throw new Error("no model call is expected in this file"); }
};

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-society-time-limit-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(args: readonly string[]) {
  let out = "";
  let err = "";
  const base = await mkdtemp(path.join(root, "home-"));
  await mkdir(path.join(base, ".omega"), { recursive: true });
  const startedAt = Date.now();
  const code = await societyCommand(["run", "--goal", GOAL, ...args, "--json"], {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    env: { HOME: base, OMEGA_HOME: path.join(base, ".omega"), OMEGA_BRAIN_DIR: path.join(base, "brain") },
    resolveModel: async () => ({ ok: true, provider: NO_MODEL })
  });
  const elapsedMs = Date.now() - startedAt;
  return { code, err, elapsedMs, report: JSON.parse(out) as { deliverable: boolean; terminatedBy: string | null; result: string } };
}

const after = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));

describe("a stop at the time limit, from each sign alone", () => {
  it("the fixed runner's deadline outcome: no wall-clock words, at once", async () => {
    const text = "The members' notes so far, unfinished.";
    expect(text).not.toMatch(WALL_CLOCK_WORDS);
    vi.mocked(runSocietyChatTurn).mockResolvedValueOnce({ text, tree: EMPTY_SOCIETY_TREE, usage: NO_USAGE, deliverable: false,
      execution: { outcome: "deadline" } });
    const result = await run(["--route", "fixed"]);
    expect(result.code, result.err).toBe(1);
    expect(result.report).toMatchObject({ deliverable: false, terminatedBy: "stopped at the 1800 s time limit (--max-seconds)" });
    expect(result.elapsedMs).toBeLessThan(5_000);
  });

  it("a reason naming the wall clock: the elastic bound's partial text, at once", async () => {
    vi.mocked(runElasticSocietyChatTurn).mockResolvedValueOnce({ text: "Part one is done.\n\n_Partial result: stopped at the wall-clock deadline._",
      tree: EMPTY_SOCIETY_TREE, usage: NO_USAGE, deliverable: false });
    const result = await run(["--route", "elastic"]);
    expect(result.code, result.err).toBe(1);
    expect(result.report).toMatchObject({ deliverable: false, terminatedBy: expect.stringMatching(/^stopped at the \d+ s time limit \(--max-seconds\)$/) });
    expect(result.elapsedMs).toBeLessThan(5_000);
  });

  it("a reason naming the wall clock: the tree's maxWallClockMs termination, at once", async () => {
    vi.mocked(runSociety).mockResolvedValueOnce({ text: "Part of the answer.", tree: EMPTY_SOCIETY_TREE,
      stoppedEarly: "terminated: maxWallClockMs:1800000" });
    const result = await run(["--route", "tree"]);
    expect(result.code, result.err).toBe(1);
    expect(result.report).toMatchObject({ deliverable: false, terminatedBy: "stopped at the 1800 s time limit (--max-seconds)" });
    expect(result.elapsedMs).toBeLessThan(5_000);
  });

  it("the whole time used: another reason, no deadline outcome, after the 1 s limit", async () => {
    const text = "I stopped before producing an answer: the members disagreed.";
    expect(text).not.toMatch(WALL_CLOCK_WORDS);
    vi.mocked(runSocietyChatTurn).mockImplementationOnce(() => after(1_100, { text, tree: EMPTY_SOCIETY_TREE, usage: NO_USAGE, deliverable: false }));
    const result = await run(["--route", "fixed", "--max-seconds", "1"]);
    expect(result.code, result.err).toBe(1);
    expect(result.report).toMatchObject({ deliverable: false, terminatedBy: "stopped at the 1 s time limit (--max-seconds)" });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(1_000);
  });
});

describe("controls", () => {
  it("the same outcome before the limit keeps the runner's own reason", async () => {
    const text = "I stopped before producing an answer: the members disagreed.";
    vi.mocked(runSocietyChatTurn).mockResolvedValueOnce({ text, tree: EMPTY_SOCIETY_TREE, usage: NO_USAGE, deliverable: false });
    const result = await run(["--route", "fixed", "--max-seconds", "1"]);
    expect(result.code, result.err).toBe(1);
    expect(result.report).toMatchObject({ deliverable: false, terminatedBy: "the members disagreed" });
    expect(result.elapsedMs).toBeLessThan(1_000);
  });

  it("a run that delivered is not stopped, whatever its runner's outcome says", async () => {
    vi.mocked(runSocietyChatTurn).mockResolvedValueOnce({ text: "Use a token bucket.", tree: EMPTY_SOCIETY_TREE, usage: NO_USAGE,
      execution: { outcome: "deadline" } });
    const result = await run(["--route", "fixed"]);
    expect(result.code, result.err).toBe(0);
    expect(result.report).toMatchObject({ deliverable: true, terminatedBy: null, result: "Use a token bucket." });
  });
});
