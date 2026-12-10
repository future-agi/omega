import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  SqliteWorkflowRunStore,
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  agentWorkflowStreamEventToJson,
  continueWorkflowRunRecord,
  workflowApprovalQueue,
  workflowApprovalRequest,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunEvidence,
  workflowRunApprovalRequests,
  summarizeWorkflowRunRecord,
  type AgentWorkflow
} from "./index.js";
import { readStoreJson } from "../../../scripts/lib/store-text.mjs";

const workflow: AgentWorkflow = {
  id: "persisted-workflow",
  name: "Persisted Workflow",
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
  id: "approval-workflow",
  name: "Approval Workflow",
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

const entryFailWorkflow: AgentWorkflow = {
  id: "entry-fail-workflow",
  name: "Entry Fail Workflow",
  entryNodeIds: ["call"],
  nodes: [
    { id: "call", kind: "tool", config: { tool: "does_not_exist" } },
    { id: "final", kind: "output" }
  ],
  edges: [{ id: "call-final", source: "call", target: "final" }]
};

function runtime(): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider())
  });
}

describe("WorkflowRunStore", () => {
  for (const kind of ["memory", "file", "sqlite"] as const) {
    it(`drops the run signal and durably resumes a waiting run (${kind})`, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-signal-resume-"));
      const store = kind === "memory" ? new InMemoryWorkflowRunStore()
        : kind === "file" ? new FileWorkflowRunStore(path.join(dir, "runs.json"))
        : await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite"));
      try {
        const runner = new AgentWorkflowRunner({ runtime: runtime() });
        const input = { input: "release", signal: new AbortController().signal };
        const parked = await runner.run(approvalWorkflow, input);
        await store.save({ workflow: approvalWorkflow, input, run: parked });
        const record = (await store.get(parked.id))!;
        // Check resume itself before the shape assertion: a JSON-serialized signal used to crash it.
        const resumed = await runner.resume(record.workflow, {
          ...record.input, metadata: { workflowApprovals: { release: true } }
        }, { checkpoint: record.run.checkpoints.at(-1)!, previousSteps: record.run.steps });
        expect(resumed.status).toBe("succeeded");
        expect(record.input).not.toHaveProperty("signal");
      } finally {
        if (store instanceof SqliteWorkflowRunStore) store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it("persists workflow runs with checkpoints in memory", async () => {
    const runInput = { input: "remember this" };
    const streamEvents: ReturnType<typeof agentWorkflowStreamEventToJson>[] = [];
    const run = await new AgentWorkflowRunner({
      runtime: runtime(),
      onEvent: (event) => {
        streamEvents.push(agentWorkflowStreamEventToJson(event));
      }
    }).run(workflow, runInput);
    const store = new InMemoryWorkflowRunStore();

    const saved = await store.save({ workflow, input: runInput, run, streamEvents, metadata: { source: "test" } });
    const fetched = await store.get(run.id);
    const listed = await store.list("succeeded");

    expect(saved.run.checkpoints.at(-1)?.phase).toBe("finished");
    expect(saved.streamEvents.map((event) => event.kind)).toContain("workflow.finished");
    expect(fetched?.run.checkpoints).toHaveLength(4);
    expect(listed.map((record) => record.id)).toEqual([run.id]);
    expect(summarizeWorkflowRunRecord(saved).checkpoints).toBe(4);
    expect(summarizeWorkflowRunRecord(saved).streamEvents).toBe(streamEvents.length);

    const evidence = workflowRunEvidence(saved);
    const agentEvidence = evidence.steps.find((step) => step.nodeId === "agent");
    expect(evidence.output).toBe("Echo: remember this");
    expect(evidence.streamEvents).toHaveLength(streamEvents.length);
    expect(agentEvidence).toMatchObject({
      runId: run.id,
      workflowId: workflow.id,
      kind: "agent",
      status: "succeeded",
      input: "remember this"
    });
    expect(agentEvidence?.output).toMatchObject({ content: "Echo: remember this" });
    expect(agentEvidence?.checkpointIds.length).toBeGreaterThan(0);
  });

  it("persists workflow runs to disk", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-workflow-runs-"));
    try {
      const storePath = path.join(dir, "workflow-runs.json");
      const runInput = { input: "disk evidence" };
      const streamEvents: ReturnType<typeof agentWorkflowStreamEventToJson>[] = [];
      const run = await new AgentWorkflowRunner({
        runtime: runtime(),
        onEvent: (event) => {
          streamEvents.push(agentWorkflowStreamEventToJson(event));
        }
      }).run(workflow, runInput);
      await new FileWorkflowRunStore(storePath).save({ workflow, input: runInput, run, streamEvents });

      const loaded = await new FileWorkflowRunStore(storePath).get(run.id);
      const raw = await readStoreJson(storePath) as unknown[];

      expect(loaded?.run.output).toBe("Echo: disk evidence");
      expect(loaded?.streamEvents).toHaveLength(streamEvents.length);
      expect(loaded?.run.checkpoints.at(-1)?.completedNodeIds).toEqual(["input", "agent", "final"]);
      expect((raw[0] as { streamEvents?: unknown[] }).streamEvents).toHaveLength(streamEvents.length);
      expect(raw).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps every record when eight processes save to one file store at once", async () => {
    // Eight OS processes (the store's real cross-process path, via tsx against this source) each
    // open the store, read it (holding the empty snapshot a long-lived process would hold), wait at
    // a gate file, then all save one run at once. A writer that merges into a stale snapshot, or
    // reads and writes without a lock, drops the other processes' records.
    const writers = 8;
    const dir = await mkdtemp(path.join(tmpdir(), "omega-workflow-runs-race-"));
    const storePath = path.join(dir, "workflow-runs.json");
    const gatePath = path.join(dir, "go");
    const moduleUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "workflow-runs.ts")).href;
    const childScript = `
      import { existsSync } from "node:fs";
      const { FileWorkflowRunStore } = await import(${JSON.stringify(moduleUrl)});
      const store = new FileWorkflowRunStore(process.env.OMEGA_RACE_STORE);
      await store.list();
      process.stdout.write("READY\\n");
      while (!existsSync(process.env.OMEGA_RACE_GATE)) await new Promise((resolve) => setTimeout(resolve, 2));
      const id = process.env.OMEGA_RACE_ID;
      const at = new Date().toISOString();
      await store.save({
        workflow: { id: "race", name: "Race", nodes: [], edges: [] },
        input: { input: id },
        run: { id, workflowId: "race", traceId: "trace-" + id, status: "succeeded", startedAt: at, endedAt: at, supersteps: 0, output: id, steps: [], checkpoints: [] }
      });
      process.stdout.write("SAVED\\n");
    `;
    try {
      const children = Array.from({ length: writers }, (_, index) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
          cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
          env: { ...process.env, OMEGA_RACE_STORE: storePath, OMEGA_RACE_GATE: gatePath, OMEGA_RACE_ID: `race_run_${index}` },
          stdio: ["ignore", "pipe", "pipe"]
        });
        const io = { out: "", err: "" };
        child.stdout.on("data", (chunk) => {
          io.out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          io.err += String(chunk);
        });
        const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
        return { child, io, exited };
      });
      const readyBy = Date.now() + 60_000;
      while (!children.every(({ io }) => io.out.includes("READY"))) {
        if (Date.now() > readyBy || children.some(({ child }) => child.exitCode !== null)) {
          children.forEach(({ child }) => child.kill("SIGKILL"));
          throw new Error(`writers never reached the gate: ${JSON.stringify(children.map(({ io }) => io.err))}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await writeFile(gatePath, "go\n");
      const codes = await Promise.all(children.map(({ exited }) => exited));

      expect(codes, JSON.stringify(children.map(({ io }) => io.err))).toEqual(Array.from({ length: writers }, () => 0));
      const ids = (await new FileWorkflowRunStore(storePath).list()).map((record) => record.id).sort();
      expect(ids).toEqual(Array.from({ length: writers }, (_, index) => `race_run_${index}`).sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("projects pending workflow approvals and suppresses superseded checkpoints", async () => {
    const runInput = { input: "ship approval" };
    const waitingRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(approvalWorkflow, runInput);
    const waitingCheckpoint = waitingRun.checkpoints.at(-1)!;
    const store = new InMemoryWorkflowRunStore();
    const waitingRecord = await store.save({ workflow: approvalWorkflow, input: runInput, run: waitingRun });

    const pending = workflowRunApprovalRequests(waitingRecord);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      runId: waitingRun.id,
      workflowId: approvalWorkflow.id,
      checkpointId: waitingCheckpoint.id,
      nodeId: "approval",
      approvalId: "release",
      reason: "Approve release.",
      label: "Release approval"
    });
    expect(pending[0]!.id).toMatch(/^approval:v1:/u);
    expect(workflowApprovalRequest([waitingRecord], waitingRun.id, "release")?.id).toBe(pending[0]!.id);
    expect(workflowApprovalRequest([waitingRecord], waitingRun.id, pending[0]!.id)).toEqual(pending[0]);

    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(approvalWorkflow, {
      input: "ship approval",
      metadata: {
        workflowApprovals: {
          release: { approved: true, reason: "approved" }
        }
      }
    }, {
      checkpoint: waitingCheckpoint,
      previousSteps: waitingRun.steps,
      previousCheckpoints: waitingRun.checkpoints
    });
    const resumedRecord = await store.save({
      workflow: approvalWorkflow,
      input: runInput,
      run: resumed,
      metadata: {
        resumedFromRunId: waitingRun.id,
        resumedFromCheckpointId: waitingCheckpoint.id
      }
    });

    expect(workflowApprovalQueue([waitingRecord])).toHaveLength(1);
    expect(workflowApprovalQueue([waitingRecord, resumedRecord])).toHaveLength(0);
  });

  it("projects every pending approval in a parallel waiting checkpoint", async () => {
    const parallelApprovalWorkflow: AgentWorkflow = {
      id: "parallel-approval-workflow",
      name: "Parallel Approval Workflow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "legal", kind: "approval", label: "Legal approval", config: { approvalId: "legal", reason: "Legal must approve." } },
        { id: "finance", kind: "approval", label: "Finance approval", config: { approvalId: "finance", reason: "Finance must approve." } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.finance.approved" } }
      ],
      edges: [
        { id: "input-legal", source: "input", target: "legal" },
        { id: "input-finance", source: "input", target: "finance" },
        { id: "legal-final", source: "legal", target: "final" },
        { id: "finance-final", source: "finance", target: "final" }
      ]
    };
    const runInput = { input: { release: "parallel" } };
    const waitingRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(parallelApprovalWorkflow, runInput);
    const waitingCheckpoint = waitingRun.checkpoints.at(-1)!;
    const store = new InMemoryWorkflowRunStore();
    const waitingRecord = await store.save({ workflow: parallelApprovalWorkflow, input: runInput, run: waitingRun });

    expect(waitingRun.status).toBe("waiting");
    expect(waitingCheckpoint.nextNodeIds).toEqual(["legal", "finance"]);
    expect(workflowRunApprovalRequests(waitingRecord).map((approval) => approval.approvalId)).toEqual(["legal", "finance"]);
    expect(workflowApprovalQueue([waitingRecord]).map((approval) => approval.label)).toEqual(["Legal approval", "Finance approval"]);

    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(parallelApprovalWorkflow, {
      input: runInput.input,
      metadata: {
        workflowApprovals: {
          legal: { approved: true, reason: "legal approved" }
        }
      }
    }, {
      checkpoint: waitingCheckpoint,
      previousSteps: waitingRun.steps,
      previousCheckpoints: waitingRun.checkpoints
    });
    const resumedRecord = await store.save({
      workflow: parallelApprovalWorkflow,
      input: runInput,
      run: resumed,
      metadata: {
        resumedFromRunId: waitingRun.id,
        resumedFromCheckpointId: waitingCheckpoint.id
      }
    });

    expect(resumed.status).toBe("waiting");
    expect(workflowRunApprovalRequests(resumedRecord).map((approval) => approval.approvalId)).toEqual(["finance"]);
    expect(workflowApprovalQueue([waitingRecord, resumedRecord]).map((approval) => approval.approvalId)).toEqual(["finance"]);
  });

  it("keeps a failed run listed as failed after a resume attempt from its latest checkpoint", async () => {
    // Mirrors `omega workflow resume <runId>`: latest checkpoint, resume, continue the record in place.
    const store = new InMemoryWorkflowRunStore();
    const runInput = { input: "p1" };
    const failedRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(entryFailWorkflow, runInput);
    const record = await store.save({ workflow: entryFailWorkflow, input: runInput, run: failedRun });
    const checkpoint = workflowRunCheckpoint(record, "latest");

    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(record.workflow, record.input, {
      checkpoint,
      previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    await store.save(continueWorkflowRunRecord({
      record,
      workflow: record.workflow,
      input: record.input,
      run: resumed,
      checkpointId: checkpoint.id,
      source: "omega-cli-resume"
    }));

    expect(failedRun.status).toBe("failed");
    expect(checkpoint.phase).toBe("failed");
    expect(resumed.status).toBe("failed");
    expect((await store.list("failed")).map((item) => item.id)).toEqual([record.id]);
    expect(await store.list("succeeded")).toEqual([]);
  });

  it("resolves 'latest' to the terminal breakpoint instead of replaying the node it just finished", async () => {
    // Model the persisted record independently of the runner's breakpoint admission.
    const input = { input: "complete once" };
    const run = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    const checkpoints = run.checkpoints.slice(0, -1);
    const terminal = checkpoints.at(-1)!;
    expect(terminal).toMatchObject({ phase: "after_superstep", nextNodeIds: [] });
    expect(checkpoints.at(-2)?.nextNodeIds).toContain("final");
    const waiting = { kind: "breakpoint", checkpointId: terminal.id, before: [], after: ["final"], nextNodeIds: [], reason: "Paused after final." };
    const record = await new InMemoryWorkflowRunStore().save({ workflow, input,
      run: { ...run, status: "waiting", checkpoints, output: { waiting } } });
    expect(workflowRunCheckpoint(record, "latest").id).toBe(terminal.id);
  });

  it("resolves 'latest' to the failed checkpoint when it has an executable frontier", async () => {
    // The failed checkpoint retains the newest progress; its scheduled-but-uncompleted
    // node is the executable frontier even though nextNodeIds is empty.
    const midFailWorkflow: AgentWorkflow = {
      ...entryFailWorkflow,
      id: "mid-fail-workflow",
      entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input" }, ...entryFailWorkflow.nodes],
      edges: [{ id: "input-call", source: "input", target: "call" }, ...entryFailWorkflow.edges]
    };
    const failedRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(midFailWorkflow, { input: "p2" });
    const record = await new InMemoryWorkflowRunStore().save({ workflow: midFailWorkflow, input: { input: "p2" }, run: failedRun });

    expect(failedRun.checkpoints.map((item) => item.phase)).toEqual(["after_superstep", "failed"]);
    expect(workflowRunCheckpoint(record, "latest")).toBe(failedRun.checkpoints.at(-1));
    expect(workflowRunCheckpoint(record, "latest")).toMatchObject({
      phase: "failed", completedNodeIds: ["input"], scheduledNodeIds: ["input", "call"],
      nextNodeIds: []
    });
  });

  it("refuses 'latest' on a succeeded run instead of re-running its last superstep (W-020)", async () => {
    // Before the fix, 'latest' resolved to the after_superstep checkpoint that scheduled `final`, so
    // `omega workflow resume <id>` re-ran the output node and appended a continuation to a finished run.
    const runInput = { input: "already done" };
    const succeededRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, runInput);
    const record = await new InMemoryWorkflowRunStore().save({ workflow, input: runInput, run: succeededRun });

    expect(record.status).toBe("succeeded");
    expect(() => workflowRunCheckpoint(record, "latest")).toThrow(
      `Workflow run ${record.id} already succeeded; there is nothing to resume.`
    );
    // An explicit checkpoint id still resolves: replaying a finished run from a named point stays possible.
    const scheduledFinal = record.run.checkpoints.find((item) => item.nextNodeIds.includes("final"));
    expect(scheduledFinal).toBeDefined();
    expect(workflowRunCheckpoint(record, scheduledFinal!.id)).toBe(scheduledFinal);
  });
});
