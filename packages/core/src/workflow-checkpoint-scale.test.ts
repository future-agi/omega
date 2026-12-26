import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WORKFLOW_CHECKPOINTER_MAX_CHECKPOINTS,
  createWorkflowCheckpointer,
  workflowThreadStateHistory
} from "./workflow-thread-checkpointer.js";
import { FileWorkflowRunStore, InMemoryWorkflowRunStore } from "./workflow-runs.js";
import {
  compressWorkflowCheckpoints,
  decodeWorkflowCheckpoints
} from "./workflow-checkpoint-delta.js";
import { EchoModelProvider, ToolRegistry, createOmega, defineTool } from "./index.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "./workflow.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function buildLinearWorkflow(steps: number): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"] = [{ id: "input", kind: "input" }];
  const edges: AgentWorkflow["edges"] = [];
  let prev = "input";
  for (let i = 0; i < steps; i += 1) {
    const id = `n${i}`;
    nodes.push({ id, kind: "tool", config: { tool: "emit_2kb", input: { step: i } } });
    edges.push({ id: `e-${prev}-${id}`, source: prev, target: id });
    prev = id;
  }
  nodes.push({ id: "final", kind: "output" });
  edges.push({ id: `e-${prev}-final`, source: prev, target: "final" });
  return {
    id: `linear-${steps}`,
    name: `Linear ${steps}`,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes,
    edges
  };
}

function makeTools() {
  const payload = "a".repeat(2048);
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "emit_2kb",
      description: "Returns a 2KB payload", inputSchema: { type: "object", properties: { step: { type: "number" } } },
      annotations: { readOnlyHint: true, idempotentHint: true },
      async execute(input) {
        return { step: (input as { step?: number }).step ?? 0, data: payload };
      }
    })
  );
  return tools;
}

describe("workflow thread checkpointer — incremental delta checkpointing, retention, and legacy compatibility", () => {
  it("writes under 10 MB total for a 60-step 2KB-output run with roughly constant bytes/superstep between S=10 and S=60", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cp-scale-"));
    dirs.push(dir);
    const tools = makeTools();

    const measure = async (steps: number) => {
      const storeFile = path.join(dir, `runs-${steps}.json`);
      const baseStore = new FileWorkflowRunStore(storeFile);
      let bytesWritten = 0;
      const origAppend = baseStore.appendCheckpoint.bind(baseStore);
      const origSave = baseStore.save.bind(baseStore);
      baseStore.appendCheckpoint = async (entry) => {
        bytesWritten += Buffer.byteLength(JSON.stringify(entry.checkpoint), "utf8");
        return origAppend(entry);
      };
      baseStore.save = async (input) => {
        const saved = await origSave(input);
        const st = await stat(storeFile).catch(() => ({ size: 0 }));
        bytesWritten += st.size;
        return saved;
      };
      const checkpointer = createWorkflowCheckpointer({ store: baseStore });
      const app = createOmega({ providers: [new EchoModelProvider()], tools });
      const run = await app.runWorkflow(buildLinearWorkflow(steps), "go", {
        threadId: `thread-${steps}`, maxSupersteps: steps + 10,
        checkpointer
      });
      if (run.status !== "succeeded") throw new Error("run failed: " + JSON.stringify(run.steps.slice(-3))); expect(run.status).toBe("succeeded");
      return { bytesWritten, perStep: bytesWritten / steps, storeFile };
    };

    const s10 = await measure(10);
    const s60 = await measure(60);

    // 60-step run must write well under 10 MB total
    expect(s60.bytesWritten).toBeLessThan(10 * 1024 * 1024);
    // Bytes written per superstep must stay within 2x between S=10 and S=60
    expect(s60.perStep).toBeLessThan(s10.perStep * 2);
  }, 30_000);

  it("enforces default retention (maxCheckpoints = 10) and allows time-travel/history from kept checkpoints", async () => {
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega({ providers: [new EchoModelProvider()], tools: makeTools() });

    const run = await app.runWorkflow(buildLinearWorkflow(20), "go", {
      threadId: "thread-retain", maxSupersteps: 30,
      checkpointer
    });
    if (run.status !== "succeeded") throw new Error("run failed: " + JSON.stringify(run.steps.slice(-3))); expect(run.status).toBe("succeeded");
    const stored = await store.get(run.id);
    expect(stored).toBeDefined();
    expect(stored!.run.checkpoints.length).toBeLessThanOrEqual(DEFAULT_WORKFLOW_CHECKPOINTER_MAX_CHECKPOINTS);

    const history = await workflowThreadStateHistory(checkpointer, "thread-retain");
    expect(history.length).toBe(stored!.run.checkpoints.length);
    // Every kept checkpoint has fully decoded nodes and steps
    const latest = history[0]!;
    expect(Array.isArray(latest.state.steps)).toBe(true);
    expect((latest.state.steps as unknown[]).length).toBeGreaterThanOrEqual(20);
  });

  it("does not restore a removed input on later checkpoints", () => {
    const checkpoint = (superstep: number, state: AgentWorkflowCheckpoint["state"]): AgentWorkflowCheckpoint => ({
      id: String(superstep), phase: "after_superstep", superstep, createdAt: "2026-01-01T00:00:00Z",
      completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [],
      state: { nodes: {}, steps: [], ...state }
    });
    const history = [
      checkpoint(0, { input: "first" }),
      checkpoint(1, {}),
      checkpoint(2, {}),
      checkpoint(3, { input: null }),
      checkpoint(4, { input: null })
    ];
    const stored = JSON.stringify(compressWorkflowCheckpoints(history));
    expect(decodeWorkflowCheckpoints(JSON.parse(stored))).toStrictEqual(history);
  });

  it("round-trips delta compression and transparently reads legacy uncompressed checkpoint files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cp-legacy-"));
    dirs.push(dir);
    const storeFile = path.join(dir, "legacy-runs.json");

    // Produce a real run, verify compress -> decode is lossless
    const mem = new InMemoryWorkflowRunStore();
    const cp = createWorkflowCheckpointer({ store: mem, maxCheckpoints: Infinity });
    const app = createOmega({ providers: [new EchoModelProvider()], tools: makeTools() });
    const run = await app.runWorkflow(buildLinearWorkflow(5), "go", { threadId: "t-leg", checkpointer: cp });
    const rec = (await mem.get(run.id))!;

    const compressed = compressWorkflowCheckpoints(rec.run.checkpoints);
    const decoded = decodeWorkflowCheckpoints(compressed);
    expect(decoded).toEqual(rec.run.checkpoints);

    // Write legacy uncompressed record JSON directly to disk and read via FileWorkflowRunStore
    await writeFile(storeFile, JSON.stringify([rec], null, 2) + "\n", "utf8");
    const fileStore = new FileWorkflowRunStore(storeFile);
    const loaded = await fileStore.get(rec.id);
    expect(loaded?.run.checkpoints).toEqual(rec.run.checkpoints);
  });

  it("reads back an encrypted checkpoint log after a crash before the final save, skipping a torn last append", async () => {
    // Store encryption is on in tests (vitest.setup.ts sets OMEGA_STORE_KEY), as it is by default.
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cp-crash-"));
    dirs.push(dir);
    const storeFile = path.join(dir, "runs.json");
    const mem = new InMemoryWorkflowRunStore();
    const cp = createWorkflowCheckpointer({ store: mem, maxCheckpoints: Infinity });
    const app = createOmega({ providers: [new EchoModelProvider()], tools: makeTools() });
    const run = await app.runWorkflow(buildLinearWorkflow(3), "go", { threadId: "t-crash", checkpointer: cp });
    const rec = (await mem.get(run.id))!;
    expect(rec.run.checkpoints.length).toBeGreaterThan(2);

    const writer = new FileWorkflowRunStore(storeFile);
    const append = (checkpoint: (typeof rec.run.checkpoints)[number], isFirst: boolean) => writer.appendCheckpoint({
      workflow: rec.workflow, input: rec.input, runId: rec.id, workflowId: rec.workflowId, traceId: rec.traceId,
      status: "failed", startedAt: rec.startedAt, endedAt: checkpoint.createdAt, supersteps: checkpoint.superstep + 1,
      createdAt: rec.createdAt, checkpoint, isFirst
    });
    const [first, ...rest] = rec.run.checkpoints;
    await append(first!, true);
    for (const checkpoint of rest.slice(0, -1)) await append(checkpoint, false);
    const logPath = `${storeFile}.checkpoints.jsonl`;
    const log = await readFile(logPath, "utf8");
    expect(log).not.toContain('"op"');
    // The process dies in the middle of one more append.
    await appendFile(logPath, log.slice(0, 40), "utf8");

    const reader = new FileWorkflowRunStore(storeFile);
    const loaded = await reader.get(rec.id);
    expect(loaded?.run.checkpoints).toEqual(rec.run.checkpoints.slice(0, -1));

    // An append made after the torn bytes is still read.
    await append(rec.run.checkpoints.at(-1)!, false);
    expect((await new FileWorkflowRunStore(storeFile).get(rec.id))?.run.checkpoints).toEqual(rec.run.checkpoints);
  });
});
