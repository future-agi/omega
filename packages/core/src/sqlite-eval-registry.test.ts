import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SqliteEvalRegistry,
  type AgentSpec,
  type AgentWorkflow,
  type EvalSuite,
  type EvalSuiteResult,
  type OmegaAppProofReleaseEvidence,
  type SimulationResult,
  type SimulationScenario,
  type WorkflowEvalSuite,
  type WorkflowEvalSuiteResult
} from "./index.js";

const agent: AgentSpec = {
  id: "sqlite-eval-agent",
  name: "SQLite Eval Agent",
  instructions: "Answer deterministically.",
  model: "echo",
  version: "1.0.0"
};

const suite: EvalSuite = {
  id: "sqlite-support-smoke",
  name: "SQLite support smoke",
  judges: [{ kind: "output.contains", params: { text: "Echo:" } }],
  cases: [{ id: "hello", input: "hello" }]
};

const result: EvalSuiteResult = {
  id: suite.id,
  name: suite.name,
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
      runId: "run_sqlite_eval_1",
      traceId: "trace_sqlite_eval_1",
      output: {
        id: "run_sqlite_eval_1",
        traceId: "trace_sqlite_eval_1",
        content: "Echo: hello",
        toolResults: []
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
          reason: "Output contained expected text."
        }
      ],
      traceEvents: [
        {
          id: "event_sqlite_eval_1",
          traceId: "trace_sqlite_eval_1",
          runId: "run_sqlite_eval_1",
          timestamp: "2026-06-05T00:00:00.000Z",
          kind: "run.started",
          data: {}
        }
      ]
    }
  ]
};

const workflow: AgentWorkflow = {
  id: "sqlite-registry-team",
  name: "SQLite Registry Team",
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
  id: "sqlite-team-smoke",
  name: "SQLite team smoke",
  judges: [
    { kind: "workflow.status", params: { status: "succeeded" } },
    { kind: "workflow.agent.called", params: { id: agent.id } }
  ],
  cases: [{ id: "workflow-hello", input: "hello workflow" }]
};

const workflowResult: WorkflowEvalSuiteResult = {
  id: workflowSuite.id,
  name: workflowSuite.name,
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
      workflowRunId: "workflow_run_sqlite_1",
      traceId: "trace_sqlite_workflow_1",
      traceIds: ["trace_sqlite_workflow_1", "trace_sqlite_agent_1"],
      output: {
        id: "workflow_run_sqlite_1",
        workflowId: workflow.id,
        traceId: "trace_sqlite_workflow_1",
        status: "succeeded",
        startedAt: "2026-06-05T00:00:00.000Z",
        endedAt: "2026-06-05T00:00:01.000Z",
        supersteps: 2,
        output: "Echo: hello workflow",
        steps: [
          {
            nodeId: "input",
            kind: "input",
            status: "succeeded",
            superstep: 0,
            startedAt: "2026-06-05T00:00:00.000Z",
            endedAt: "2026-06-05T00:00:00.100Z",
            input: "hello workflow",
            output: "hello workflow"
          },
          {
            nodeId: "draft",
            kind: "agent",
            status: "succeeded",
            superstep: 1,
            startedAt: "2026-06-05T00:00:00.100Z",
            endedAt: "2026-06-05T00:00:00.900Z",
            input: "hello workflow",
            output: "Echo: hello workflow",
            runtimeRunId: "run_sqlite_agent_1",
            runtimeTraceId: "trace_sqlite_agent_1"
          },
          {
            nodeId: "final",
            kind: "output",
            status: "succeeded",
            superstep: 2,
            startedAt: "2026-06-05T00:00:00.900Z",
            endedAt: "2026-06-05T00:00:01.000Z",
            input: "Echo: hello workflow",
            output: "Echo: hello workflow"
          }
        ],
        checkpoints: []
      },
      tags: [],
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
          reason: "Workflow called the expected agent."
        }
      ],
      traceEvents: [
        {
          id: "event_sqlite_workflow_1",
          traceId: "trace_sqlite_workflow_1",
          runId: "workflow_run_sqlite_1",
          timestamp: "2026-06-05T00:00:00.000Z",
          kind: "workflow.started",
          data: {}
        }
      ]
    }
  ]
};

const scenario: SimulationScenario = {
  id: "sqlite-release-rehearsal",
  name: "SQLite release rehearsal",
  persona: {
    id: "sqlite-release-reviewer",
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

const simulationResult: SimulationResult = {
  id: scenario.id,
  name: scenario.name,
  passed: true,
  score: 1,
  sessionId: "simulation-session-sqlite-1",
  passedTurns: 1,
  failedTurns: 0,
  turnResults: [
    {
      id: "readiness",
      input: "Show release readiness evidence.",
      passed: true,
      score: 1,
      runId: "sim_run_sqlite_1",
      traceId: "sim_trace_sqlite_1",
      output: {
        id: "sim_run_sqlite_1",
        traceId: "sim_trace_sqlite_1",
        content: "Echo: release readiness",
        toolResults: []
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
          id: "sim_event_sqlite_1",
          traceId: "sim_trace_sqlite_1",
          runId: "sim_run_sqlite_1",
          timestamp: "2026-06-05T00:00:00.000Z",
          kind: "run.started",
          data: {}
        }
      ]
    }
  ]
};

const proofEvidence: OmegaAppProofReleaseEvidence = {
  proof: {
    id: "proof_sqlite_registry",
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
      runIds: ["run_sqlite_eval_1"],
      traceIds: ["trace_sqlite_eval_1"]
    }],
    workflowEvalResults: [{
      id: workflowResult.id,
      name: workflowResult.name,
      workflowId: workflow.id,
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      workflowRunIds: ["workflow_run_sqlite_1"],
      traceIds: ["trace_sqlite_workflow_1"]
    }],
    simulationResults: [{
      id: simulationResult.id,
      passed: true,
      score: 1,
      sessionId: "simulation-session-sqlite-1",
      passedTurns: 1,
      failedTurns: 0,
      runIds: ["sim_run_sqlite_1"],
      traceIds: ["sim_trace_sqlite_1"]
    }],
    metadata: {
      agentId: agent.id,
      workflowId: workflow.id,
      releaseId: "release_sqlite_registry"
    }
  },
  artifact: {
    id: "app_proof_sqlite_registry",
    kind: "custom",
    uri: "omega://app-proofs/proof_sqlite_registry.json",
    fingerprint: "fnv1a64:proofsqliteregistry",
    metadata: { proofKind: "app" }
  },
  evalResults: [result],
  workflowEvalResults: [workflowResult],
  simulationResults: [simulationResult]
};

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-evals-"));
  return path.join(dir, "evals.db");
}

describe("SqliteEvalRegistry", () => {
  const opened: SqliteEvalRegistry[] = [];
  const track = (store: SqliteEvalRegistry) => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("persists all eval record families and shared filter semantics", async () => {
    const store = track(await SqliteEvalRegistry.open(await tempDbPath()));
    const suiteRecord = await store.saveSuite({ suite, authorId: "qa", tags: ["agent"] });
    const duplicateSuite = await store.saveSuite({ suite, authorId: "qa", tags: ["agent"] });
    const runRecord = await store.recordRun({ suite, suiteRecord, agent, result });
    const workflowSuiteRecord = await store.saveWorkflowSuite({ suite: workflowSuite, authorId: "workflow-qa", tags: ["team"] });
    const workflowRunRecord = await store.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord: workflowSuiteRecord,
      workflow,
      agents: [agent],
      result: workflowResult
    });
    const scenarioRecord = await store.saveSimulationScenario({ scenario, authorId: "simulation-qa", tags: ["simulation"] });
    const proofRecord = await store.saveAppProofBundle({
      evidence: proofEvidence,
      bundleId: "release-proof-sqlite",
      authorId: "proof-qa",
      tags: ["release"],
      metadata: { releaseId: "release_sqlite_registry" }
    });

    expect(duplicateSuite.id).toBe(suiteRecord.id);
    expect(duplicateSuite.version).toBe(1);
    await expect(store.latestSuite(suite.id)).resolves.toMatchObject({ id: suiteRecord.id });
    await expect(store.listSuites({ tag: "agent" })).resolves.toHaveLength(1);
    await expect(store.getRun(runRecord.id)).resolves.toMatchObject({ suiteRecordId: suiteRecord.id, agentId: agent.id });
    await expect(store.listRuns({ agentId: agent.id, passed: true })).resolves.toHaveLength(1);
    await expect(store.latestWorkflowSuite(workflowSuite.id)).resolves.toMatchObject({ id: workflowSuiteRecord.id });
    await expect(store.getWorkflowRun(workflowRunRecord.id)).resolves.toMatchObject({ workflowId: workflow.id });
    await expect(store.latestSimulationScenario(scenario.id)).resolves.toMatchObject({ id: scenarioRecord.id });
    await expect(store.listSimulationScenarios({ tag: "simulation" })).resolves.toHaveLength(1);
    await expect(store.latestAppProofBundle("release-proof-sqlite")).resolves.toMatchObject({ id: proofRecord.id });
    await expect(store.listAppProofBundles({ releaseId: "release_sqlite_registry", tag: "release", passed: true })).resolves.toHaveLength(1);
  });

  it("survives a simulated restart on the same database file", async () => {
    const dbPath = await tempDbPath();
    const writer = track(await SqliteEvalRegistry.open(dbPath));
    const suiteRecord = await writer.saveSuite({ suite, authorId: "qa", tags: ["agent"] });
    const runRecord = await writer.recordRun({ suite, suiteRecord, agent, result });
    const workflowSuiteRecord = await writer.saveWorkflowSuite({ suite: workflowSuite, authorId: "workflow-qa" });
    const workflowRunRecord = await writer.recordWorkflowRun({
      suite: workflowSuite,
      suiteRecord: workflowSuiteRecord,
      workflow,
      agents: [agent],
      result: workflowResult
    });
    const scenarioRecord = await writer.saveSimulationScenario({ scenario, authorId: "simulation-qa" });
    const proofRecord = await writer.saveAppProofBundle({ evidence: proofEvidence, bundleId: "restart-proof-sqlite" });
    writer.close();
    opened.pop();

    const reader = track(await SqliteEvalRegistry.open(dbPath));
    await expect(reader.getSuite(suiteRecord.id)).resolves.toMatchObject({ id: suiteRecord.id, authorId: "qa" });
    await expect(reader.getRun(runRecord.id)).resolves.toMatchObject({ id: runRecord.id, suiteRecordId: suiteRecord.id });
    await expect(reader.getWorkflowSuite(workflowSuiteRecord.id)).resolves.toMatchObject({ id: workflowSuiteRecord.id });
    await expect(reader.getWorkflowRun(workflowRunRecord.id)).resolves.toMatchObject({ id: workflowRunRecord.id, workflowId: workflow.id });
    await expect(reader.getSimulationScenario(scenarioRecord.id)).resolves.toMatchObject({ id: scenarioRecord.id, scenarioId: scenario.id });
    await expect(reader.getAppProofBundle(proofRecord.id)).resolves.toMatchObject({
      id: proofRecord.id,
      bundleId: "restart-proof-sqlite",
      workflowEvalSuites: 1
    });
    await expect(reader.listRuns({ suiteRecordId: suiteRecord.id })).resolves.toHaveLength(1);
    await expect(reader.listWorkflowRuns({ workflowId: workflow.id })).resolves.toHaveLength(1);
  });
});
