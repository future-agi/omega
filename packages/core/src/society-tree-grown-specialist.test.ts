/**
 * EMG-07: a grown specialist is real.
 *
 * Conformance through the package entry (`./index.js`), on the probe's G5 scenario: the root of a society tree
 * leaves its lanes empty, so it struggles and grows a specialist. Before the fix the helper was the same roster
 * (ana=researcher, bo=implementer, cy=critic) rerunning "Resolve the unmet goal ...: <whole goal>", the security
 * candidate `sec` was never seated, and the admitted record was `{ role: "partial-coverage" }`, which nothing read.
 *
 * Zero spend: a scripted executor and scripted function providers only.
 */
import { describe, expect, it } from "vitest";

import {
  InMemorySpecialistRegistry,
  createMockDecompositionProvider,
  createPromotionLedger,
  runSocietyTree,
  type ModelProvider,
  type NodeResult,
  type RunSocietyTreeOptions,
  type SocietyWorkerExecutorContext,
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

interface ExecutorCall { readonly societyId: string; readonly assignee: string; readonly objective: string; readonly seats: SocietyWorkerExecutorContext["seats"] }

function treeOptions(registry: InMemorySpecialistRegistry, calls: ExecutorCall[], extra: Partial<RunSocietyTreeOptions> = {}): RunSocietyTreeOptions {
  return {
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(LANES),
      maxPeerRounds: 0,
      workerExecutor: async ({ societyId, assignee, objective, context }) => {
        calls.push({ societyId, assignee, objective, seats: context.seats });
        return societyId === "root" ? "" : `[${assignee}] top vulnerability: no rate limit on /login`;
      },
      ...extra.runtimeOptions,
    },
    specialistAdmission: {
      ledger: createPromotionLedger(() => "2026-10-24T00:00:00.000Z"),
      registry,
      proofChecks: (context) => [{ id: "duty", command: `check ${context.capability}` }],
      execute: async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
      ...extra.specialistAdmission,
    },
    ...(extra.maxWallClockMs !== undefined ? { maxWallClockMs: extra.maxWallClockMs } : {}),
  };
}

function rosters(node: NodeResult, label = "root"): string[] {
  const out: string[] = [];
  const formed = node.runResult.trace.events.find((event) => event.kind === "agent.society.formed");
  out.push(`${label}: ${(formed?.society?.members ?? []).map((member) => `${member.endpoint.id}=${member.role}`).join(", ")}`);
  for (const child of node.subResults.values()) out.push(...rosters(child, "helper"));
  return out;
}

async function growOnce(registry = new InMemorySpecialistRegistry(), extra: Partial<RunSocietyTreeOptions> = {}) {
  const calls: ExecutorCall[] = [];
  const result = await runSocietyTree(
    { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
    CANDIDATES,
    { societyId: "root" },
    treeOptions(registry, calls, extra),
  );
  return { result, calls, registry };
}

describe("EMG-07 a grown specialist is real", () => {
  it("bids the full pool against the unmet work and seats the outsider, alone, in a specialist role", async () => {
    const { result } = await growOnce();
    const grown = result.events.find((event) => event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle");
    expect(grown?.metadata?.["growth"]).toBe("add-specialist");
    expect(grown?.metadata?.["specialistRole"]).toBe("specialist");
    expect(grown?.metadata?.["outsiderIds"]).toEqual(["sec"]);
    expect(rosters(result.rootResult)).toEqual([
      "root: ana=researcher, bo=implementer, cy=critic",
      "helper: sec=specialist",
    ]);
  });

  it("seats an outsider over an equally fit member the struggling node already had", async () => {
    const twins = [
      { id: "ana", name: "Ana", capabilities: "research explore threat" },
      { id: "bo", name: "Bo", capabilities: "implement" },
      { id: "cy", name: "Cy", capabilities: "review" },
      { id: "zed", name: "Zed", capabilities: "research explore threat" },
    ];
    const calls: ExecutorCall[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["inspect"] },
      twins,
      { societyId: "root" },
      treeOptions(new InMemorySpecialistRegistry(), calls),
    );
    expect(rosters(result.rootResult)).toEqual([
      "root: ana=researcher, bo=implementer, cy=critic",
      "helper: zed=specialist",
    ]);
  });

  it("gives the helper the unmet part as its goal and the role as its member's instructions", async () => {
    const { result, calls } = await growOnce();
    const grown = result.events.find((event) => event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle");
    const subGoal = String(grown?.metadata?.["goal"]);
    expect(subGoal.startsWith("As the specialist, complete the part of the team's goal that it left unmet: inspect (degraded): Threat-model the login flow")).toBe(true);
    expect(subGoal).toContain("report (degraded): Write up the top vulnerability");
    expect(subGoal).toContain("The team's goal, for context only: Threat-model the login flow");
    expect(subGoal).not.toMatch(/^Resolve the unmet goal/);
    const helperCalls = calls.filter((call) => call.societyId !== "root");
    expect(helperCalls.length).toBeGreaterThan(0);
    expect(helperCalls.every((call) => call.assignee === "sec")).toBe(true);
    expect(helperCalls[0]!.seats?.[0]?.role).toBe("specialist");
    expect(helperCalls[0]!.seats?.[0]?.description).toMatch(/^Covers the work the team left unmet: /);
  });

  it("records the specialist with its role, the unmet work as its duty and who held it", async () => {
    const { registry } = await growOnce();
    const records = registry.list().map((entry) => entry.record);
    expect(records).toHaveLength(1);
    expect(records[0]!.role).toBe("specialist");
    expect(records[0]!.duty).toMatch(/^Covers the work the team left unmet: /);
    expect(records[0]!.metadata).toEqual({ capability: "partial-coverage", seatedCandidateIds: ["sec"] });
  });

  it("reads admitted specialists at formation in a later run, and seatAdmitted: false turns that off", async () => {
    const { registry } = await growOnce();
    const later = await growOnce(registry);
    const formation = later.result.rootResult.runResult.formation;
    expect(formation?.specialistRoleNames).toEqual(["specialist"]);
    expect(rosters(later.result.rootResult)[0]).toBe("root: ana=researcher, bo=implementer, cy=critic, sec=specialist");

    const off = await growOnce(registry, { specialistAdmission: { seatAdmitted: false } as never });
    expect(off.result.rootResult.runResult.formation?.specialistRoleNames).toBeUndefined();
    expect(rosters(off.result.rootResult)[0]).toBe("root: ana=researcher, bo=implementer, cy=critic");
  });

  it("spends no role-naming call when no helper can be grown (no depth left)", async () => {
    // At depthRemaining 1 the node cannot add a helper; at b1439248f the specialist role was still named first,
    // one model call for nothing.
    const asked: string[] = [];
    const model: ModelProvider = {
      id: "scripted-specialist-namer",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "society-role-proposer") {
          asked.push(request.agent.id);
          return { content: JSON.stringify({ roles: [{ name: "security engineer", description: "Finds the vulnerabilities", required: true }] }) };
        }
        return { content: "ok" };
      },
    };
    const calls: ExecutorCall[] = [];
    const result = await runSocietyTree(
      { goal: GOAL, successCriteria: ["names one vulnerability"], budget: { steps: 6, depthRemaining: 1 }, authorityScope: ["inspect"] },
      CANDIDATES,
      { societyId: "root" },
      treeOptions(new InMemorySpecialistRegistry(), calls, { runtimeOptions: { workerProvider: model, roleSource: "fixed" } as never }),
    );
    expect(result.events.some((event) => event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle")).toBe(false);
    expect(asked).toEqual([]);
  });

  it("with a model, the model names the specialist role from the unmet work", async () => {
    const asked: string[] = [];
    const model: ModelProvider = {
      id: "scripted-specialist-namer",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "society-role-proposer") {
          const text = request.messages.map((message) => String(message.content)).join("\n");
          asked.push(text);
          if (text.includes("Name the ONE specialist role")) {
            return { content: JSON.stringify({ roles: [{ name: "security threat modeller", description: "Finds the login flow's vulnerabilities", required: true }] }) };
          }
          return { content: "{}" };
        }
        return { content: "ok" };
      },
    };
    const { result } = await growOnce(new InMemorySpecialistRegistry(), { runtimeOptions: { workerProvider: model, roleSource: "fixed" } as never });
    expect(asked.some((text) => text.includes("- inspect (degraded): Threat-model the login flow"))).toBe(true);
    const grown = result.events.find((event) => event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle");
    expect(grown?.metadata?.["specialistRole"]).toBe("security threat modeller");
    expect(grown?.metadata?.["specialistRoleSource"]).toBe("model");
    expect(rosters(result.rootResult)[1]).toBe("helper: sec=security threat modeller");
  });
});
