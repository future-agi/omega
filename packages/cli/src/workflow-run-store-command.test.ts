import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteWorkflowRunStore,
  agentWorkflowStreamEventToJson,
  type AgentWorkflow
} from "@omega/core";
import {
  isWorkflowRunStoreSubcommand,
  workflowRunStoreCommand
} from "./workflow-run-store-command.js";

const workflow: AgentWorkflow = {
  id: "cli-run-store-workflow",
  name: "CLI Run Store Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agent: { id: "inline", name: "Inline", instructions: "Echo.", model: "echo" } } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

const approvalWorkflow: AgentWorkflow = {
  id: "cli-run-store-approval-workflow",
  name: "CLI Run Store Approval Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "approval", kind: "approval", label: "Release approval", config: { approvalId: "release", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval" },
    { id: "approval-final", source: "approval", target: "final" }
  ]
};

const expiringWorkflow: AgentWorkflow = {
  id: "cli-run-store-expiring-workflow",
  name: "CLI Run Store Expiring Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "approval", kind: "approval", config: { approvalId: "release", reason: "Approve release.", expiresAfterMs: 5, onExpire: "fail" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval" },
    { id: "approval-final", source: "approval", target: "final" }
  ]
};

describe("workflow run-store CLI command", () => {
  it("shows a run whose approval deadline passed as expired in list and get, without resuming it", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-run-store-expiry-"));
    try {
      const storePath = path.join(tmp, "workflow-runs.json");
      const store = new FileWorkflowRunStore(storePath);
      const run = await new AgentWorkflowRunner({ runtime: runtime() }).run(expiringWorkflow, { input: "x" });
      await store.save({ workflow: expiringWorkflow, input: { input: "x" }, run });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const listed = await runWorkflowRunStoreCommandJson("list", ["--run-store", storePath, "--json"]);
      expect(listed.runs).toHaveLength(1);
      expect(listed.runs[0]).toMatchObject({ id: run.id, status: "waiting", expiry: { status: "expired" }, steps: run.steps.length });
      const got = await runWorkflowRunStoreCommandJson("get", [run.id, "--run-store", storePath, "--json"]);
      expect(got.record.expiry).toMatchObject({ status: "expired" });
      expect(got.record.checkpoints).toBe(run.checkpoints.length);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("shows a run whose approval deadline passed as expired in list and get with a SQLite run store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-run-store-expiry-sqlite-"));
    try {
      const storePath = path.join(tmp, "workflow-runs.sqlite");
      const store = await SqliteWorkflowRunStore.open(storePath);
      const run = await new AgentWorkflowRunner({ runtime: runtime() }).run(expiringWorkflow, { input: "x" });
      try {
        await store.save({ workflow: expiringWorkflow, input: { input: "x" }, run });
      } finally {
        store.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      const listed = await runWorkflowRunStoreCommandJson("list", ["--run-store", storePath, "--json"]);
      expect(listed.runs).toHaveLength(1);
      expect(listed.runs[0]).toMatchObject({ id: run.id, status: "waiting", expiry: { status: "expired" }, steps: run.steps.length });
      const got = await runWorkflowRunStoreCommandJson("get", [run.id, "--run-store", storePath, "--json"]);
      expect(got.record.expiry).toMatchObject({ status: "expired" });
      expect(got.record.checkpoints).toBe(run.checkpoints.length);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lists runs, filters by status, returns approval queues, and emits run evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-run-store-command-"));
    try {
      const seeded = await seedRunStore(path.join(tmp, "workflow-runs.json"));

      expect(isWorkflowRunStoreSubcommand("list")).toBe(true);
      expect(isWorkflowRunStoreSubcommand("run")).toBe(false);

      const listed = await runWorkflowRunStoreCommandJson("list", [
        "--run-store",
        seeded.storePath,
        "--json"
      ]);
      expect(listed).toMatchObject({
        path: seeded.storePath,
        runs: expect.arrayContaining([
          expect.objectContaining({ id: seeded.succeededRunId, status: "succeeded", workflowId: workflow.id }),
          expect.objectContaining({ id: seeded.waitingRunId, status: "waiting", workflowId: approvalWorkflow.id })
        ])
      });
      expect(listed.runs).toHaveLength(2);

      const waiting = await runWorkflowRunStoreCommandJson("list", [
        "--run-store",
        seeded.storePath,
        "--status",
        "waiting",
        "--json"
      ]);
      expect(waiting.runs.map((run: { id: string }) => run.id)).toEqual([seeded.waitingRunId]);

      const approvals = await runWorkflowRunStoreCommandJson("approvals", [
        "--run-store",
        seeded.storePath,
        "--json"
      ]);
      expect(approvals).toMatchObject({
        path: seeded.storePath,
        approvals: [
          expect.objectContaining({
            runId: seeded.waitingRunId,
            workflowId: approvalWorkflow.id,
            nodeId: "approval",
            approvalId: "release",
            reason: "Approve release."
          })
        ]
      });

      const got = await runWorkflowRunStoreCommandJson("get", [
        seeded.succeededRunId,
        "--run-store",
        seeded.storePath,
        "--json"
      ]);
      expect(got).toMatchObject({
        path: seeded.storePath,
        record: {
          id: seeded.succeededRunId,
          workflowId: workflow.id,
          status: "succeeded",
          workflow: expect.objectContaining({ id: workflow.id }),
          input: { input: "cli evidence" },
          run: {
            output: "Echo: cli evidence",
            steps: expect.arrayContaining([expect.objectContaining({ nodeId: "agent", status: "succeeded" })])
          }
        }
      });
      expect(got.record.streamEvents).toHaveLength(seeded.succeededStreamEvents);

      const evidence = await runWorkflowRunStoreCommandJson("evidence", [
        seeded.succeededRunId,
        "--run-store",
        seeded.storePath,
        "--json"
      ]);
      expect(evidence).toMatchObject({
        path: seeded.storePath,
        evidence: {
          id: seeded.succeededRunId,
          workflowId: workflow.id,
          status: "succeeded",
          output: "Echo: cli evidence",
          steps: expect.arrayContaining([
            expect.objectContaining({ nodeId: "agent", status: "succeeded", input: "cli evidence" })
          ])
        }
      });
      expect(evidence.evidence.streamEvents).toHaveLength(seeded.succeededStreamEvents);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("evidence lists a workflow step's child run and counts the child's agent runs", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-run-store-command-child-"));
    try {
      const storePath = path.join(tmp, "workflow-runs.json");
      const parent: AgentWorkflow = {
        id: "cli-parent-workflow",
        name: "CLI Parent Workflow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "agent", kind: "agent", config: { agent: { id: "inline", name: "Inline", instructions: "Echo.", model: "echo" } } },
          { id: "child", kind: "workflow", config: { workflow: workflow as unknown as Record<string, never> } },
          { id: "final", kind: "output", config: { inputFrom: "nodes.child" } }
        ],
        edges: [
          { id: "input-agent", source: "input", target: "agent" },
          { id: "agent-child", source: "agent", target: "child" },
          { id: "child-final", source: "child", target: "final" }
        ]
      };
      const input = { input: "nested evidence" };
      const run = await new AgentWorkflowRunner({ runtime: runtime() }).run(parent, input);
      await new FileWorkflowRunStore(storePath).save({ workflow: parent, input, run });
      const childRun = run.steps.find((step) => step.nodeId === "child")?.childRuns?.[0];
      expect(childRun).toBeDefined();

      const json = await runWorkflowRunStoreCommandJson("evidence", [run.id, "--run-store", storePath, "--json"]);
      expect(json.evidence.agentRuns).toBe(2);
      expect(json.evidence.steps.find((step: { nodeId: string }) => step.nodeId === "child").childRuns).toEqual([
        { workflowId: workflow.id, runId: childRun!.runId, traceId: childRun!.traceId, status: "succeeded", agentRuns: 1 }
      ]);

      const { output, restore } = captureStdout();
      try {
        await expect(workflowRunStoreCommand("evidence", [run.id, "--run-store", storePath])).resolves.toBe(0);
      } finally {
        restore();
      }
      expect(output()).toContain("Agent runs: 2 (child workflows included)");
      expect(output()).toContain(`  child ${workflow.id} run=${childRun!.runId} succeeded agentRuns=1`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns not-found JSON for missing run lookups", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-run-store-command-missing-"));
    try {
      const storePath = path.join(tmp, "workflow-runs.json");
      await seedRunStore(storePath);

      const missingGet = await runWorkflowRunStoreCommandJson("get", [
        "missing-run",
        "--run-store",
        storePath,
        "--json"
      ], 1);
      expect(missingGet).toEqual({ path: storePath, id: "missing-run", found: false });

      const missingEvidence = await runWorkflowRunStoreCommandJson("evidence", [
        "missing-run",
        "--run-store",
        storePath,
        "--json"
      ], 1);
      expect(missingEvidence).toEqual({ path: storePath, id: "missing-run", found: false });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function seedRunStore(storePath: string): Promise<{
  readonly storePath: string;
  readonly succeededRunId: string;
  readonly waitingRunId: string;
  readonly succeededStreamEvents: number;
}> {
  const store = new FileWorkflowRunStore(storePath);
  const succeededInput = { input: "cli evidence" };
  const succeededStreamEvents: ReturnType<typeof agentWorkflowStreamEventToJson>[] = [];
  const succeededRun = await new AgentWorkflowRunner({
    runtime: runtime(),
    onEvent: (event) => {
      succeededStreamEvents.push(agentWorkflowStreamEventToJson(event));
    }
  }).run(workflow, succeededInput);
  await store.save({
    workflow,
    input: succeededInput,
    run: succeededRun,
    streamEvents: succeededStreamEvents
  });

  const waitingInput = { input: "approval evidence" };
  const waitingRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(approvalWorkflow, waitingInput);
  await store.save({
    workflow: approvalWorkflow,
    input: waitingInput,
    run: waitingRun
  });

  return {
    storePath,
    succeededRunId: succeededRun.id,
    waitingRunId: waitingRun.id,
    succeededStreamEvents: succeededStreamEvents.length
  };
}

function runtime(): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider())
  });
}

async function runWorkflowRunStoreCommandJson(command: string, args: string[], expectedCode = 0): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(workflowRunStoreCommand(command, args)).resolves.toBe(expectedCode);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}
