/**
 * A grown helper team is bounded by its parent.
 *
 * Conformance through the package entry (`./index.js`) on the EMG-07 scenario: the root of a society tree leaves
 * its lanes empty, so it struggles and grows a specialist helper from the pool, outsiders first (its manager is the
 * first outsider, as intended). Each field of the helper's budget and scope is never wider than its parent's:
 *
 * - tokens: half the parent's `budget.tokens`, rounded up, CLIPPED to what the parent has left after the
 *   specialist-naming call, and REFUSED (no helper) when nothing is left. At 2708406ff the helper got a fresh half
 *   whatever the parent had spent, so the caps in a tree added up to 1.5 times the root's. The cap is checked
 *   before each call, so a call that starts under it can pass it: the tree passes the root's cap by that call;
 * - calls: `budget.steps` is half the parent's, rounded up, never above it, and never above the caller's
 *   `termination.maxSubtaskRuns`;
 * - deadline: the helper's run is CLIPPED to the time the tree has left, and no lane starts after the tree's one
 *   deadline (REFUSED);
 * - tools: the parent's own runtime options, so the same tools and approval handler, and nothing added;
 * - secret scope: the parent's `authorityScope`, tenant and shared memory, and nothing added;
 *
 * and the helper's result flows up into the parent's result.
 *
 * Zero spend: scripted providers and executors only.
 */
import { describe, expect, it } from "vitest";

import {
  InMemorySharedMemoryPlanePersistence,
  createCapabilityScorerProvider,
  createMockDecompositionProvider,
  runSocietyTree,
  type ModelProvider,
  type RunSocietyTreeOptions,
  type SharedMemoryPlanePersistence,
  type SocietyTreeResult,
} from "./index.js";

const GOAL = "Threat-model the login flow and name its top vulnerability";
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research explore" },
  { id: "bo", name: "Bo", capabilities: "implement" },
  { id: "cy", name: "Cy", capabilities: "review" },
  { id: "sec", name: "Sec", capabilities: "security threat modelling, finds vulnerabilities" },
];
const LANES = [
  { id: "inspect", objective: "Threat-model the login flow and list the top vulnerability", role: "explore" as const, dependsOn: [], successCriterion: "names one vulnerability" },
  { id: "report", objective: "Write up the top vulnerability for the team", role: "package" as const, dependsOn: ["inspect"], successCriterion: "one paragraph" },
];
/** The scripted plan, free of token cost, so only member answers and the naming call are counted. */
const FREE_PLAN = { ...createMockDecompositionProvider(LANES), billing: "free" as const };
const HELPER_ANSWER = "Top vulnerability: no rate limit on /login, so passwords can be guessed.";

interface ModelCall { readonly agent: string; readonly member?: string; readonly tools: readonly string[]; readonly tokens: number }

/** A model whose member answers cost `lane` tokens and whose specialist-naming call costs `naming`. */
function costedModel(costs: { readonly lane: number; readonly naming: number }, calls: ModelCall[]): ModelProvider {
  return {
    id: "scripted-tree-model",
    supports: ["text"],
    async generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      if (request.agent.id === "society-role-proposer") {
        calls.push({ agent: request.agent.id, tools, tokens: costs.naming });
        return {
          content: JSON.stringify({ roles: [{ name: "security engineer", description: "Finds the login flow's vulnerabilities", required: true }] }),
          usage: { totalTokens: costs.naming },
        };
      }
      const member = /^You are agent ([^.]+)\./.exec(request.agent.instructions ?? "")?.[1];
      calls.push({ agent: request.agent.id, ...(member !== undefined ? { member } : {}), tools, tokens: costs.lane });
      // The root's members leave their lanes empty, so the root struggles; the grown specialist answers.
      return { content: member === "sec" ? HELPER_ANSWER : "", usage: { totalTokens: costs.lane } };
    },
  };
}

function modelOptions(model: ModelProvider, askMember?: boolean): RunSocietyTreeOptions {
  return {
    runtimeOptions: {
      workerProvider: model,
      decompositionProvider: FREE_PLAN,
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      ...(askMember === undefined ? {} : { askMember }),
    },
  };
}

const grew = (result: SocietyTreeResult) =>
  result.events.filter((event) => event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle");
const spent = (calls: readonly ModelCall[]) => calls.reduce((sum, call) => sum + call.tokens, 0);

describe("a grown helper team is never wider than its parent", () => {
  it("tokens: the helper's half is clipped to what the parent has left; the tree passes the root's cap only by the call that crosses it", async () => {
    // Root cap 1000; its two lanes (300 each) and the naming call (300) leave 100.
    const calls: ModelCall[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, tokens: 1000, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      modelOptions(costedModel({ lane: 300, naming: 300 }, calls)),
    );
    expect(grew(result)).toHaveLength(1);
    const helper = result.rootNode.subSocieties[0]!;
    // At 2708406ff: 500 (half the root's cap, as if nothing was spent), and the helper ran both lanes.
    expect(helper.charter.budget.tokens).toBe(100);
    expect(calls.filter((call) => call.member === "sec")).toHaveLength(1);
    // The cap is checked before each call: the helper's one call (300) starts under its cap of 100 and crosses it, so
    // the tree spends the root's 900 and that call, 1200, and starts no call after it.
    expect(spent(calls)).toBe(900 + 300);
  });

  it("tokens: a helper's cap is not a ceiling on its spend: its one call can pass it, and it starts none after (verify H1)", async () => {
    // Root cap 1000; its two lanes (450 each) and the naming call (50) leave 50, the helper's cap. The helper's first
    // call (450) starts under that cap and crosses it, and the helper then starts no other call: the tree spends
    // 1400, 1.4 times the root's cap. So the helper gets no more tokens than its parent has left, but it can spend
    // more, by the call that crosses its cap.
    const calls: ModelCall[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, tokens: 1000, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      modelOptions(costedModel({ lane: 450, naming: 50 }, calls)),
    );
    expect(grew(result)).toHaveLength(1);
    expect(result.rootNode.subSocieties[0]!.charter.budget.tokens).toBe(50);
    const helperCalls = calls.filter((call) => call.member === "sec");
    expect(helperCalls).toHaveLength(1);
    expect(spent(helperCalls)).toBe(450);
    expect(spent(calls)).toBe(1400);
  });

  it("tokens: no helper grows when the parent has nothing left after naming it", async () => {
    // Root cap 1000; two lanes (300 each) and the naming call (400) spend all of it.
    const calls: ModelCall[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, tokens: 1000, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      modelOptions(costedModel({ lane: 300, naming: 400 }, calls)),
    );
    // At 2708406ff a helper grew with a fresh 500 tokens and spent 600 of them.
    expect(grew(result)).toHaveLength(0);
    expect(result.rootNode.subSocieties).toHaveLength(0);
    expect(calls.some((call) => call.member === "sec")).toBe(false);
    expect(spent(calls)).toBe(1000);
  });

  it("calls: the helper's steps are half the parent's, rounded up, and never above them or the caller's cap", async () => {
    const run = async (steps: number, maxSubtaskRuns?: number) => {
      const executed: string[] = [];
      const result = await runSocietyTree(
        { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps, depthRemaining: 2 }, authorityScope: ["inspect"] },
        CANDIDATES,
        { societyId: "root" },
        {
          runtimeOptions: {
            decompositionProvider: createMockDecompositionProvider(LANES),
            maxPeerRounds: 0,
            ...(maxSubtaskRuns !== undefined ? { termination: { maxSubtaskRuns } } : {}),
            workerExecutor: async ({ societyId, subtaskId }) => {
              executed.push(`${societyId}:${subtaskId}`);
              return societyId === "root" ? "" : HELPER_ANSWER;
            },
          },
        },
      );
      const helper = result.rootNode.subSocieties[0]!;
      return { helperSteps: helper.charter.budget.steps, helperRuns: executed.filter((entry) => entry.startsWith(`${helper.id}:`)).length };
    };
    expect(await run(6)).toEqual({ helperSteps: 3, helperRuns: 2 });
    expect(await run(1)).toEqual({ helperSteps: 1, helperRuns: 1 });
    // The caller's own cap still bounds the helper's runs.
    expect((await run(6, 1)).helperRuns).toBe(1);
  });

  it("deadline: the helper's run is clipped to the tree's time left, and no lane starts after the tree's deadline", async () => {
    let now = 1_000_000;
    const started: { societyId: string; at: number }[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      {
        clock: () => now,
        maxWallClockMs: 10_000,
        runtimeOptions: {
          decompositionProvider: createMockDecompositionProvider(LANES),
          maxPeerRounds: 0,
          termination: { maxWallClockMs: 60_000 },
          workerExecutor: async ({ societyId }) => {
            started.push({ societyId, at: now });
            // Each root lane takes 4 s; the helper's first lane takes 3 s, past the tree's deadline.
            now += societyId === "root" ? 4_000 : 3_000;
            return societyId === "root" ? "" : HELPER_ANSWER;
          },
        },
      },
    );
    expect(grew(result)).toHaveLength(1);
    const helperResult = [...result.rootResult.subResults.values()][0]!;
    const helperStarts = started.filter((entry) => entry.societyId !== "root");
    // The helper started with 2 s left of the tree's 10 s; its second lane would start past the deadline.
    expect(helperStarts).toHaveLength(1);
    expect(started.every((entry) => entry.at < 1_000_000 + 10_000)).toBe(true);
    expect(helperResult.runResult.terminatedBy).toMatch(/^maxWallClockMs:/);
    expect(result.rootResult.terminationReason).toBe("terminated: maxWallClockMs:10000");
  });

  it("tools and approval: the helper's members have the parent's tools and approval handler, and nothing more", async () => {
    const calls: ModelCall[] = [];
    await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      modelOptions(costedModel({ lane: 1, naming: 1 }, calls), false),
    );
    const memberTools = (ids: readonly string[]) => calls.filter((call) => call.member !== undefined && ids.includes(call.member)).map((call) => call.tools);
    const rootTools = memberTools(["ana", "bo", "cy"]);
    const helperTools = memberTools(["sec"]);
    expect(rootTools.length).toBeGreaterThan(0);
    expect(helperTools.length).toBeGreaterThan(0);
    expect(new Set(helperTools.flat())).toEqual(new Set(rootTools.flat()));

    const approveTool = async () => ({ approved: false as const, reason: "fixture" });
    const approvals: { societyId: string; handler: unknown }[] = [];
    await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      {
        runtimeOptions: {
          decompositionProvider: createMockDecompositionProvider(LANES),
          maxPeerRounds: 0,
          memberApproval: { approveTool: approveTool as never, approvalRiskThreshold: "medium" },
          workerExecutor: async ({ societyId, context }) => {
            approvals.push({ societyId, handler: context.approval });
            return societyId === "root" ? "" : HELPER_ANSWER;
          },
        },
      },
    );
    const helperApprovals = approvals.filter((entry) => entry.societyId !== "root");
    expect(helperApprovals.length).toBeGreaterThan(0);
    for (const entry of approvals) expect(entry.handler).toEqual({ approveTool, approvalRiskThreshold: "medium" });
  });

  it("secret scope: the helper keeps the parent's authorityScope, tenant and shared memory, and its result flows up", async () => {
    const inner = new InMemorySharedMemoryPlanePersistence();
    const keys: { tenantId: string; societyId: string }[] = [];
    const persistence: SharedMemoryPlanePersistence = {
      runExclusive: (key, operation) => { keys.push({ tenantId: key.tenantId, societyId: key.societyId }); return inner.runExclusive(key, operation); },
      load: (key) => { keys.push({ tenantId: key.tenantId, societyId: key.societyId }); return inner.load(key); },
      save: (key, snapshot) => { keys.push({ tenantId: key.tenantId, societyId: key.societyId }); return inner.save(key, snapshot); },
    };
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root", tenantId: "acme" },
      {
        runtimeOptions: {
          decompositionProvider: createMockDecompositionProvider(LANES),
          maxPeerRounds: 0,
          sharedMemory: { tenantId: "acme", persistence, required: false },
          workerExecutor: async ({ societyId }) => (societyId === "root" ? "" : HELPER_ANSWER),
        },
      },
    );
    const helper = result.rootNode.subSocieties[0]!;
    expect(helper.charter.authorityScope).toEqual(["inspect"]);
    expect(helper.charter.parentEscalation).toEqual(result.rootNode.manager.endpoint);
    const helperKeys = keys.filter((key) => key.societyId === helper.id);
    expect(helperKeys.length).toBeGreaterThan(0);
    expect(new Set(keys.map((key) => key.tenantId))).toEqual(new Set(["acme"]));

    // The helper's answer is part of the root's result, and its success rescues the root.
    const helperResult = result.rootResult.subResults.get(helper.id);
    expect(helperResult?.succeeded).toBe(true);
    expect(result.rootResult.mergedArtifact).toContain(HELPER_ANSWER);
    expect(result.rootResult.succeeded).toBe(true);
  });
});
