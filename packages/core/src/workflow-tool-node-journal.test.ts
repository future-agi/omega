import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  ToolRegistry,
  defineTool,
  type ToolAnnotations,
  workflowRunStoreToolJournal
} from "./index.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunnerOptions } from "./workflow.js";

// A tool node writes the runtime tool journal as an agent-step tool call does, so a resume that reaches it again
// replays a succeeded result and refuses a started or failed record of a tool that may not repeat.
type JournalOptions = AgentWorkflowRunnerOptions & { readonly journal?: { readonly store: unknown; readonly runId: string } | false };

const workflow: AgentWorkflow = {
  id: "tool-node-journal",
  name: "Tool node journal",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
  ],
  edges: [
    { id: "input-effect", source: "input", target: "effect" },
    { id: "effect-final", source: "effect", target: "final" }
  ]
};

function effectRuntime(effects: string[], options: { annotations?: ToolAnnotations; failFirst?: boolean; journal?: boolean } = {}) {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const tools = new ToolRegistry().register(defineTool({
    name: "external_effect",
    description: "Record a stand-in external effect.",
    inputSchema: { type: "object", properties: {} },
    ...(options.annotations === undefined ? {} : { annotations: options.annotations }),
    execute() {
      effects.push("sent");
      if (options.failFirst === true && effects.length === 1) throw new Error("connection lost after send");
      return "sent";
    }
  }));
  const make = (journalStore: InMemoryOmegaDurableTaskJournalStore | undefined = options.journal === false ? undefined : store) =>
    new OmegaRuntime({ tools, ...(journalStore === undefined ? {} : { journal: { store: journalStore, runId: "tool-node-run" } }) });
  return { store, make };
}

async function resumeFromBeforeEffect(effects: string[], options: Parameters<typeof effectRuntime>[1]) {
  const { make } = effectRuntime(effects, options);
  const first = await new AgentWorkflowRunner({ runtime: make() }).run(workflow, { input: "go" });
  const before = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("effect"));
  expect(before, "a checkpoint before the tool node").toBeDefined();
  // A takeover: another process resumes from the same checkpoint with the same journal.
  const resumed = await new AgentWorkflowRunner({ runtime: make() }).resume(workflow, { input: "go" }, { checkpoint: before! });
  return { first, resumed };
}

// The once-per-process warning is remembered on this global symbol.
const resetWarning = () => { delete (globalThis as Record<symbol, unknown>)[Symbol.for("omega.workflowToolJournalWarned")]; };
beforeEach(resetWarning);
afterEach(() => vi.restoreAllMocks());

describe("workflow tool-node journal", () => {
  it("replays a succeeded tool node on a resume that reaches it again: one effect", async () => {
    const effects: string[] = [];
    const { first, resumed } = await resumeFromBeforeEffect(effects, {});
    expect(first.status).toBe("succeeded");
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("sent");
    expect(effects).toEqual(["sent"]);
  });

  it("refuses a failed record of a non-idempotent tool node on resume", async () => {
    const effects: string[] = [];
    const { first, resumed } = await resumeFromBeforeEffect(effects, { failFirst: true });
    expect(first.status).toBe("failed");
    expect(resumed.status).toBe("failed");
    expect(JSON.stringify(resumed.steps)).toContain("its external effect is indeterminate, so Omega will not execute it again");
    expect(effects).toEqual(["sent"]);
  });

  it("re-runs an idempotent tool node whose earlier attempt failed", async () => {
    const effects: string[] = [];
    const { resumed } = await resumeFromBeforeEffect(effects, { failFirst: true, annotations: { idempotent: true } });
    expect(resumed.status).toBe("succeeded");
    expect(effects).toEqual(["sent", "sent"]);
  });

  it("re-runs a read-only tool node whose earlier attempt failed", async () => {
    const effects: string[] = [];
    const { resumed } = await resumeFromBeforeEffect(effects, { failFirst: true, annotations: { readOnly: true } });
    expect(resumed.status).toBe("succeeded");
    expect(effects).toEqual(["sent", "sent"]);
  });

  it("writes started and succeeded entries for the node under the run's journal", async () => {
    const effects: string[] = [];
    const { store, make } = effectRuntime(effects, {});
    await new AgentWorkflowRunner({ runtime: make() }).run(workflow, { input: "go" });
    const records = await store.list();
    expect(records.map((record) => record.status)).toEqual(["succeeded"]);
    expect(records[0]!.taskId).toBe("tool-node-run");
  });

  it("uses a journal given to the runner, and none with journal: false", async () => {
    const effects: string[] = [];
    const { make } = effectRuntime(effects, { journal: false });
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const withJournal = new AgentWorkflowRunner({ runtime: make(), journal: { store, runId: "runner-run" } } as JournalOptions);
    const first = await withJournal.run(workflow, { input: "go" });
    const before = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("effect"))!;
    await new AgentWorkflowRunner({ runtime: make(), journal: { store, runId: "runner-run" } } as JournalOptions)
      .resume(workflow, { input: "go" }, { checkpoint: before });
    expect(effects).toEqual(["sent"]);

    const optedOut: string[] = [];
    const out = effectRuntime(optedOut, { journal: false });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const run = await new AgentWorkflowRunner({ runtime: out.make(), journal: false } as JournalOptions).run(workflow, { input: "go" });
    const again = run.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("effect"))!;
    await new AgentWorkflowRunner({ runtime: out.make(), journal: false } as JournalOptions).resume(workflow, { input: "go" }, { checkpoint: again });
    expect(optedOut).toEqual(["sent", "sent"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once per process, without values, when a run has tool nodes and no journal", async () => {
    const effects: string[] = [];
    const { make } = effectRuntime(effects, { journal: false });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const runner = new AgentWorkflowRunner({ runtime: make() });
    await runner.run(workflow, { input: "secret-input-value" });
    await new AgentWorkflowRunner({ runtime: make() }).run(workflow, { input: "secret-input-value" });
    expect(warn).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(warn.mock.calls[0]);
    expect(text).toContain("tool calls re-run on resume: no durable tool journal");
    expect(text).not.toContain("secret-input-value");
    expect(text).not.toContain(workflow.id);
  });

  it("keeps the journal of a file-backed SQLite run store in the same database, and none for an in-memory one", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-tool-journal-"));
    try {
      const dbPath = path.join(dir, "runs.sqlite");
      const store = await SqliteWorkflowRunStore.open(dbPath);
      expect(store.databasePath).toBe(dbPath);
      const journal = workflowRunStoreToolJournal(store, "run-a")!;
      expect(journal.runId).toBe("run-a");
      await journal.store.save({ taskId: "run-a", epochId: "runtime", stepId: "s1", idempotencyKey: "k1", stepKind: "activity", status: "started", input: {} });
      // A new journal over the same database path (a restart) sees the record, and the database holds it.
      const again = workflowRunStoreToolJournal(await SqliteWorkflowRunStore.open(dbPath), "run-a")!;
      expect((await again.store.get("k1"))?.status).toBe("started");
      expect((await (await SqliteOmegaDurableTaskJournalStore.open(dbPath)).list()).map((record) => record.idempotencyKey)).toEqual(["k1"]);

      const memory = await SqliteWorkflowRunStore.open(":memory:");
      expect(memory.databasePath).toBeUndefined();
      expect(workflowRunStoreToolJournal(memory, "run-a")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
