import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ToolRegistry,
  createOmega,
  defaultToolJournalIsSet,
  defineTool,
  requireToolJournal,
  setDefaultToolJournal,
  toolJournalRequired,
  toolJournalSource,
  tool,
  type AgentWorkflow,
  type ModelProvider,
  type ModelRequest
} from "./index.js";
import { resetToolJournalDefaultsForTests } from "./testing.js";

// A process-level default tool journal, a fail-closed requirement, and a query for where the journal came from.
// Precedence: an explicit `journal` (also `false`) > the process default (or OMEGA_TOOL_JOURNAL_DIR) > a run store's
// default > none, which warns once.

const SECRET = "secret-input-value";
const WARNED = Symbol.for("omega.workflowToolJournalWarned");
const resetWarning = () => { delete (globalThis as Record<symbol, unknown>)[WARNED]; };

const workflow: AgentWorkflow = {
  id: "default-journal",
  name: "Default journal",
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

function effectTools(effects: string[]) {
  return new ToolRegistry().register(defineTool({
    name: "external_effect", description: "Record a stand-in external effect.",
    inputSchema: { type: "object", properties: {} },
    execute() { effects.push("sent"); return "sent"; }
  }));
}

const newStore = () => new InMemoryOmegaDurableTaskJournalStore();

/** Runs the workflow, then resumes from the checkpoint before the tool node with a second runner. */
async function runThenResume(effects: string[], make: () => AgentWorkflowRunner) {
  const first = await make().run(workflow, { input: "go" });
  const before = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("effect"))!;
  return make().resume(workflow, { input: "go" }, { checkpoint: before });
}

function callerModel(id: string, toolName: string): ModelProvider {
  return {
    id, supports: ["text"],
    async generate(request: ModelRequest) {
      const result = request.messages.find((message) => message.role === "tool");
      if (result !== undefined) return { content: typeof result.content === "string" ? result.content : JSON.stringify(result.content) };
      return { content: "", toolCalls: [{ id: `${id}-c0`, name: toolName, arguments: {} }] };
    }
  };
}

function app(options: { journal?: unknown; effects: string[]; fail?: boolean; withTools?: boolean }) {
  const model = callerModel("m", "charge");
  const charge = tool({
    name: "charge", description: "Charge a card.",
    execute: () => { options.effects.push("charged"); if (options.fail === true) throw new Error("connection lost after charge"); return { ok: true }; }
  });
  return createOmega({
    providers: [model], tools: options.withTools === false ? [] : [charge], autoTracing: false,
    agents: [{ id: "a", name: "A", instructions: "Charge.", model: model.id, ...(options.withTools === false ? {} : { tools: ["charge"] }) }],
    ...(options.journal === undefined ? {} : { journal: options.journal as never })
  });
}

const dirs: string[] = [];
beforeEach(() => { resetToolJournalDefaultsForTests(); resetWarning(); delete process.env.OMEGA_TOOL_JOURNAL_DIR; });
afterEach(async () => {
  vi.restoreAllMocks();
  resetToolJournalDefaultsForTests();
  delete process.env.OMEGA_TOOL_JOURNAL_DIR;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("setDefaultToolJournal", () => {
  it("a runtime built with no journal uses the default, scoped to one run: a second run in the session runs the call itself", async () => {
    const store = newStore();
    setDefaultToolJournal({ store, runId: "host-default" });
    const effects: string[] = [];
    const a = app({ effects });
    await a.run("charge", { sessionId: "s1" });
    const again = await a.run("charge", { sessionId: "s1" });
    expect(effects).toEqual(["charged", "charged"]);
    expect(again.toolResults[0]?.metadata?.replayed).not.toBe(true);
    expect((await store.list({ taskId: "host-default", status: "succeeded" })).length).toBe(2);
  });

  it("a runtime built with no journal uses the default: an interrupted call of one run does not block a separate run", async () => {
    setDefaultToolJournal({ store: newStore(), runId: "host-default" });
    const effects: string[] = [];
    const a = app({ effects, fail: true });
    await a.run("charge", { sessionId: "s1" }).catch(() => undefined);
    await a.run("charge", { sessionId: "s1" }).catch(() => undefined);
    expect(effects).toEqual(["charged", "charged"]);
  });

  it("a runner with a tool node and no journal uses the default: one effect across a resume", async () => {
    setDefaultToolJournal({ store: newStore(), runId: "host-default" });
    const effects: string[] = [];
    const resumed = await runThenResume(effects, () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) }));
    expect(resumed.status).toBe("succeeded");
    expect(effects).toEqual(["sent"]);
  });

  it("calls a function default with the kind of target and the workflow id", async () => {
    const seen: unknown[] = [];
    const store = newStore();
    setDefaultToolJournal((context) => { seen.push(context); return context.kind === "workflow" ? { store, runId: "fn-default" } : undefined; });
    const effects: string[] = [];
    await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) }).run(workflow, { input: "go" });
    expect(seen).toContainEqual({ kind: "runtime" });
    expect(seen).toContainEqual({ kind: "workflow", workflowId: "default-journal" });
    expect((await store.list()).length).toBe(1);
  });

  it("an explicit journal wins over the default, and journal: false wins with no warning", async () => {
    const defaults = newStore(), explicit = newStore();
    setDefaultToolJournal({ store: defaults, runId: "host-default" });
    const effects: string[] = [];
    await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }), journal: { store: explicit, runId: "mine" } }).run(workflow, { input: "go" });
    expect((await explicit.list()).length).toBe(1);
    expect(await defaults.list()).toEqual([]);

    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const off: string[] = [];
    const resumed = await runThenResume(off, () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(off) }), journal: false }));
    expect(resumed.status).toBe("succeeded");
    expect(off).toEqual(["sent", "sent"]);
    expect(await defaults.list()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a second call with a different value throws a TypeError; the same value is accepted", () => {
    const journal = { store: newStore(), runId: "once" };
    expect(defaultToolJournalIsSet()).toBe(false);
    setDefaultToolJournal(journal);
    expect(defaultToolJournalIsSet()).toBe(true);
    expect(() => setDefaultToolJournal(journal)).not.toThrow();
    expect(() => setDefaultToolJournal({ store: newStore(), runId: "other" })).toThrow(TypeError);
  });

  it("with nothing set, a run with a tool node warns once and runs again on resume, as before", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const effects: string[] = [];
    await runThenResume(effects, () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) }));
    expect(effects).toEqual(["sent", "sent"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("OMEGA_TOOL_JOURNAL_DIR", () => {
  it("gives a runner without a journal a file journal in that directory: one effect across a resume", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-tool-journal-dir-"));
    dirs.push(dir);
    process.env.OMEGA_TOOL_JOURNAL_DIR = dir;
    const effects: string[] = [];
    const resumed = await runThenResume(effects, () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) }));
    expect(resumed.status).toBe("succeeded");
    expect(effects).toEqual(["sent"]);
    expect((await readdir(dir)).length).toBeGreaterThan(0);
  });

  it("gives a runtime without a journal a file journal in that directory, keyed per run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-tool-journal-dir-"));
    dirs.push(dir);
    process.env.OMEGA_TOOL_JOURNAL_DIR = dir;
    const effects: string[] = [];
    const a = app({ effects });
    await a.run("charge", { sessionId: "s1" });
    await a.run("charge", { sessionId: "s1" });
    expect(effects).toEqual(["charged", "charged"]);
    expect(toolJournalSource(a)).toBe("default");
    expect((await readdir(dir)).length).toBeGreaterThan(0);
  });

  it("an unwritable directory throws when the runtime or the runner is built, never a silent no-journal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-tool-journal-dir-"));
    dirs.push(dir);
    const file = path.join(dir, "a-file");
    await writeFile(file, "x");
    process.env.OMEGA_TOOL_JOURNAL_DIR = path.join(file, "journal");
    expect(() => new OmegaRuntime()).toThrow(/OMEGA_TOOL_JOURNAL_DIR/);
    expect(() => new AgentWorkflowRunner()).toThrow(/OMEGA_TOOL_JOURNAL_DIR/);
  });

  it("the process default wins over the directory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-tool-journal-dir-"));
    dirs.push(dir);
    process.env.OMEGA_TOOL_JOURNAL_DIR = dir;
    const store = newStore();
    setDefaultToolJournal({ store, runId: "wins" });
    const effects: string[] = [];
    await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) }).run(workflow, { input: "go" });
    expect((await store.list()).length).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("requireToolJournal", () => {
  it("is set once and idempotent", () => {
    expect(toolJournalRequired()).toBe(false);
    requireToolJournal();
    requireToolJournal();
    expect(toolJournalRequired()).toBe(true);
  });

  it("a runner with a tool node and no journal, or journal: false, refuses to start before any node runs", async () => {
    requireToolJournal();
    const effects: string[] = [];
    const events: string[] = [];
    for (const journal of [undefined, false] as const) {
      const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }), ...(journal === undefined ? {} : { journal }), onEvent: (event) => { events.push(event.kind); } });
      const error = await runner.run(workflow, { input: SECRET }).then(() => undefined, (thrown: Error) => thrown);
      expect(error?.message).toBe("a tool journal is required for workflows with tool nodes on this host");
      expect(error?.message).not.toContain(SECRET);
    }
    expect(effects).toEqual([]);
    expect(events).toEqual([]);
  });

  it("a runner with a journal runs, and a workflow without tool nodes needs none", async () => {
    requireToolJournal();
    const effects: string[] = [];
    const ok = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }), journal: { store: newStore(), runId: "r" } }).run(workflow, { input: "go" });
    expect(ok.status).toBe("succeeded");
    const plain: AgentWorkflow = { ...workflow, id: "plain", nodes: [workflow.nodes[0]!, { id: "final", kind: "output", config: { inputFrom: "input" } }], edges: [{ id: "i-f", source: "input", target: "final" }] };
    expect((await new AgentWorkflowRunner().run(plain, { input: "go" })).status).toBe("succeeded");
  });

  it("a runtime whose agent has tools and no journal refuses to run; journal: false does not bypass it", async () => {
    requireToolJournal();
    const effects: string[] = [];
    await expect(app({ effects }).run("charge")).rejects.toThrow("a tool journal is required for agents with tools on this host");
    await expect(app({ effects, journal: false }).run("charge")).rejects.toThrow("a tool journal is required for agents with tools on this host");
    expect(effects).toEqual([]);
  });

  it("an agent without tools still runs, and a runtime with a journal runs", async () => {
    requireToolJournal();
    const effects: string[] = [];
    const plain = await app({ effects, withTools: false }).run("hello").catch((error: Error) => error);
    expect(plain instanceof Error ? plain.message : "").not.toContain("tool journal is required");
    const ok = await app({ effects, journal: { store: newStore(), runId: "r" } }).run("charge");
    expect(effects).toEqual(["charged"]);
    expect(ok.toolResults.length).toBe(1);
  });
});

describe("toolJournalSource", () => {
  it("reports explicit, default, run-store and none", () => {
    const effects: string[] = [];
    const explicit = new AgentWorkflowRunner({ runtime: new OmegaRuntime(), journal: { store: newStore(), runId: "e" } });
    const off = new AgentWorkflowRunner({ runtime: new OmegaRuntime(), journal: false });
    const viaStore = new AgentWorkflowRunner({ runtime: new OmegaRuntime(), runStoreJournal: { store: newStore(), runId: "s" } });
    const none = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: effectTools(effects) }) });
    expect(toolJournalSource(explicit)).toBe("explicit");
    expect(toolJournalSource(off)).toBe("none");
    expect(toolJournalSource(viaStore)).toBe("run-store");
    expect(toolJournalSource(none)).toBe("none");
    expect(toolJournalSource(new OmegaRuntime({ journal: { store: newStore(), runId: "x" } }))).toBe("explicit");
    expect(toolJournalSource(new OmegaRuntime({ journal: false }))).toBe("none");
    expect(toolJournalSource(app({ effects: [] }))).toBe("none");

    setDefaultToolJournal({ store: newStore(), runId: "d" });
    const defaulted = new AgentWorkflowRunner({ runtime: new OmegaRuntime() });
    expect(toolJournalSource(defaulted)).toBe("default");
    expect(toolJournalSource(new OmegaRuntime())).toBe("default");
    expect(toolJournalSource(app({ effects: [] }))).toBe("default");
    // The default wins over a run store's journal; an explicit option wins over both.
    expect(toolJournalSource(new AgentWorkflowRunner({ runtime: new OmegaRuntime(), runStoreJournal: { store: newStore(), runId: "s" } }))).toBe("default");
    expect(toolJournalSource(explicit)).toBe("explicit");
    expect(toolJournalSource(off)).toBe("none");
  });
});
