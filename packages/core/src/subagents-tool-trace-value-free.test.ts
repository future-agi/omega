import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandSubagentRunner,
  InMemorySubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createSubagentSessionTools,
  createSubagentSpawnTool,
  type AgentSpec,
  type JsonObject,
  type Sandbox,
  type SubagentRunInput,
  type ToolExecutionContext,
  type TraceEvent
} from "./index.js";

// A subagent started through the spawn tool or the session tools records value-free trace events: the program's basename and the
// argument count, and no arguments, working directory or full command path. A supervisor or runner call keeps its events as they are.
// Deterministic fixtures: a fake sandbox, a recording trace sink.

const ARG = "PLANTED-ARG-7f3a";
const CWD = "/tmp/PLANTED-CWD-7f3a";
const DIR = "/opt/PLANTED-BIN-7f3a";
const COMMAND = `${DIR}/mytool`;
const PARENT = "PLANTED-PARENT-SESSION-7f3a";
const agent = { id: "vf", name: "Vf", instructions: "x", model: "test" } as AgentSpec;

function fakeSandbox(options: { readonly fail?: boolean } = {}): Sandbox {
  return {
    mode: "none",
    run: async (command: { readonly cwd?: string; readonly args?: readonly string[] }) => {
      if (options.fail === true) throw new Error(`cannot start in ${command.cwd ?? ""} with ${(command.args ?? []).join(" ")}`);
      return { exitCode: 0, stdout: "done", stderr: "", timedOut: false };
    }
  } as unknown as Sandbox;
}
function sink() {
  const events: TraceEvent[] = [];
  return { events, trace: { record: async (event: TraceEvent) => { events.push(event); } } };
}
function context(sandbox: Sandbox): ToolExecutionContext {
  return {
    runId: "run_vf", traceId: "trace_vf", agent, sessionId: "session", sandbox,
    remember: async () => { throw new Error("unused"); },
    learn: async () => undefined
  } as unknown as ToolExecutionContext;
}
const payload = (extra: JsonObject = {}): JsonObject => ({ task: "do it", command: COMMAND, args: ["--flag", ARG], cwd: CWD, ...extra });
const text = (events: readonly TraceEvent[]): string => JSON.stringify(events);
const ofKind = (events: readonly TraceEvent[], kind: string) => events.find((event) => event.kind === kind);

describe("subagent_spawn records value-free trace events", () => {
  it("TOOL-TRACE-VALUE-FREE: the started and finished events carry neither the argument, the working directory nor the command path", async () => {
    const { events, trace } = sink();
    const tool = createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace });
    await tool.execute(payload(), context(fakeSandbox()));
    expect(ofKind(events, "subagent.started")).toBeDefined();
    expect(ofKind(events, "subagent.finished")).toBeDefined();
    for (const planted of [ARG, CWD, DIR, COMMAND]) expect(text(events), planted).not.toContain(planted);
    expect(ofKind(events, "subagent.started")?.data).toMatchObject({ program: "mytool", argCount: 2, sandboxMode: "none" });
    expect(ofKind(events, "subagent.finished")?.data).toMatchObject({ program: "mytool", argCount: 2, status: "succeeded" });
  });
  it("TOOL-TRACE-VALUE-FREE: a failed run records the same, and its error text does not echo the working directory or the argument", async () => {
    const { events, trace } = sink();
    const tool = createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace });
    await tool.execute(payload(), context(fakeSandbox({ fail: true })));
    expect(ofKind(events, "subagent.failed")).toBeDefined();
    for (const planted of [ARG, CWD, DIR]) expect(text(events), planted).not.toContain(planted);
  });
  it("TOOL-TRACE-VALUE-FREE: the payload cannot turn the rule off", async () => {
    const { events, trace } = sink();
    const tool = createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace });
    await tool.execute(payload({ traceValueFree: false, metadata: { traceValueFree: false } }), context(fakeSandbox()));
    for (const planted of [ARG, CWD, DIR]) expect(text(events), planted).not.toContain(planted);
  });
  it("TOOL-TRACE-PARENT-ID-STRIPPED: parentSubagentSessionId in the payload metadata reaches neither the trace nor the runner", async () => {
    const { events, trace } = sink();
    const seen: SubagentRunInput[] = [];
    const runner = new CommandSubagentRunner();
    const tool = createSubagentSpawnTool({ runner: { defaultTimeoutMs: 1000, previewChars: 200, run: async (input: SubagentRunInput) => { seen.push(input); return runner.run(input); } } as unknown as CommandSubagentRunner, trace });
    await tool.execute(payload({ metadata: { parentSubagentSessionId: PARENT, keep: "yes" } }), context(fakeSandbox()));
    expect(text(events)).not.toContain(PARENT);
    expect(JSON.stringify(seen[0]?.metadata)).not.toContain(PARENT);
    expect(seen[0]?.metadata).toMatchObject({ keep: "yes" });
  });
});

describe("the session tools record value-free trace events", () => {
  it("TOOL-TRACE-VALUE-FREE: a session started through subagent_session_start records no argument, working directory or command path", async () => {
    const { events, trace } = sink();
    const supervisor = new SubagentSupervisor({ runner: new CommandSubagentRunner() });
    const [start] = createSubagentSessionTools({ supervisor, trace });
    const record = await start!.execute(payload({ metadata: { parentSubagentSessionId: PARENT } }), context(fakeSandbox())) as JsonObject;
    const done = await supervisor.wait(String(record.id));
    expect(done.status).toBe("succeeded");
    expect(ofKind(events, "subagent.started")).toBeDefined();
    for (const planted of [ARG, CWD, DIR, COMMAND, PARENT]) expect(text(events), planted).not.toContain(planted);
    expect(JSON.stringify(done.metadata)).not.toContain(PARENT);
    expect(ofKind(events, "subagent.started")?.data).toMatchObject({ program: "mytool", argCount: 2 });
  });
});

describe("the session tools keep the persist-failure event value-free", () => {
  it("TOOL-TRACE-VALUE-FREE: when the store cannot save the result, subagent.session_persist_failed masks the working directory, the argument and the command path", async () => {
    const { events, trace } = sink();
    class FailingStore extends InMemorySubagentSessionStore {
      override async update(): Promise<never> { throw new Error(`cannot save ${COMMAND} in ${CWD} with ${ARG}`); }
    }
    const supervisor = new SubagentSupervisor({ runner: new CommandSubagentRunner(), store: new FailingStore() });
    const [start] = createSubagentSessionTools({ supervisor, trace });
    const record = await start!.execute(payload(), context(fakeSandbox())) as JsonObject;
    await supervisor.wait(String(record.id)).catch(() => undefined);
    for (let tick = 0; tick < 20 && ofKind(events, "subagent.session_persist_failed") === undefined; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ofKind(events, "subagent.session_persist_failed")).toBeDefined();
    for (const planted of [ARG, CWD, DIR, COMMAND]) expect(text(events), planted).not.toContain(planted);
  });
});

describe("a relative working directory is masked in its resolved form too", () => {
  const REL = "PLANTED-REL-7f3a";
  function echoingSandbox(root: string | undefined): Sandbox {
    const base = root ?? process.cwd();
    return {
      mode: "local",
      ...(root !== undefined ? { root } : {}),
      run: async (command: { readonly cwd?: string }) => { throw new Error(`cannot start in ${path.resolve(base, command.cwd ?? ".")}`); }
    } as unknown as Sandbox;
  }
  it("TOOL-TRACE-RESOLVED-CWD: a sandbox error that names the cwd resolved against the process directory leaks no part of it", async () => {
    const { events, trace } = sink();
    const tool = createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace });
    await tool.execute(payload({ cwd: REL }), context(echoingSandbox(undefined)));
    expect(ofKind(events, "subagent.failed")).toBeDefined();
    expect(text(events)).not.toContain(path.resolve(REL));
    expect(text(events)).not.toContain(process.cwd());
  });
  it("TOOL-TRACE-RESOLVED-CWD: a sandbox error that names the cwd resolved against the sandbox root leaks no part of it", async () => {
    const { events, trace } = sink();
    const root = "/tmp/PLANTED-ROOT-7f3a";
    const tool = createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace });
    await tool.execute(payload({ cwd: REL }), context(echoingSandbox(root)));
    expect(ofKind(events, "subagent.failed")).toBeDefined();
    expect(text(events)).not.toContain(path.resolve(root, REL));
    expect(text(events)).not.toContain(root);
  });
  it("TOOL-TRACE-RESOLVED-CWD: a LocalSandbox run in a missing relative cwd records no resolved path, through the spawn tool and the session tool", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vf-root-"));
    try {
      for (const kind of ["spawn", "session"] as const) {
        const { events, trace } = sink();
        const sandbox = new LocalSandbox(root);
        if (kind === "spawn") {
          await createSubagentSpawnTool({ runner: new CommandSubagentRunner(), trace }).execute(payload({ command: "node", args: ["-e", "0"], cwd: REL }), context(sandbox));
        } else {
          const supervisor = new SubagentSupervisor({ runner: new CommandSubagentRunner() });
          const [start] = createSubagentSessionTools({ supervisor, trace });
          const record = await start!.execute(payload({ command: "node", args: ["-e", "0"], cwd: REL }), context(sandbox)) as JsonObject;
          await supervisor.wait(String(record.id)).catch(() => undefined);
        }
        expect(ofKind(events, "subagent.started"), kind).toBeDefined();
        expect(text(events), kind).not.toContain(path.resolve(root, REL));
        expect(text(events), kind).not.toContain(root);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("pin: a supervisor or runner call keeps its events", () => {
  it("TOOL-TRACE-PIN: a supervisor-direct spawn records the command, arguments and working directory in subagent.started", async () => {
    const { events, trace } = sink();
    const supervisor = new SubagentSupervisor({ runner: new CommandSubagentRunner() });
    const profile = { id: "p", name: "P", runtime: "shell", command: COMMAND, args: ["--flag", ARG] } as unknown as SubagentRunInput["profile"];
    const session = await supervisor.start({ task: "t", profile, sandbox: fakeSandbox(), trace, cwd: CWD });
    await supervisor.wait(session.id);
    expect(ofKind(events, "subagent.started")?.data).toMatchObject({ command: COMMAND, args: ["--flag", ARG], cwd: CWD });
    expect(ofKind(events, "subagent.started")?.data).not.toHaveProperty("program");
  });
  it("TOOL-TRACE-PIN: a runner-direct run records the command, arguments and working directory in both events", async () => {
    const { events, trace } = sink();
    const profile = { id: "p", name: "P", runtime: "shell", command: COMMAND, args: ["--flag", ARG] } as unknown as SubagentRunInput["profile"];
    await new CommandSubagentRunner().run({ task: "t", profile, sandbox: fakeSandbox(), trace, cwd: CWD });
    expect(ofKind(events, "subagent.started")?.data).toMatchObject({ command: COMMAND, args: ["--flag", ARG], cwd: CWD });
    expect(ofKind(events, "subagent.finished")?.data).toMatchObject({ command: COMMAND, args: ["--flag", ARG], cwd: CWD });
  });
});
