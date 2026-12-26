import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { runSocietyChatTurn, SOCIETY_FORGE_GUIDANCE, formatRecall } from "./society-turn.js";
import { SOCIETY_ROSTER_MARKER, SOCIETY_VERIFIED_ROSTER_MARKER } from "./roster.js";
import { createFileBrain } from "./brain-store.js";
import { EMPTY_BRAIN_RECALL, type BrainRecall } from "./brain.js";
import type { SocietyTree } from "./contract.js";

/** A two-lane plan for the society planner (`tb-decomposition-planner`, or `society-goal-planner` where goals are formed). */
const TWO_LANE_PLAN = JSON.stringify({ mode: "society", subtasks: [
  { id: "work", objective: "Do the requested work", role: "implement", dependsOn: [], successCriterion: "work done" },
  { id: "check", objective: "Check the work against the request", role: "review", dependsOn: ["work"], successCriterion: "work checked" },
], chainReason: "The check reads the finished work, so it cannot start before the work exists." });

/**
 * The echo model, except that it answers the society planner with a two-lane plan. The planner is the chat model
 * unless one is set, and an echoed prompt is no plan: the society would run the runtime's fallback lanes, a
 * substituted run, which never reaches the brain (and with a `verifyNode` that fails the root, stops early).
 */
function planningEcho(): ModelProvider {
  const echo = new EchoModelProvider();
  return {
    id: echo.id,
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") return { content: TWO_LANE_PLAN };
      return echo.generate(request);
    },
  };
}

/**
 * Records every prompt so a test can assert recalled brain knowledge reached the society. It answers the society
 * planner with a plan, so the run is planned (a substituted run teaches the brain nothing).
 */
class CapturingProvider implements ModelProvider {
  readonly id = "capture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") return { content: TWO_LANE_PLAN };
    return { content: "a thorough recalled answer about the topic" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    // The planners' calls stream too: answer them as generate does (one recorded prompt per call).
    yield { kind: "model.stream.completed", response: await this.generate(request) };
  }
}

/** Source-neutral fixed-society fixture: every formation/member/synthesis call settles on the same
 * terminal value, so the test exercises receipt parity without embedding task-specific knowledge. */
class FixedCandidateProvider implements ModelProvider {
  readonly id = "fixed-candidate";
  readonly supports = ["text"] as const;

  async generate(): Promise<{ content: string }> {
    return { content: "FINAL ANSWER: stable candidate" };
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield {
      kind: "model.stream.completed",
      response: { content: "FINAL ANSWER: stable candidate" },
    };
  }
}

describe("runSocietyChatTurn (Phase F core)", () => {
  it("streams a growing live tree and returns one final answer", async () => {
    const trees: SocietyTree[] = [];
    const result = await runSocietyChatTurn({
      text: "summarize the repo",
      provider: new EchoModelProvider(),
      depth: 0,
      onTree: (t) => trees.push(t),
    });

    // onTree fired multiple times (live updates), and the tree GREW (incremental)
    expect(trees.length).toBeGreaterThan(1);
    expect(trees.at(-1)!.totalAgents).toBeGreaterThanOrEqual(trees[0]!.totalAgents);
    // single exit: a final answer + a settled tree with the same final
    expect(typeof result.text).toBe("string");
    expect(result.tree.final).toBe(result.text);
    expect(result.tree.rootId).toBeDefined();
  });

  it("emits the same reconciliation protocol for fixed-society candidates as the elastic route", async () => {
    const result = await runSocietyChatTurn({
      text: "compare independent approaches and return one terminal value",
      provider: new FixedCandidateProvider(),
      depth: 0,
    });

    expect(result.candidateReconciliation).toMatchObject({
      protocol: "omega-society-candidate-reconciliation/v1",
      concreteCandidates: ["stable candidate"],
      conflictingConcreteCandidates: false,
      synthesizedCandidate: "stable candidate",
      synthesizedDiffersFromWorkers: false,
      required: false,
    });
    expect(result.candidateReconciliation?.workerCandidates.length).toBeGreaterThan(0);
    expect(result.candidateReconciliation?.workerCandidates.every((candidate) => (
      candidate.normalized === "stable candidate" && candidate.concrete
    ))).toBe(true);
  });

  it("marks a fixed-society bound stop as non-deliverable even when partial text exists", async () => {
    const result = await runSocietyChatTurn({
      text: "produce a result whose execution must verify",
      provider: new EchoModelProvider(),
      depth: 0,
      verifyNode: async () => ({ ok: false, reason: "forced verification failure" }),
    });

    expect(result.text).toContain("Partial result: the team stopped early");
    expect(result.deliverable).toBe(false);
  });
});

describe("runSocietyChatTurn × shared brain (Phase D3 recall + D4 contribute)", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-soc-brain-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("RECALLS prior brain knowledge into the goal, and CONTRIBUTES a soft-prior insight after the turn", async () => {
    const brain = createFileBrain(dir, true);
    // a prior session left a learning in the shared brain
    await brain.contribute({
      goal: "caching API responses",
      artifact: "use a CDN edge cache",
      executionVerified: false,
      insight: "UNIQUE_BRAIN_MARKER_77 cache API responses at the CDN edge with a 60s TTL",
      provenance: { source: "society-chat" },
    });

    const capture = new CapturingProvider();
    const result = await runSocietyChatTurn({
      text: "how should I cache my API responses for performance?",
      provider: capture,
      depth: 0,
      brain,
      sessionId: "sess-A",
    });

    // D3: the recalled insight reached the society (folded into the goal the manager/members saw)
    expect(capture.seen.join(" ")).toContain("UNIQUE_BRAIN_MARKER_77");
    // single exit still holds
    expect(typeof result.text).toBe("string");

    // D4: this turn contributed its own soft-prior insight → a FRESH brain instance can recall it (fuzzy)
    expect(result.planSubstituted).toBeUndefined();
    const fresh = createFileBrain(dir, true);
    const recall = await fresh.recall({ text: "api response caching" });
    expect(recall.insights.length).toBeGreaterThan(0);
  });

  it("what background work reported reaches the members, and the brain holds nothing of it", async () => {
    const recalled: string[] = [];
    const contributed: unknown[] = [];
    const capture = new CapturingProvider();
    await runSocietyChatTurn({
      text: "how should I cache my API responses for performance?",
      reported: "REPORTED-77 seven files",
      provider: capture,
      depth: 0,
      brain: {
        dir: "test-brain",
        shared: false,
        recall: async ({ text }: { text: string }) => { recalled.push(text); return EMPTY_BRAIN_RECALL; },
        contribute: async (c: unknown) => { contributed.push(c); return { written: true }; },
      } as unknown as NonNullable<Parameters<typeof runSocietyChatTurn>[0]["brain"]>,
    });
    expect(capture.seen.join(" ")).toContain("REPORTED-77");
    expect(recalled).toEqual(["how should I cache my API responses for performance?"]);
    expect(contributed).toHaveLength(1);
    expect(JSON.stringify(contributed)).not.toContain("REPORTED-77");
  });

  it("runs fine with NO brain (recall/contribute simply skipped)", async () => {
    const result = await runSocietyChatTurn({ text: "summarize the repo", provider: new EchoModelProvider(), depth: 0 });
    expect(result.tree.rootId).toBeDefined();
  });

  it("an INTERRUPTED turn aborts the society run and does NOT contribute to the brain", async () => {
    const brain = createFileBrain(dir, true);
    const aborted = AbortSignal.abort(); // already-aborted signal simulates a Ctrl-C mid-turn
    // The signal is now forwarded into the engine (runSocietyTree.signal): the run aborts outright
    // instead of completing silently with the signal dropped.
    await expect(runSocietyChatTurn({
      text: "research the market deeply",
      provider: new EchoModelProvider(),
      depth: 0,
      brain,
      signal: aborted,
    })).rejects.toMatchObject({ name: "AbortError" });
    // nothing was written — a fresh brain instance recalls nothing
    const fresh = createFileBrain(dir, true);
    const recall = await fresh.recall({ text: "research the market" });
    expect(recall.insights).toEqual([]);
  });
});

describe("runSocietyChatTurn × N-FLEET memory — brain contribution is GATED on the execution verdict", () => {
  /** A capturing brain that records every contribute (no I/O). */
  function captureBrain() {
    const contributions: Array<{ executionVerified: boolean }> = [];
    return {
      contributions,
      brain: {
        async recall() { return EMPTY_BRAIN_RECALL; },
        async contribute(c: { executionVerified: boolean }) { contributions.push({ executionVerified: c.executionVerified }); return { written: true } as never; }
      } as unknown as NonNullable<Parameters<typeof runSocietyChatTurn>[0]["brain"]>
    };
  }
  const verdict = (v: { ok: boolean; reason?: string }) => async () => v;

  it("a FAILED execution verdict → the answer is NOT contributed (brain stays clean)", async () => {
    const { brain, contributions } = captureBrain();
    await runSocietyChatTurn({ text: "write code", provider: planningEcho(), depth: 0, brain,
      verifyNode: verdict({ ok: false, reason: "execution FAILED (bash, exit 1)" }) });
    expect(contributions).toEqual([]); // a broken result never pollutes the brain
  });

  it("a PASSED execution verdict → contributed as executionVerified:true (a trusted prior)", async () => {
    const { brain, contributions } = captureBrain();
    await runSocietyChatTurn({ text: "write code", provider: planningEcho(), depth: 0, brain,
      verifyNode: verdict({ ok: true, reason: "execution passed (bash, exit 0)" }) });
    expect(contributions).toEqual([{ executionVerified: true }]);
  });

  it("no verifier / unverifiable → contributed as a soft prior (executionVerified:false)", async () => {
    const { brain, contributions } = captureBrain();
    const result = await runSocietyChatTurn({ text: "summarize", provider: planningEcho(), depth: 0, brain });
    expect(result.planSubstituted).toBeUndefined();
    expect(contributions).toEqual([{ executionVerified: false }]);
  });
});

describe("formatRecall × roster CONSUME (v2/L2 — recalled roster surfaced as a formation hint)", () => {
  const recallWith = (insights: readonly string[]): BrainRecall => ({ ...EMPTY_BRAIN_RECALL, insights });

  it("returns undefined for an empty recall", () => {
    expect(formatRecall(EMPTY_BRAIN_RECALL)).toBeUndefined();
  });

  it("splits a persisted roster out of its insight and surfaces it as an explicit formation hint", () => {
    const roster = "researcher,data-analyst,brief-writer";
    const insight = `For a request like "market brief", a prior society produced: a brief${SOCIETY_ROSTER_MARKER}${roster}`;
    const out = formatRecall(recallWith([insight]))!;
    // the roster is surfaced as a reusable hint...
    expect(out).toContain("Specialist rosters that handled similar requests before");
    expect(out).toContain(roster);
    // ...and the machine marker no longer rides along in the insight bullet
    expect(out).not.toContain(SOCIETY_ROSTER_MARKER);
    expect(out).toContain("a prior society produced: a brief");
  });

  it("dedupes repeated rosters and omits the hint entirely when none was recalled", () => {
    const r = "researcher,critic";
    const a = `insight A${SOCIETY_ROSTER_MARKER}${r}`;
    const b = `insight B${SOCIETY_ROSTER_MARKER}${r}`;
    const out = formatRecall(recallWith([a, b, "a plain insight with no roster"]))!;
    // one hint line, the roster listed once (deduped)
    const hintLine = out.split("\n").find((l) => l.startsWith("Specialist rosters"))!;
    expect(hintLine.match(/researcher,critic/g)).toHaveLength(1);
    // a roster-free recall produces no hint line at all
    expect(formatRecall(recallWith(["just a plain prior, no roster here"]))).not.toContain("Specialist rosters");
  });

  it("labels an execution-verified roster as 'prefer these', distinct from a soft 'reuse if it fits'", () => {
    const soft = `soft turn${SOCIETY_ROSTER_MARKER}alpha-soft,beta-soft`;
    const verified = `good turn${SOCIETY_VERIFIED_ROSTER_MARKER}gamma-verified,delta-verified`;
    const out = formatRecall(recallWith([soft, verified]))!;
    expect(out).toContain("produced an execution-verified result before (prefer these): gamma-verified,delta-verified");
    expect(out).toContain("handled similar requests before (reuse the roster if it fits): alpha-soft,beta-soft");
  });
});

describe("runSocietyChatTurn × L3 ratchet — the persisted roster is TAGGED by the execution verdict", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-l3-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const verdict = (v: { ok: boolean; reason?: string }) => async () => v;

  it("an EXECUTION-VERIFIED turn persists the roster under the VERIFIED marker (soft turn → soft marker)", async () => {
    // verified turn → passed verdict → the roster lands under the verified marker
    const vBrain = createFileBrain(dir, true);
    await runSocietyChatTurn({
      text: "build and run a data check", provider: planningEcho(), depth: 0, brain: vBrain,
      verifyNode: verdict({ ok: true, reason: "execution passed (bash, exit 0)" }),
    });
    const vRecall = await createFileBrain(dir, true).recall({ text: "build and run a data check" });
    expect(vRecall.insights.some((i) => i.includes(SOCIETY_VERIFIED_ROSTER_MARKER))).toBe(true);

    // a separate unverified turn (different brain dir) → the SOFT marker, never the verified one
    const softDir = await mkdtemp(path.join(tmpdir(), "omega-l3-soft-"));
    try {
      await runSocietyChatTurn({ text: "summarize a report", provider: planningEcho(), depth: 0, brain: createFileBrain(softDir, true) });
      const sRecall = await createFileBrain(softDir, true).recall({ text: "summarize a report" });
      expect(sRecall.insights.some((i) => i.includes(SOCIETY_ROSTER_MARKER) && !i.includes(SOCIETY_VERIFIED_ROSTER_MARKER))).toBe(true);
      expect(sRecall.insights.some((i) => i.includes(SOCIETY_VERIFIED_ROSTER_MARKER))).toBe(false);
    } finally {
      await rm(softDir, { recursive: true, force: true });
    }
  });

  it("per-member evolution is wired + SAFE: an all-succeed run persists the seeded roster intact (no spurious prune)", async () => {
    // a prior similar task left a distinctive 4-role roster → it seeds this turn; every member succeeds (Echo) so
    // per-member evolution must NOT prune anything — the full roster persists for the next turn to recall.
    const brain = createFileBrain(dir, true);
    const seeded = "zeta-scout,theta-synth,iota-check,kappa-aux";
    await brain.contribute({
      goal: "plan a launch", artifact: "a prior plan", executionVerified: false,
      insight: `For a request like "plan a launch", a prior society produced: a plan${SOCIETY_ROSTER_MARKER}${seeded}`, provenance: { source: "society-chat" },
    });
    await runSocietyChatTurn({ text: "plan a launch", provider: planningEcho(), depth: 2, brain, sessionId: "evo" });
    // the freshly persisted insight carries the FULL seeded roster (evolution no-oped on an all-success run)
    const recall = await createFileBrain(dir, true).recall({ text: "plan a launch" });
    expect(recall.insights.some((i) => i.includes(`${SOCIETY_ROSTER_MARKER}${seeded}`))).toBe(true);
  });
});

describe("runSocietyChatTurn × roster SEED (v2/L2 — the seed BITES, not just plumbing)", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-roster-seed-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const memberLabels = (tree: SocietyTree): string => {
    const labels: string[] = [];
    for (const n of tree.nodes.values()) for (const a of n.agents) labels.push(a.label);
    return labels.join(" ");
  };
  const DISTINCTIVE = /zeta-scout|theta-synth|iota-check|kappa-aux/;

  it("a RECALLED roster changes the formed tree's members vs the default roster", async () => {
    const task = "design a data pipeline and write up the tradeoffs";

    // Run A — nothing recalled → Echo can't propose a roster → deriveTaskRoster falls back → default staffing.
    const dfltDir = await mkdtemp(path.join(tmpdir(), "omega-roster-dflt-"));
    try {
      const dflt = await runSocietyChatTurn({
        text: task, provider: new EchoModelProvider(), depth: 2,
        brain: createFileBrain(dfltDir, true), sessionId: "A",
      });
      const defaultLabels = memberLabels(dflt.tree);

      // Run B — a prior similar task left a DISTINCTIVE roster in the brain → it seeds this turn's formation.
      const brain = createFileBrain(dir, true);
      await brain.contribute({
        goal: task, artifact: "a prior brief", executionVerified: false,
        insight: `For a request like "${task}", a prior society produced: a brief${SOCIETY_ROSTER_MARKER}zeta-scout,theta-synth,iota-check,kappa-aux`,
        provenance: { source: "society-chat" },
      });
      const seeded = await runSocietyChatTurn({ text: task, provider: new EchoModelProvider(), depth: 2, brain, sessionId: "B" });
      const seededLabels = memberLabels(seeded.tree);

      // the seed BITES: the formed member set differs, and a distinctive seeded role was actually staffed...
      expect(seededLabels).not.toBe(defaultLabels);
      expect(DISTINCTIVE.test(seededLabels)).toBe(true);
      // ...and none of those distinctive roles appear in the default run (they came from the seed, not by chance).
      expect(DISTINCTIVE.test(defaultLabels)).toBe(false);
    } finally {
      await rm(dfltDir, { recursive: true, force: true });
    }
  });

  it("rosterSeed:false opts out — no roster is persisted (engine default staffing, no derive)", async () => {
    const brain = createFileBrain(dir, true);
    await runSocietyChatTurn({ text: "summarize a doc", provider: planningEcho(), depth: 0, brain, rosterSeed: false });
    const recall = await createFileBrain(dir, true).recall({ text: "summarize a doc" });
    // a learning may persist, but it carries NO roster marker (the seed/derive/persist path was skipped)
    expect(recall.insights.length).toBeGreaterThan(0);
    expect(recall.insights.some((i) => i.includes(SOCIETY_ROSTER_MARKER) || i.includes(SOCIETY_VERIFIED_ROSTER_MARKER))).toBe(false);
  });
});

describe("runSocietyChatTurn × L4 explore/exploit — breaks the recall-first lock-in", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-l4-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const memberLabels = (tree: SocietyTree): string => {
    const labels: string[] = [];
    for (const n of tree.nodes.values()) for (const a of n.agents) labels.push(a.label);
    return labels.join(" ");
  };
  const DISTINCTIVE = /zeta-scout|theta-synth|iota-check/;
  const task = "plan the q3 launch and write the rollout brief";
  const seed = async (marker: string) => {
    const brain = createFileBrain(dir, true);
    await brain.contribute({
      goal: task, artifact: "a prior", executionVerified: false,
      insight: `For a request like "${task}", a prior society produced: a plan${marker}zeta-scout,theta-synth,iota-check`,
      provenance: { source: "society-chat" },
    });
    return brain;
  };

  it("EXPLORES a SOFT recalled roster (explore=true) → re-derives, the soft roster is NOT reused", async () => {
    const brain = await seed(SOCIETY_ROSTER_MARKER);
    const r = await runSocietyChatTurn({ text: task, provider: new EchoModelProvider(), depth: 2, brain, exploreRoster: () => true });
    expect(DISTINCTIVE.test(memberLabels(r.tree))).toBe(false); // explored away → a fresh (default) roster formed
  });

  it("EXPLOITS a SOFT recalled roster when not exploring (explore=false) → reuses it", async () => {
    const brain = await seed(SOCIETY_ROSTER_MARKER);
    const r = await runSocietyChatTurn({ text: task, provider: new EchoModelProvider(), depth: 2, brain, exploreRoster: () => false });
    expect(DISTINCTIVE.test(memberLabels(r.tree))).toBe(true); // reused the soft roster
  });

  it("ALWAYS EXPLOITS a VERIFIED recalled roster — never explored away even when explore=true", async () => {
    const brain = await seed(SOCIETY_VERIFIED_ROSTER_MARKER);
    const r = await runSocietyChatTurn({ text: task, provider: new EchoModelProvider(), depth: 2, brain, exploreRoster: () => true });
    expect(DISTINCTIVE.test(memberLabels(r.tree))).toBe(true); // verified → reused despite explore=true
  });
});

describe("SOCIETY_FORGE_GUIDANCE (FORGE-G1)", () => {
  it("demands RUNNABLE code (function run) in the parseForgedTools format — not a schema", () => {
    expect(SOCIETY_FORGE_GUIDANCE).toContain("FORGED_TOOL:");
    expect(SOCIETY_FORGE_GUIDANCE).toContain("function run(input)");
    expect(SOCIETY_FORGE_GUIDANCE).toContain('"code"');
    expect(SOCIETY_FORGE_GUIDANCE.toLowerCase()).toContain("not a json schema");
  });
});
