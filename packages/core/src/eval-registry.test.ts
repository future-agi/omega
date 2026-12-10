import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileEvalRegistry,
  InMemoryEvalRegistry,
  createEvalSuiteRecord,
  createWorkflowEvalSuiteRecord,
  createSimulationScenarioRecord,
  createAppProofBundleRecord,
  compareAppProofBundles,
  compareWorkflowEvalRuns,
  createAppProofBundleDriftHistory,
  createAppProofBundleDriftAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  formatAppProofBundleDriftAlertDeliveryPlan,
  formatAppProofBundleDriftAlertDispatchResult,
  summarizeAppProofBundleDriftAlertDeliveryPlan,
  summarizeAppProofBundleDriftAlertDispatchResult,
  summarizeAppProofBundleDriftHistory,
  summarizeAppProofBundleComparison,
  summarizeWorkflowEvalRunComparison,
  type AgentSpec,
  type AgentWorkflow,
  type EvalSuite,
  type EvalSuiteRecordCreateInput,
  type EvalSuiteResult,
  type OmegaAppProofReleaseEvidence,
  type SimulationResult,
  type SimulationScenario,
  type WorkflowEvalSuite,
  type WorkflowEvalSuiteResult
} from "./index.js";

const agent: AgentSpec = {
  id: "eval-registry-agent",
  name: "Eval Registry Agent",
  instructions: "Answer deterministically.",
  model: "echo",
  version: "1.0.0"
};

const suite: EvalSuite = {
  id: "support-smoke",
  name: "Support smoke",
  judges: [{ kind: "output.contains", params: { text: "Echo:" } }],
  cases: [{ id: "hello", input: "hello" }]
};

const scenario: SimulationScenario = {
  id: "release-rehearsal",
  name: "Release rehearsal",
  persona: {
    id: "release-reviewer",
    traits: ["skeptical", "evidence-driven"]
  },
  judges: [{ kind: "trace.excludes", params: { kinds: ["run.failed"] } }],
  turns: [
    {
      id: "readiness",
      input: "Show release readiness evidence.",
      judges: [{ kind: "output.contains", params: { text: "Echo:" } }]
    }
  ]
};

const result: EvalSuiteResult = {
  id: suite.id,
  ...(suite.name !== undefined ? { name: suite.name } : {}),
  passed: true,
  score: 1,
  passedCases: 1,
  failedCases: 0,
  caseResults: [
    {
      id: "hello",
      input: "hello",
      passed: true,
      score: 1,
      runId: "run_1",
      traceId: "trace_1",
      output: {
        id: "run_1",
        agentId: agent.id,
        sessionId: "eval-session-1",
        traceId: "trace_1",
        content: "Echo: hello",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: []
      },
      judgeSpecs: suite.judges ?? [],
      judgeResults: [
        {
          id: "output.contains",
          kind: "output.contains",
          passed: true,
          score: 1,
          weight: 1,
          required: true,
          reason: "Output contained 1/1 expected text fragment(s)."
        }
      ],
      traceEvents: [
        {
          id: "event_1",
          traceId: "trace_1",
          runId: "run_1",
          timestamp: "2026-05-23T00:00:00.000Z",
          kind: "run.started",
          data: {}
        }
      ]
    }
  ]
};

const simulationResult: SimulationResult = {
  id: scenario.id,
  ...(scenario.name !== undefined ? { name: scenario.name } : {}),
  passed: true,
  score: 1,
  sessionId: "simulation-session-1",
  passedTurns: 1,
  failedTurns: 0,
  turnResults: [
    {
      id: "readiness",
      input: "Show release readiness evidence.",
      passed: true,
      score: 1,
      runId: "sim_run_1",
      traceId: "sim_trace_1",
      output: {
        id: "sim_run_1",
        agentId: agent.id,
        sessionId: "simulation-session-1",
        traceId: "sim_trace_1",
        content: "Echo: release readiness",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: []
      },
      judgeSpecs: scenario.turns[0]?.judges ?? [],
      judgeResults: [
        {
          id: "output.contains",
          kind: "output.contains",
          passed: true,
          score: 1,
          weight: 1,
          required: true,
          reason: "Output contained expected text."
        }
      ],
      traceEvents: [
        {
          id: "sim_event_1",
          traceId: "sim_trace_1",
          runId: "sim_run_1",
          timestamp: "2026-05-23T00:00:00.000Z",
          kind: "run.started",
          data: {}
        }
      ]
    }
  ]
};

const proofEvidence: OmegaAppProofReleaseEvidence = {
  proof: {
    id: "proof_registry",
    kind: "omega_app_proof",
    passed: true,
    stoppedEarly: false,
    summary: {
      requestedEvalSuites: 1,
      requestedWorkflowEvalSuites: 1,
      requestedSimulations: 1,
      evalSuites: 1,
      passedEvalSuites: 1,
      failedEvalSuites: 0,
      evalCases: 1,
      passedEvalCases: 1,
      failedEvalCases: 0,
      workflowEvalSuites: 1,
      passedWorkflowEvalSuites: 1,
      failedWorkflowEvalSuites: 0,
      workflowEvalCases: 1,
      passedWorkflowEvalCases: 1,
      failedWorkflowEvalCases: 0,
      simulations: 1,
      passedSimulations: 1,
      failedSimulations: 0,
      simulationTurns: 1,
      passedSimulationTurns: 1,
      failedSimulationTurns: 0
    },
    evalResults: [{
      id: result.id,
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      runIds: ["run_1"],
      traceIds: ["trace_1"]
    }],
    workflowEvalResults: [{
      id: "team-smoke",
      name: "Team smoke",
      workflowId: "registry-team",
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      workflowRunIds: ["workflow_run_1"],
      traceIds: ["trace_workflow_1"]
    }],
    simulationResults: [{
      id: simulationResult.id,
      passed: true,
      score: 1,
      sessionId: "simulation-session-1",
      passedTurns: 1,
      failedTurns: 0,
      runIds: ["sim_run_1"],
      traceIds: ["sim_trace_1"]
    }],
    metadata: {
      agentId: agent.id,
      workflowId: "registry-team",
      releaseId: "release_registry"
    }
  },
  artifact: {
    id: "app_proof_registry",
    kind: "custom",
    uri: "omega://app-proofs/proof_registry.json",
    fingerprint: "fnv1a64:proofregistry",
    metadata: { proofKind: "app" }
  },
  evalResults: [result],
  workflowEvalResults: [{
    id: "team-smoke",
    name: "Team smoke",
    workflowId: "registry-team",
    passed: true,
    score: 1,
    passedCases: 1,
    failedCases: 0,
    caseResults: []
  }],
  simulationResults: [simulationResult]
};

const workflow: AgentWorkflow = {
  id: "registry-team",
  name: "Registry Team",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: agent.id } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-final", source: "draft", target: "final" }
  ]
};

const workflowSuite: WorkflowEvalSuite = {
  id: "team-smoke",
  name: "Team smoke",
  judges: [
    { kind: "workflow.status", params: { status: "succeeded" } },
    { kind: "workflow.agent.called", params: { id: agent.id } }
  ],
  cases: [{ id: "workflow-hello", input: "hello workflow" }]
};

const workflowResult: WorkflowEvalSuiteResult = {
  id: workflowSuite.id,
  ...(workflowSuite.name !== undefined ? { name: workflowSuite.name } : {}),
  workflowId: workflow.id,
  passed: true,
  score: 1,
  passedCases: 1,
  failedCases: 0,
  caseResults: [
    {
      id: "workflow-hello",
      input: "hello workflow",
      passed: true,
      score: 1,
      workflowRunId: "workflow_run_1",
      traceId: "trace_workflow_1",
      traceIds: ["trace_workflow_1", "trace_agent_1"],
      output: {
        id: "workflow_run_1",
        workflowId: workflow.id,
        traceId: "trace_workflow_1",
        status: "succeeded",
        startedAt: "2026-05-23T00:00:00.000Z",
        endedAt: "2026-05-23T00:00:01.000Z",
        supersteps: 2,
        output: "Echo: hello workflow",
        steps: [
          {
            nodeId: "input",
            kind: "input",
            status: "succeeded",
            superstep: 0,
            startedAt: "2026-05-23T00:00:00.000Z",
            endedAt: "2026-05-23T00:00:00.100Z",
            input: "hello workflow",
            output: "hello workflow"
          },
          {
            nodeId: "draft",
            kind: "agent",
            status: "succeeded",
            superstep: 1,
            startedAt: "2026-05-23T00:00:00.100Z",
            endedAt: "2026-05-23T00:00:00.900Z",
            input: "hello workflow",
            output: "Echo: hello workflow",
            runtimeRunId: "run_agent_1",
            runtimeTraceId: "trace_agent_1"
          },
          {
            nodeId: "final",
            kind: "output",
            status: "succeeded",
            superstep: 2,
            startedAt: "2026-05-23T00:00:00.900Z",
            endedAt: "2026-05-23T00:00:01.000Z",
            input: "Echo: hello workflow",
            output: "Echo: hello workflow"
          }
        ],
        checkpoints: []
      },
      tags: [],
      metadata: {
        fixture: true
      },
      judgeSpecs: workflowSuite.judges ?? [],
      judgeResults: [
        {
          id: "workflow.status",
          kind: "workflow.status",
          passed: true,
          score: 1,
          weight: 1,
          required: true,
          reason: "Workflow status matched succeeded."
        },
        {
          id: "workflow.agent.called",
          kind: "workflow.agent.called",
          passed: true,
          score: 1,
          weight: 1,
          required: true,
          reason: "Workflow called agent eval-registry-agent."
        }
      ],
      traceEvents: [
        {
          id: "event_workflow_1",
          traceId: "trace_workflow_1",
          runId: "workflow_run_1",
          timestamp: "2026-05-23T00:00:00.000Z",
          kind: "workflow.started",
          data: {}
        }
      ]
    }
  ]
};

describe("InMemoryEvalRegistry concurrent versions (W4-A02-5)", () => {
  type VersionOptions = Pick<EvalSuiteRecordCreateInput, "forceNewVersion" | "authorId" | "metadata" | "previousVersionId">;
  const stores = [
    {
      name: "eval suites",
      save: (registry: InMemoryEvalRegistry, revision: string, options: VersionOptions) =>
        registry.saveSuite({ suite: { ...suite, description: revision }, ...options }),
      list: (registry: InMemoryEvalRegistry) => registry.listSuites(suite.id)
    },
    {
      name: "workflow suites",
      save: (registry: InMemoryEvalRegistry, revision: string, options: VersionOptions) =>
        registry.saveWorkflowSuite({ suite: { ...workflowSuite, description: revision }, ...options }),
      list: (registry: InMemoryEvalRegistry) => registry.listWorkflowSuites(workflowSuite.id)
    },
    {
      name: "simulation scenarios",
      save: (registry: InMemoryEvalRegistry, revision: string, options: VersionOptions) =>
        registry.saveSimulationScenario({ scenario: { ...scenario, description: revision }, ...options }),
      list: (registry: InMemoryEvalRegistry) => registry.listSimulationScenarios(scenario.id)
    },
    {
      name: "app-proof bundles",
      save: (registry: InMemoryEvalRegistry, revision: string, options: VersionOptions) =>
        registry.saveAppProofBundle({
          bundleId: "concurrent-bundle",
          evidence: {
            ...proofEvidence,
            proof: { ...proofEvidence.proof, metadata: { ...proofEvidence.proof.metadata, revision } }
          },
          ...options
        }),
      list: (registry: InMemoryEvalRegistry) => registry.listAppProofBundles("concurrent-bundle")
    }
  ];

  it.each(stores)("retains both forced identical-content saves for $name", async ({ save, list }) => {
    const registry = new InMemoryEvalRegistry();
    const first = await save(registry, "same", {});
    const [second, third] = await Promise.all([
      save(registry, "same", { forceNewVersion: true, authorId: "a", metadata: { request: "a" } }),
      save(registry, "same", { forceNewVersion: true, authorId: "b", metadata: { request: "b" } })
    ]);

    expect([first.version, second.version, third.version]).toEqual([1, 2, 3]);
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect([second.fingerprint, third.fingerprint]).toEqual([first.fingerprint, first.fingerprint]);
    expect(second).toMatchObject({ previousVersionId: first.id, authorId: "a", metadata: { request: "a" } });
    expect(third).toMatchObject({ previousVersionId: second.id, authorId: "b", metadata: { request: "b" } });
    const stored = await list(registry);
    expect(stored.sort((a, b) => a.version - b.version)).toEqual([first, second, third]);
  });

  it.each(stores)("chains concurrent different-content saves for $name", async ({ save, list }) => {
    const registry = new InMemoryEvalRegistry();
    const first = await save(registry, "initial", {});
    const [second, third] = await Promise.all([
      save(registry, "second", { authorId: "a" }),
      save(registry, "third", { authorId: "b" })
    ]);

    expect([first.version, second.version, third.version]).toEqual([1, 2, 3]);
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(new Set([first.fingerprint, second.fingerprint, third.fingerprint]).size).toBe(3);
    expect(second.previousVersionId).toBe(first.id);
    expect(third.previousVersionId).toBe(second.id);
    const stored = await list(registry);
    expect(stored.sort((a, b) => a.version - b.version)).toEqual([first, second, third]);
  });

  it.each(stores)("still reuses unchanged content and honors explicit predecessors for $name", async ({ save, list }) => {
    const registry = new InMemoryEvalRegistry();
    const first = await save(registry, "same", {});
    const duplicates = await Promise.all([save(registry, "same", {}), save(registry, "same", {})]);
    expect(duplicates).toEqual([first, first]);
    await expect(list(registry)).resolves.toHaveLength(1);
    const explicit = await save(registry, "changed", { previousVersionId: "explicit-predecessor" });
    expect(explicit).toMatchObject({ version: 2, previousVersionId: "explicit-predecessor" });
  });

  it("keeps exported record constructors promise-returning and rejects invalid input asynchronously", async () => {
    const records = [
      createEvalSuiteRecord({ suite }, []),
      createWorkflowEvalSuiteRecord({ suite: workflowSuite }, []),
      createSimulationScenarioRecord({ scenario }, []),
      createAppProofBundleRecord({ evidence: proofEvidence }, [])
    ];
    for (const record of records) {
      expect(record).toBeInstanceOf(Promise);
      await expect(record).resolves.toMatchObject({ version: 1 });
    }
    const invalid = createEvalSuiteRecord({ suite: { ...suite, cases: [] } }, []);
    expect(invalid).toBeInstanceOf(Promise);
    await expect(invalid).rejects.toThrow();
  });

  it("does not consume a version when validation fails between valid saves", async () => {
    const registry = new InMemoryEvalRegistry();
    const first = await registry.saveSuite({ suite });
    const invalid = registry.saveSuite({ suite: { ...suite, cases: [] }, forceNewVersion: true });
    const valid = registry.saveSuite({ suite, forceNewVersion: true });
    await expect(invalid).rejects.toThrow();
    await expect(valid).resolves.toMatchObject({ version: 2, previousVersionId: first.id });
    await expect(registry.listSuites(suite.id)).resolves.toHaveLength(2);
  });
});

describe("EvalRegistry", () => {
  it("accepts adapter lineage judges when saving workflow suites and recording runs (W4-A02-4)", async () => {
    const registry = new InMemoryEvalRegistry();
    const lineageSuite: WorkflowEvalSuite = {
      ...workflowSuite,
      judges: [{ kind: "workflow.runtime_session.adapter_lineage" }],
      cases: workflowSuite.cases.map((evalCase) => ({
        ...evalCase,
        judges: [{ kind: "workflow.runtime_session.adapter_lineage" }]
      }))
    };
    const saved = await registry.saveWorkflowSuite({ suite: lineageSuite });
    expect(saved.suite).toEqual(lineageSuite);
    const run = await registry.recordWorkflowRun({
      suite: lineageSuite, suiteRecord: saved, workflow, result: workflowResult
    });
    expect(run).toMatchObject({ suiteRecordId: saved.id, suiteVersion: 1 });
    await expect(registry.listWorkflowSuites(lineageSuite.id)).resolves.toHaveLength(1);
    await expect(registry.listWorkflowRuns(lineageSuite.id)).resolves.toHaveLength(1);
  });

  it("versions suites by fingerprint and records run history", async () => {
    const registry = new InMemoryEvalRegistry();

    const first = await registry.saveSuite({ suite, tags: ["smoke"] });
    const duplicate = await registry.saveSuite({ suite, tags: ["smoke"] });
    const changed = await registry.saveSuite({
      suite: {
        ...suite,
        cases: [...suite.cases, { id: "bye", input: "bye" }]
      },
      tags: ["smoke"]
    });
    const run = await registry.recordRun({ suite, suiteRecord: first, agent, result, label: "baseline" });

    expect(duplicate.id).toBe(first.id);
    expect(changed.version).toBe(2);
    expect(changed.previousVersionId).toBe(first.id);
    expect(run).toMatchObject({
      suiteId: "support-smoke",
      suiteRecordId: first.id,
      suiteVersion: 1,
      agentId: agent.id,
      passed: true,
      passedCases: 1,
      failedCases: 0,
      traceIds: ["trace_1"]
    });
    await expect(registry.listSuites({ tag: "smoke" })).resolves.toHaveLength(2);
    await expect(registry.listRuns({ suiteId: suite.id })).resolves.toHaveLength(1);
  });

  it("versions workflow eval suites and records team run history", async () => {
    const registry = new InMemoryEvalRegistry();

    const first = await registry.saveWorkflowSuite({ suite: workflowSuite, tags: ["team"] });
    const duplicate = await registry.saveWorkflowSuite({ suite: workflowSuite, tags: ["team"] });
    const changed = await registry.saveWorkflowSuite({
      suite: {
        ...workflowSuite,
        cases: [...workflowSuite.cases, { id: "workflow-bye", input: "bye workflow" }]
      },
      tags: ["team"]
    });
    const run = await registry.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord: first,
      workflow,
      agents: [agent],
      result: workflowResult,
      label: "team-baseline"
    });

    expect(duplicate.id).toBe(first.id);
    expect(changed.version).toBe(2);
    expect(changed.previousVersionId).toBe(first.id);
    expect(run).toMatchObject({
      suiteId: "team-smoke",
      suiteRecordId: first.id,
      suiteVersion: 1,
      workflowId: workflow.id,
      passed: true,
      passedCases: 1,
      failedCases: 0,
      traceIds: ["trace_workflow_1"],
      workflowRunIds: ["workflow_run_1"]
    });
    expect(run.agents[0]).toMatchObject({ id: agent.id, model: agent.model });
    await expect(registry.listWorkflowSuites({ tag: "team" })).resolves.toHaveLength(2);
    await expect(registry.listWorkflowRuns({ suiteId: workflowSuite.id, workflowId: workflow.id })).resolves.toHaveLength(1);
  });

  it("compares workflow eval run regressions across replayed team evidence", async () => {
    const registry = new InMemoryEvalRegistry();
    const suiteRecord = await registry.saveWorkflowSuite({ suite: workflowSuite, tags: ["team"] });
    const baseline = await registry.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord,
      workflow,
      agents: [agent],
      result: workflowResult,
      label: "baseline"
    });
    const baselineCase = workflowResult.caseResults[0]!;
    const regressedResult: WorkflowEvalSuiteResult = {
      ...workflowResult,
      passed: false,
      score: 0.25,
      passedCases: 0,
      failedCases: 1,
      caseResults: [{
        ...baselineCase,
        passed: false,
        score: 0.25,
        workflowRunId: "workflow_run_regressed",
        traceId: "trace_workflow_regressed",
        traceIds: ["trace_workflow_regressed"],
        output: {
          ...baselineCase.output,
          id: "workflow_run_regressed",
          traceId: "trace_workflow_regressed",
          status: "failed",
          endedAt: "2026-05-23T00:00:03.000Z",
          supersteps: 4,
          output: { error: "review failed" },
          steps: [
            ...baselineCase.output.steps,
            {
              nodeId: "review",
              kind: "agent",
              status: "failed",
              superstep: 3,
              startedAt: "2026-05-23T00:00:02.000Z",
              endedAt: "2026-05-23T00:00:03.000Z",
              input: "Echo: hello workflow",
              error: "review failed"
            }
          ]
        },
        judgeResults: baselineCase.judgeResults.map((judge, index) => index === 0
          ? {
              ...judge,
              passed: false,
              score: 0,
              reason: "Workflow status regressed."
            }
          : judge)
      }]
    };
    const candidate = await registry.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord,
      workflow,
      agents: [agent],
      result: regressedResult,
      label: "candidate"
    });

    const unchanged = compareWorkflowEvalRuns(baseline, baseline, { generatedAt: "2026-05-25T01:00:00.000Z" });
    expect(unchanged).toMatchObject({
      status: "unchanged",
      improvements: 0,
      regressions: 0,
      criticalRegressions: 0,
      changes: []
    });

    const jitteredResult: WorkflowEvalSuiteResult = {
      ...workflowResult,
      caseResults: [{
        ...baselineCase,
        workflowRunId: "workflow_run_jitter",
        traceId: "trace_workflow_jitter",
        traceIds: ["trace_workflow_jitter"],
        output: {
          ...baselineCase.output,
          id: "workflow_run_jitter",
          traceId: "trace_workflow_jitter",
          endedAt: "2026-05-23T00:00:01.005Z"
        }
      }]
    };
    const jittered = await registry.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord,
      workflow,
      agents: [agent],
      result: jitteredResult,
      label: "candidate-with-duration-jitter"
    });
    const toleratedJitter = compareWorkflowEvalRuns(baseline, jittered, {
      generatedAt: "2026-05-25T01:00:00.500Z"
    });
    expect(toleratedJitter).toMatchObject({
      status: "unchanged",
      changes: []
    });

    const comparison = compareWorkflowEvalRuns(baseline, candidate, { generatedAt: "2026-05-25T01:00:01.000Z" });
    expect(comparison).toMatchObject({
      baselineRecordId: baseline.id,
      candidateRecordId: candidate.id,
      status: "regressed",
      criticalRegressions: expect.any(Number)
    });
    expect(comparison.criticalRegressions).toBeGreaterThanOrEqual(3);
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "status.passed", direction: "regressed", severity: "critical" }),
      expect.objectContaining({ id: "failure.failedCases", direction: "regressed", severity: "critical", delta: 1 }),
      expect.objectContaining({ id: "failure.workflowFailures", direction: "regressed", severity: "critical", delta: 1 }),
      expect.objectContaining({ id: "judge.failedRequired", direction: "regressed", severity: "critical", delta: 1 }),
      expect.objectContaining({ id: "score.overall", direction: "regressed", severity: "warning", delta: -0.75 }),
      expect.objectContaining({ id: "duration.averageMs", direction: "regressed", severity: "warning", delta: 2000 }),
      expect.objectContaining({ id: "trajectory.maxSupersteps", direction: "regressed", severity: "warning", delta: 2 })
    ]));
    expect(summarizeWorkflowEvalRunComparison(comparison)).toMatchObject({
      id: comparison.id,
      status: "regressed",
      baselineRecordId: baseline.id,
      candidateRecordId: candidate.id,
      changes: expect.any(Array)
    });
  });

  it("versions simulation scenarios by fingerprint", async () => {
    const registry = new InMemoryEvalRegistry();

    const first = await registry.saveSimulationScenario({ scenario, tags: ["release"] });
    const duplicate = await registry.saveSimulationScenario({ scenario, tags: ["release"] });
    const changed = await registry.saveSimulationScenario({
      scenario: {
        ...scenario,
        turns: [
          ...scenario.turns,
          {
            id: "rollback",
            input: "What should happen if release evidence fails?"
          }
        ]
      },
      tags: ["release"]
    });

    expect(duplicate.id).toBe(first.id);
    expect(changed.version).toBe(2);
    expect(changed.previousVersionId).toBe(first.id);
    await expect(registry.latestSimulationScenario(scenario.id)).resolves.toMatchObject({ id: changed.id, version: 2 });
    await expect(registry.listSimulationScenarios({ tag: "release" })).resolves.toHaveLength(2);
  });

  it("versions app proof bundles by fingerprint and filters release history", async () => {
    const registry = new InMemoryEvalRegistry();

    const first = await registry.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof",
      tags: ["release"],
      authorId: "qa"
    });
    const duplicate = await registry.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof",
      tags: ["release"],
      authorId: "qa"
    });
    const changed = await registry.saveAppProofBundle({
      evidence: {
        ...proofEvidence,
        proof: {
          ...proofEvidence.proof,
          id: "proof_registry_v2",
          summary: {
            ...proofEvidence.proof.summary,
            requestedEvalSuites: 2
          }
        }
      },
      bundleId: "release-proof",
      tags: ["release", "proof"]
    });

    expect(duplicate.id).toBe(first.id);
    expect(first).toMatchObject({
      bundleId: "release-proof",
      version: 1,
      proofId: "proof_registry",
      artifactId: "app_proof_registry",
      passed: true,
      workflowEvalSuites: 1,
      agentId: agent.id,
      workflowId: workflow.id,
      releaseId: "release_registry"
    });
    expect(changed.version).toBe(2);
    expect(changed.previousVersionId).toBe(first.id);
    await expect(registry.latestAppProofBundle("release-proof")).resolves.toMatchObject({ id: changed.id, version: 2 });
    await expect(registry.listAppProofBundles({ tag: "release", agentId: agent.id })).resolves.toHaveLength(2);
    await expect(registry.listAppProofBundles({ releaseId: "release_registry", passed: true })).resolves.toHaveLength(2);
  });

  it("compares app proof bundle coverage, scores, identity, and critical regressions", async () => {
    const registry = new InMemoryEvalRegistry();

    const baseline = await registry.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof",
      agentId: "proof-agent",
      workflowId: "proof-workflow",
      releaseId: "release-baseline",
      tags: ["release"],
      authorId: "qa"
    });
    const duplicate = await registry.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof",
      tags: ["release"],
      authorId: "qa"
    });
    const regressedEvidence: OmegaAppProofReleaseEvidence = {
      ...proofEvidence,
      proof: {
        ...proofEvidence.proof,
        id: "proof_registry_regressed",
        passed: false,
        stoppedEarly: true,
        summary: {
          ...proofEvidence.proof.summary,
          evalCases: 0,
          passedEvalCases: 0,
          failedEvalCases: 1,
          workflowEvalCases: 0,
          passedWorkflowEvalCases: 0,
          failedWorkflowEvalCases: 1,
          simulations: 0,
          passedSimulations: 0,
          failedSimulations: 1,
          simulationTurns: 0,
          passedSimulationTurns: 0,
          failedSimulationTurns: 1
        },
        evalResults: [{
          ...proofEvidence.proof.evalResults[0]!,
          passed: false,
          score: 0.25,
          passedCases: 0,
          failedCases: 1
        }],
        workflowEvalResults: [{
          ...proofEvidence.proof.workflowEvalResults[0]!,
          passed: false,
          score: 0.15,
          passedCases: 0,
          failedCases: 1
        }],
        simulationResults: [{
          ...proofEvidence.proof.simulationResults[0]!,
          passed: false,
          score: 0.2,
          passedTurns: 0,
          failedTurns: 1
        }]
      },
      artifact: {
        ...proofEvidence.artifact,
        id: "app_proof_registry_regressed",
        fingerprint: "fnv1a64:proofregistryregressed"
      },
      evalResults: [{
        ...result,
        passed: false,
        score: 0.25,
        passedCases: 0,
        failedCases: 1
      }],
      workflowEvalResults: [{
        ...proofEvidence.workflowEvalResults[0]!,
        passed: false,
        score: 0.15,
        passedCases: 0,
        failedCases: 1
      }],
      simulationResults: [{
        ...simulationResult,
        passed: false,
        score: 0.2,
        passedTurns: 0,
        failedTurns: 1
      }]
    };
    const candidate = await registry.saveAppProofBundle({
      evidence: regressedEvidence,
      bundleId: "release-proof",
      agentId: "proof-agent",
      workflowId: "proof-workflow",
      releaseId: "release-candidate",
      tags: ["release", "proof"]
    });

    const unchanged = compareAppProofBundles(baseline, duplicate, { generatedAt: "2026-05-25T00:00:00.000Z" });
    expect(unchanged).toMatchObject({
      status: "unchanged",
      improvements: 0,
      regressions: 0,
      criticalRegressions: 0,
      changes: []
    });

    const comparison = compareAppProofBundles(baseline, candidate, { generatedAt: "2026-05-25T00:00:01.000Z" });
    expect(comparison).toMatchObject({
      baselineRecordId: baseline.id,
      candidateRecordId: candidate.id,
      baselineVersion: 1,
      candidateVersion: 2,
      status: "regressed",
      criticalRegressions: expect.any(Number)
    });
    expect(comparison.criticalRegressions).toBeGreaterThanOrEqual(4);
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "status.passed", direction: "regressed", severity: "critical" }),
      expect.objectContaining({ id: "status.stoppedEarly", direction: "regressed", severity: "warning" }),
      expect.objectContaining({ id: "coverage.evalCases", direction: "regressed", severity: "warning", delta: -1 }),
      expect.objectContaining({ id: "coverage.workflowEvalCases", direction: "regressed", severity: "warning", delta: -1 }),
      expect.objectContaining({ id: "failure.workflowEvalCases", direction: "regressed", severity: "critical", delta: 1 }),
      expect.objectContaining({ id: "score.workflowEvalAverage", direction: "regressed", severity: "warning", delta: -0.85 }),
      expect.objectContaining({ id: "failure.simulationTurns", direction: "regressed", severity: "critical", delta: 1 }),
      expect.objectContaining({ id: "identity.proofId", direction: "changed", severity: "info" })
    ]));
    expect(summarizeAppProofBundleComparison(comparison)).toMatchObject({
      id: comparison.id,
      status: "regressed",
      baselineRecordId: baseline.id,
      candidateRecordId: candidate.id,
      changes: expect.any(Array)
    });
  });

  it("builds app proof drift history alerts across bundle versions", async () => {
    const registry = new InMemoryEvalRegistry();
    const baseline = await registry.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof",
      tags: ["release"],
      authorId: "qa"
    });
    const regressedEvidence: OmegaAppProofReleaseEvidence = {
      ...proofEvidence,
      proof: {
        ...proofEvidence.proof,
        id: "proof_registry_drift",
        passed: false,
        stoppedEarly: true,
        summary: {
          ...proofEvidence.proof.summary,
          evalCases: 0,
          passedEvalCases: 0,
          failedEvalCases: 1,
          workflowEvalCases: 0,
          passedWorkflowEvalCases: 0,
          failedWorkflowEvalCases: 1,
          simulations: 0,
          passedSimulations: 0,
          failedSimulations: 1,
          simulationTurns: 0,
          passedSimulationTurns: 0,
          failedSimulationTurns: 1
        },
        evalResults: [{
          ...proofEvidence.proof.evalResults[0]!,
          passed: false,
          score: 0.4,
          passedCases: 0,
          failedCases: 1
        }],
        workflowEvalResults: [{
          ...proofEvidence.proof.workflowEvalResults[0]!,
          passed: false,
          score: 0.35,
          passedCases: 0,
          failedCases: 1
        }],
        simulationResults: [{
          ...proofEvidence.proof.simulationResults[0]!,
          passed: false,
          score: 0.3,
          passedTurns: 0,
          failedTurns: 1
        }]
      },
      artifact: {
        ...proofEvidence.artifact,
        id: "app_proof_registry_drift",
        fingerprint: "fnv1a64:proofregistrydrift"
      },
      evalResults: [{
        ...result,
        passed: false,
        score: 0.4,
        passedCases: 0,
        failedCases: 1
      }],
      workflowEvalResults: [{
        ...proofEvidence.workflowEvalResults[0]!,
        passed: false,
        score: 0.35,
        passedCases: 0,
        failedCases: 1
      }],
      simulationResults: [{
        ...simulationResult,
        passed: false,
        score: 0.3,
        passedTurns: 0,
        failedTurns: 1
      }]
    };
    const candidate = await registry.saveAppProofBundle({
      evidence: regressedEvidence,
      bundleId: "release-proof",
      tags: ["release", "proof"]
    });

    const history = createAppProofBundleDriftHistory(await registry.listAppProofBundles({ bundleId: "release-proof" }), {
      generatedAt: "2026-05-25T00:00:02.000Z",
      bundleId: "release-proof"
    });

    expect(history.entries).toHaveLength(2);
    expect(history.entries[1]).toMatchObject({
      recordId: candidate.id,
      comparison: expect.objectContaining({ baselineRecordId: baseline.id, status: "regressed" })
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "pass_regression", severity: "critical", candidateRecordId: candidate.id }),
      expect.objectContaining({ kind: "critical_regression", severity: "critical", candidateRecordId: candidate.id }),
      expect.objectContaining({ kind: "coverage_regression", severity: "warning", candidateRecordId: candidate.id }),
      expect.objectContaining({ kind: "score_regression", severity: "warning", candidateRecordId: candidate.id }),
      expect.objectContaining({ kind: "stopped_early", severity: "warning", candidateRecordId: candidate.id })
    ]));
    expect(summarizeAppProofBundleDriftHistory(history)).toMatchObject({
      id: history.id,
      entries: 2,
      alerts: history.alerts.length,
      summary: expect.objectContaining({
        compared: 1,
        passRegressions: 1,
        scoreRegressions: 1
      })
    });

    const deliveryPlan = createAppProofBundleDriftAlertDeliveryPlan(history, {
      generatedAt: "2026-05-25T00:00:03.000Z",
      cadence: "hourly",
      sinks: [
        { id: "console", kind: "console", minSeverity: "warning", agentIds: ["eval-registry-agent"] },
        { id: "ops-webhook", kind: "webhook", target: "https://ops.example/proofs", minSeverity: "critical" }
      ]
    });

    expect(deliveryPlan.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sinkId: "ops-webhook",
        sinkKind: "webhook",
        alertKind: "pass_regression",
        severity: "critical",
        bundleId: "release-proof",
        candidateRecordId: candidate.id,
        agentId: "eval-registry-agent",
        cadence: "hourly"
      }),
      expect.objectContaining({
        sinkId: "console",
        alertKind: "coverage_regression",
        severity: "warning",
        candidateRecordId: candidate.id
      })
    ]));
    expect(deliveryPlan.suppressions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sinkId: "ops-webhook", reason: "below_min_severity" })
    ]));
    expect(summarizeAppProofBundleDriftAlertDeliveryPlan(deliveryPlan)).toMatchObject({
      deliveries: deliveryPlan.deliveries.length,
      summary: expect.objectContaining({
        passRegressionDeliveries: expect.any(Number),
        criticalDeliveries: expect.any(Number)
      })
    });
    expect(formatAppProofBundleDriftAlertDeliveryPlan(deliveryPlan)).toContain("Omega app proof drift alert delivery plan");

    const dispatch = await dispatchAppProofBundleDriftAlertDeliveryPlan(deliveryPlan, {
      dispatchedAt: "2026-05-25T00:00:04.000Z"
    });

    expect(dispatch.dryRun).toBe(true);
    expect(dispatch.records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sinkKind: "webhook",
        status: "dry_run",
        bundleId: "release-proof",
        candidateRecordId: candidate.id
      })
    ]));
    expect(summarizeAppProofBundleDriftAlertDispatchResult(dispatch)).toMatchObject({
      records: dispatch.records.length,
      summary: expect.objectContaining({ dryRun: dispatch.records.length, bundles: 1 })
    });
    expect(formatAppProofBundleDriftAlertDispatchResult(dispatch)).toContain("Omega app proof drift alert dispatch");
  });

  it("persists suite and run records to disk", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-evals-"));
    const filePath = path.join(dir, "evals.json");
    const registry = new FileEvalRegistry(filePath);
    const suiteRecord = await registry.saveSuite({ suite, authorId: "qa" });
    const runRecord = await registry.recordRun({ suite, suiteRecord, agent, result });
    const workflowSuiteRecord = await registry.saveWorkflowSuite({ suite: workflowSuite, authorId: "workflow-qa" });
    const workflowRunRecord = await registry.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord: workflowSuiteRecord,
      workflow,
      agents: [agent],
      result: workflowResult
    });
    const scenarioRecord = await registry.saveSimulationScenario({ scenario, authorId: "simulation-qa" });
    const proofRecord = await registry.saveAppProofBundle({ evidence: proofEvidence, bundleId: "release-proof", authorId: "proof-qa" });

    const reloaded = new FileEvalRegistry(filePath);
    await expect(reloaded.getSuite(suiteRecord.id)).resolves.toMatchObject({ id: suiteRecord.id, authorId: "qa" });
    await expect(reloaded.getRun(runRecord.id)).resolves.toMatchObject({ id: runRecord.id, suiteRecordId: suiteRecord.id });
    await expect(reloaded.getWorkflowSuite(workflowSuiteRecord.id)).resolves.toMatchObject({ id: workflowSuiteRecord.id, authorId: "workflow-qa" });
    await expect(reloaded.getWorkflowRun(workflowRunRecord.id)).resolves.toMatchObject({
      id: workflowRunRecord.id,
      suiteRecordId: workflowSuiteRecord.id,
      workflowId: workflow.id
    });
    await expect(reloaded.getSimulationScenario(scenarioRecord.id)).resolves.toMatchObject({
      id: scenarioRecord.id,
      authorId: "simulation-qa",
      scenarioId: scenario.id
    });
    await expect(reloaded.getAppProofBundle(proofRecord.id)).resolves.toMatchObject({
      id: proofRecord.id,
      authorId: "proof-qa",
      bundleId: "release-proof",
      proofId: "proof_registry",
      workflowEvalSuites: 1,
      evidence: expect.objectContaining({
        workflowEvalResults: [expect.objectContaining({ id: "team-smoke", workflowId: "registry-team" })],
        proof: expect.objectContaining({
          workflowEvalResults: [expect.objectContaining({ id: "team-smoke", workflowId: "registry-team" })]
        })
      })
    });

    const payload = JSON.parse(await readFile(filePath, "utf8")) as {
      version: number;
      suites: unknown[];
      runs: unknown[];
      workflowSuites: unknown[];
      workflowRuns: unknown[];
      simulationScenarios: unknown[];
      appProofBundles: unknown[];
    };
    expect(payload.version).toBe(2);
    expect(payload.suites).toHaveLength(1);
    expect(payload.runs).toHaveLength(1);
    expect(payload.workflowSuites).toHaveLength(1);
    expect(payload.workflowRuns).toHaveLength(1);
    expect(payload.simulationScenarios).toHaveLength(1);
    expect(payload.appProofBundles).toHaveLength(1);
  });

  // cap:490: each instance read the file once and rewrote it whole with no lock, so a second registry
  // on the same file overwrote the first one's records, and concurrent saves numbered versions alike.
  it("keeps every record when two registries on one file write in turn and at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-05T12:00:00.000Z"));
    try {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-evals-two-writers-"));
      const filePath = path.join(dir, "evals.json");
      const first = new FileEvalRegistry(filePath);
      const second = new FileEvalRegistry(filePath);
      await second.listRuns(); // the second registry has read the (empty) file before the first writes
      const runA = await first.recordRun({ suite, agent, result });
      // Distinct runs have distinct traces, even when their registry writes share a millisecond.
      const secondResult: EvalSuiteResult = {
        ...result,
        caseResults: result.caseResults.map((caseResult) => ({
          ...caseResult,
          runId: "run_2",
          traceId: "trace_2",
          output: {
            ...caseResult.output,
            id: "run_2",
            traceId: "trace_2"
          },
          traceEvents: caseResult.traceEvents.map((event) => ({
            ...event,
            id: "event_2",
            runId: "run_2",
            traceId: "trace_2"
          }))
        }))
      };
      const runB = await second.recordRun({ suite, agent, result: secondResult });
      expect(runA.createdAt).toBe(runB.createdAt);
      expect(runA.id).not.toBe(runB.id);
      await expect(first.getRun(runB.id)).resolves.toMatchObject({ id: runB.id });
      expect((await new FileEvalRegistry(filePath).listRuns()).map((run) => run.id).sort()).toEqual([runA.id, runB.id].sort());

      const [left, right] = await Promise.all([
        first.saveSuite({ suite, authorId: "left" }),
        second.saveSuite({ suite: { ...suite, cases: [...suite.cases, { id: "bye", input: "bye" }] }, authorId: "right" })
      ]);
      const suites = await new FileEvalRegistry(filePath).listSuites();
      expect(suites.map((record) => record.id).sort()).toEqual([left.id, right.id].sort());
      expect(new Set(suites.map((record) => record.version)).size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("normalizes legacy app proof bundle records from disk without dropping them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-evals-legacy-proof-"));
    const filePath = path.join(dir, "evals.json");
    const registry = new FileEvalRegistry(filePath);
    const proofRecord = await registry.saveAppProofBundle({ evidence: proofEvidence, bundleId: "legacy-proof", authorId: "proof-qa" });
    const payload = JSON.parse(await readFile(filePath, "utf8")) as {
      appProofBundles: Record<string, unknown>[];
    };
    const legacyBundle = payload.appProofBundles[0]!;
    delete legacyBundle.workflowEvalSuites;
    const legacyEvidence = legacyBundle.evidence as Record<string, unknown>;
    delete legacyEvidence.workflowEvalResults;
    const legacyProof = legacyEvidence.proof as Record<string, unknown>;
    delete legacyProof.workflowEvalResults;
    const legacySummary = legacyProof.summary as Record<string, unknown>;
    delete legacySummary.requestedWorkflowEvalSuites;
    delete legacySummary.workflowEvalSuites;
    delete legacySummary.passedWorkflowEvalSuites;
    delete legacySummary.failedWorkflowEvalSuites;
    delete legacySummary.workflowEvalCases;
    delete legacySummary.passedWorkflowEvalCases;
    delete legacySummary.failedWorkflowEvalCases;
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

    const reloaded = new FileEvalRegistry(filePath);
    await expect(reloaded.getAppProofBundle(proofRecord.id)).resolves.toMatchObject({
      id: proofRecord.id,
      bundleId: "legacy-proof",
      workflowEvalSuites: 0,
      evidence: expect.objectContaining({
        workflowEvalResults: [],
        proof: expect.objectContaining({ workflowEvalResults: [] })
      })
    });

    await reloaded.saveAppProofBundle({
      evidence: {
        ...proofEvidence,
        proof: { ...proofEvidence.proof, id: "proof_registry_legacy_next" }
      },
      bundleId: "legacy-proof"
    });
    const flushed = JSON.parse(await readFile(filePath, "utf8")) as {
      appProofBundles: unknown[];
    };
    expect(flushed.appProofBundles).toHaveLength(2);
  });
});
