import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  ToolRegistry,
  defineTool,
  type ToolAnnotations,
  workflowRunStoreToolJournal
} from "./index.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunnerOptions } from "./workflow.js";
import { workflowInterrupt } from "./workflow-tool-interrupt.js";
import { runWorkflowToolNodeJournaled } from "./workflow-tool-node-journal.js";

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

describe("a step that a router starts once per order", () => {
  const orders = ["ann", "bob", "cid"];
  const greet = (kind: "tool" | "agent", retry: object = {}): AgentWorkflow["nodes"][number] => kind === "tool" ? { id: "ship", kind, config: { tool: "ship", ...retry } }
    : { id: "ship", kind, config: { agent: { id: "shipper", name: "Shipper", instructions: "Ship.", model: "script", tools: ["ship"] }, ...retry } };
  const graph = (kind: "tool" | "agent", retry?: object): AgentWorkflow => ({
    id: "copies", name: "Copies", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "route", kind: "tool", config: { tool: "route", arguments: {} } }, greet(kind, retry), { id: "final", kind: "output" }],
    edges: [{ id: "a", source: "input", target: "route" }, { id: "b", source: "route", target: "ship" }, { id: "c", source: "ship", target: "final" }]
  });
  /** A shop on a journal of its own, or of an earlier one. The order for `hangs` goes out, and its answer never comes; the first order fails with `says`. */
  function shop(to: readonly string[], options: { readonly hangs?: string; readonly says?: string; readonly journal?: InMemoryOmegaDurableTaskJournalStore } = {}) {
    const { hangs, says, journal: store = new InMemoryOmegaDurableTaskJournalStore() } = options;
    const shipped: string[] = [];
    let isStuck!: () => void;
    const stuck = new Promise<void>((resolve) => { isStuck = resolve; });
    const tools = new ToolRegistry().register(defineTool({
      name: "route", description: "One step per order.", returnsCommand: true, annotations: { idempotent: true }, inputSchema: { type: "object", properties: {} },
      execute: () => ({ omegaCommand: { send: to.map((name) => ({ node: "ship", input: { to: name } })) } })
    })).register(defineTool({
      name: "ship", description: "Ship an order.", inputSchema: { type: "object", properties: { to: { type: "string" } } },
      async execute(order) {
        const name = String((order as { readonly to?: string }).to);
        shipped.push(name);
        if (says !== undefined && shipped.length === 1) throw new Error(says);
        // All copies are in their call at the same time.
        for (let waited = 0; waited < 200 && shipped.length < to.length; waited += 1) await new Promise((resolve) => setTimeout(resolve, 5));
        if (name !== hangs) return `shipped to ${name}`;
        setTimeout(isStuck, 100);
        return await new Promise<string>(() => undefined);
      }
    }));
    const providers = new ProviderRegistry().register({
      id: "script", supports: ["text"],
      generate: async ({ messages }) => messages.at(-1)?.role === "tool" ? { content: "Done." }
        : { content: "", toolCalls: [{ id: "c", name: "ship" as never, arguments: { to: /ann|bob|cid/.exec(JSON.stringify(messages.at(-1)?.content))![0] } }] }
    });
    // Another object on the same records, as another process opens the file.
    const opened = { save: (record: never) => store.save(record), get: (key: string) => store.get(key), list: (filter?: never) => store.list(filter) };
    let checkpoint: Checkpoint | undefined;
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools, providers, streaming: "off" }), runStoreJournal: { store: opened as never, runId: "copies" },
      onEvent: (event) => { if (event.workflowId === "copies") checkpoint = event.checkpoint ?? checkpoint; }
    });
    return { store, shipped, stuck, runner, checkpoint: () => checkpoint! };
  }
  type Checkpoint = Parameters<AgentWorkflowRunner["resume"]>[2]["checkpoint"];
  const errorsOf = (run: Awaited<ReturnType<AgentWorkflowRunner["run"]>>) => run.steps.flatMap(({ error }) => error === undefined ? [] : [error]);

  for (const kind of ["tool", "agent"] as const) {
    it.each([["different", orders], ["equal", ["ann", "ann", "ann"]]])(`runs every copy of ${kind === "tool" ? "a tool" : "an agent"} step once: three %s orders`, async (_what, to) => {
      const { runner, shipped } = shop(to);
      const run = await runner.run(graph(kind), { input: "go" });
      expect(errorsOf(run)).toEqual([]);
      expect(run.status).toBe("succeeded");
      expect(shipped.sort()).toEqual(to);
    });

    it(`ships nothing twice when it was cut off in one of them and goes on: ${kind}`, async () => {
      const first = shop(orders, { hangs: "bob" });
      void first.runner.run(graph(kind), { input: "go" }).catch(() => undefined);
      await first.stuck;
      const again = shop(orders, { journal: first.store });
      const run = await again.runner.resume(graph(kind), { input: "go" }, { checkpoint: first.checkpoint() });
      expect([...first.shipped].sort()).toEqual(orders);
      expect(again.shipped).toEqual([]);
      // Only the copy that was cut off says that nobody knows how its call ended.
      expect(errorsOf(run)).toHaveLength(1);
      expect(errorsOf(run)[0]).toMatch(/its external effect is indeterminate|is already in progress/);
    });
  }

  describe("and that may be tried twice", () => {
    const twice = { retry: { maxAttempts: 2 } };
    /** The step in a child workflow, behind a first one, so that the child has a checkpoint of its own. */
    const nested = (kind: "tool" | "agent"): AgentWorkflow => ({
      id: "copies", name: "Outer", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "child", kind: "workflow", config: { workflow: { ...graph(kind), id: "inner" }, ...twice } }, { id: "final", kind: "output" }],
      edges: [{ id: "a", source: "input", target: "child" }, { id: "b", source: "child", target: "final" }]
    });
    it.each([
      ["a tool step", graph("tool", twice)], ["an agent step", graph("agent", twice)], ["a child workflow with one", nested("tool")], ["a child workflow with an agent", nested("agent")]
    ])("stops at a call that was cut off, and does not make it again: %s", async (_what, workflow) => {
      const first = shop(orders, { hangs: "bob" });
      void first.runner.run(workflow, { input: "go" }).catch(() => undefined);
      await first.stuck;
      const again = shop(orders, { journal: first.store });
      const run = await again.runner.resume(workflow, { input: "go" }, { checkpoint: first.checkpoint() });
      expect(again.shipped).toEqual([]);
      expect(run.status).toBe("failed");
      expect(errorsOf(run).at(-1)).toMatch(/its external effect is indeterminate|is already in progress/);
    });

    it("stops at an agent's call that failed without a saved result, and does not make it again", async () => {
      const first = shop(["bob"], { hangs: "bob" });
      void first.runner.run(graph("agent", twice), { input: "go" }).catch(() => undefined);
      await first.stuck;
      const { taskId, epochId, stepId, idempotencyKey, stepKind, input, metadata } = (await first.store.list()).find(({ status }) => status === "started")!;
      await first.store.save({ taskId, epochId, stepId, idempotencyKey, stepKind, status: "failed", error: "Something went wrong.", input: input!, metadata: metadata! });
      const again = shop(["bob"], { journal: first.store });
      const run = await again.runner.resume(graph("agent", twice), { input: "go" }, { checkpoint: first.checkpoint() });
      expect(again.shipped).toEqual([]);
      expect(errorsOf(run).at(-1)).toContain("is failed; its external effect is indeterminate");
    });

    it.each([
      "HTTP 503 from the shop", "Order 42 is already in progress (step 2 of 5)", "Another run is already in progress (step tool-7)", "Durable step 3 is started, and nobody can say whose it was."
    ])("ships again when the tool itself failed: %s", async (says) => {
      const { runner, shipped } = shop(["ann"], { says });
      const run = await runner.run(graph("tool", twice), { input: "go" });
      expect(run.status, JSON.stringify(errorsOf(run))).toBe("succeeded");
      expect(shipped).toEqual(["ann", "ann"]);
    });
  });

  describe("that asks a person before it ships", () => {
    /** A shop that asks for each order. The order for `later` is added by a step that comes after the router. */
    const asking = (to: readonly string[], later?: string) => {
      const { nodes, edges, ...rest } = graph("tool");
      const workflow: AgentWorkflow = later === undefined ? graph("tool") : {
        ...rest, nodes: [...nodes, { id: "pause", kind: "tool", config: { tool: "pause", arguments: {} } }, { id: "more", kind: "tool", config: { tool: "more", arguments: {} } }],
        edges: [...edges, { id: "d", source: "input", target: "pause" }, { id: "e", source: "pause", target: "more" }, { id: "f", source: "more", target: "ship" }]
      };
      const shipped: string[] = [];
      const tools = new ToolRegistry().register(defineTool({
        name: "route", description: "One step per order.", returnsCommand: true, annotations: { idempotent: true }, inputSchema: { type: "object", properties: {} },
        execute: () => ({ omegaCommand: { send: to.map((name) => ({ node: "ship", input: { to: name } })) } })
      })).register(defineTool({
        name: "ship", description: "Ship an order.", inputSchema: { type: "object", properties: { to: { type: "string" } } },
        execute(order) {
          const name = String((order as { readonly to?: string }).to);
          if (workflowInterrupt({ question: `Ship to ${name}?` }) === "yes") shipped.push(name);
          return "done";
        }
      })).register(defineTool({
        name: "pause", description: "One round.", annotations: { idempotent: true }, inputSchema: { type: "object", properties: {} }, execute: () => "ok"
      })).register(defineTool({
        name: "more", description: "One more order.", returnsCommand: true, annotations: { idempotent: true }, inputSchema: { type: "object", properties: {} },
        execute: () => ({ omegaCommand: { send: [{ node: "ship", input: { to: later! } }] } })
      }));
      const store = new InMemoryOmegaDurableTaskJournalStore();
      const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), runStoreJournal: { store, runId: "copies" } });
      type Run = Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
      /** What each waiting copy asks, by the key that answers it. */
      const questions = (run: Run) => Object.fromEntries(run.steps.flatMap(({ nodeId, status, waiting }, at) =>
        status === "waiting" && run.steps.slice(at + 1).every((step) => step.nodeId !== nodeId) ? [[String(waiting?.resumeKey), (waiting?.input as { readonly question: string }).question]] : []));
      const answer = (run: Run, workflowResumes: Record<string, string>) => runner()
        .resume(workflow, { input: "go", metadata: { workflowResumes } }, { checkpoint: run.checkpoints.at(-1)!, previousSteps: run.steps });
      return { shipped, start: () => runner().run(workflow, { input: "go" }), questions, answer };
    };

    it("ships the order that the person said yes to, and no other", async () => {
      const { shipped, start, questions, answer } = asking(orders);
      const first = await start();
      const asked = questions(first);
      expect(Object.values(asked).sort()).toEqual(["Ship to ann?", "Ship to bob?", "Ship to cid?"]);
      const keyOf = (name: string) => Object.entries(asked).find(([, question]) => question.includes(name))![0];
      const second = await answer(first, { [keyOf("bob")]: "yes" });
      expect(shipped).toEqual(["bob"]);
      expect(second.status).toBe("waiting");
      const last = await answer(second, { [keyOf("ann")]: "yes", [keyOf("cid")]: "no" });
      expect(last.status, JSON.stringify(errorsOf(last))).toBe("succeeded");
      expect(shipped).toEqual(["bob", "ann"]);
    });

    it("asks under the name of the step when there is one copy", async () => {
      const { shipped, start, questions, answer } = asking(["ann"]);
      const first = await start();
      expect(questions(first)).toEqual({ "ship:interrupt:0": "Ship to ann?" });
      expect((await answer(first, { "ship:interrupt:0": "yes" })).status).toBe("succeeded");
      expect(shipped).toEqual(["ann"]);
    });

    it("asks about an order that a later step adds, too", async () => {
      const { shipped, start, questions, answer } = asking(["ann"], "bob");
      const first = await start();
      expect(questions(first)).toEqual({ "ship:interrupt:0": "Ship to ann?" });
      const second = await answer(first, { "ship:interrupt:0": "yes" });
      expect(shipped).toEqual(["ann"]);
      expect(Object.values(questions(second))).toEqual(["Ship to bob?"]);
      const last = await answer(second, { "ship:interrupt:0": "yes", [Object.keys(questions(second))[0]!]: "no" });
      expect(last.status, JSON.stringify(errorsOf(last))).toBe("succeeded");
      expect(shipped).toEqual(["ann"]);
    });

    it("asks again when several copies wait under one name since an earlier version", async () => {
      const { shipped, start, questions, answer } = asking(orders);
      const first = await start();
      const waits = first.steps.map((step) => step.status !== "waiting" ? step : { ...step, waiting: { ...step.waiting, resumeKey: "ship:interrupt:0" } });
      const again = await answer({ ...first, steps: waits }, { "ship:interrupt:0": "yes" });
      expect(shipped).toEqual([]);
      expect(Object.keys(questions(again))).toHaveLength(3);
    });
  });

  describe("in a run that an earlier version of Omega started", () => {
    /** The checkpoint in front of the copies, with an id as 1.13.1 gave it. */
    async function before(): Promise<Checkpoint> {
      const { runner } = shop(orders);
      const run = await runner.run(graph("tool"), { input: "go" });
      const point = run.checkpoints.find(({ completedNodeIds, nextNodeIds }) => completedNodeIds.includes("route") && nextNodeIds.length === 3)!;
      return { ...point, state: { ...point.state, toolJournalRunId: "workflow_lineage_old" } };
    }

    it("ships every order when none had begun, also after it was cut off a second time", async () => {
      const checkpoint = await before();
      const first = shop(orders, { hangs: "bob" });
      void first.runner.resume(graph("tool"), { input: "go" }, { checkpoint }).catch(() => undefined);
      await first.stuck;
      expect([...first.shipped].sort()).toEqual(orders);
      const again = shop(orders, { journal: first.store });
      expect(errorsOf(await again.runner.resume(graph("tool"), { input: "go" }, { checkpoint }))).toHaveLength(1);
      expect(again.shipped).toEqual([]);
    });

    it("ships none again when one had begun, and says what to do", async () => {
      const checkpoint = await before();
      const { runner, shipped, store } = shop(orders);
      const slot = { lineage: "workflow_lineage_old", workflowId: "copies", nodeId: "ship", superstep: checkpoint.superstep + 1, attempt: 1 };
      const tool = defineTool({ name: "ship", description: "x", inputSchema: { type: "object", properties: {} }, execute: () => 1 });
      await runWorkflowToolNodeJournaled({
        journal: { store, runId: "copies" }, slot, tool, toolName: "ship", callId: "c", runInput: {}, hooks: { refused: () => undefined, replayed: () => undefined },
        execute: async () => ({ id: "c", name: "ship", ok: true, content: "shipped to ann" })
      });
      const run = await runner.resume(graph("tool"), { input: "go" }, { checkpoint });
      expect(run.status).toBe("failed");
      expect(shipped).toEqual([]);
      expect(errorsOf(run)[0]).toContain("This step was started 3 times by a version of Omega before 1.13.2, which kept one record for all of them. A call of ship is succeeded there, and nobody can say whose it was.");
    });
  });
});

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
    // The refusal names the workflow step and the tool, and says what to do next.
    expect(resumed.steps.find((step) => step.status === "failed")?.error).toMatch(
      /^Durable tool step tool-node-\w+ \(workflow step "[^"]+", tool "[^"]+"\) is failed; .+ Check whether the call took effect\. If it may run again, go on from this run's last checkpoint, which calls the tool again: .+ to app\.resumeWorkflow\.$/
    );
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
