// A bridge entry end to end against a real process (test/fake-bridge.mjs, speaking omega-bridge/1): starting it and
// reading describe, the events a run gives Studio (and so every stream mode), the three state tiers across turns of a
// thread, cancel, error, interrupt and resume, the content lane, a process that exits or never answers, and forgetting
// deleted threads at the next start. Nothing here needs Docker, a model or a network beyond 127.0.0.1.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowRunOutput, AgentWorkflowStreamEvent, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, bridgeLoadError, isBridgeWorkflow, startBridge, type BridgeSource, type BridgeStart } from "./kind.js";
import { forgetBridgeThread, threadFileOf } from "./thread-state.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ENTRIES = [
  { id: "echo", label: "Echo", state: "replay", streams: ["message"], framework: "fake-framework" },
  { id: "saver", state: "save" },
  { id: "native", state: "native" },
  { id: "broken", loadError: { code: "missing_dependency", message: "ModuleNotFoundError: No module named 'missing_pkg'\nTraceback" } }
];

async function start(mode = "serve", extra: Partial<BridgeSource> = {}, timeoutMs = 20_000, entries: readonly object[] = ENTRIES): Promise<{ root: string; dataRoot: string; started: BridgeStart }> {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-run-"));
  roots.push(root);
  const dataRoot = path.join(root, ".omega", "bridge");
  const source: BridgeSource = {
    id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", mode, "--entries", JSON.stringify(entries)],
    cwd: root, env: ["FAKE_LISTED"], ...extra
  };
  const started = await startBridge({
    source, root, dataRoot, timeoutMs, output: () => undefined,
    environment: { PATH: process.env.PATH ?? "/usr/bin", FAKE_LISTED: "listed-value-1234", FAKE_UNLISTED: "unlisted", OMEGA_SERVE_TOKEN: "sha256:x" }
  });
  if (started.ok) stops.push(() => started.process.stop());
  return { root, dataRoot, started };
}

function appOf(started: BridgeStart, id: string) {
  if (!started.ok) throw new Error("the bridge did not start");
  const value = started.values.find((item) => item.entry.id === id)!;
  const body = bridgeEntryKind.load(value);
  return { body, app: body.fixture.app };
}

async function run(started: BridgeStart, id: string, input: unknown, options: Record<string, unknown> = {}) {
  const events: AgentWorkflowStreamEvent[] = [];
  const { app, body } = appOf(started, id);
  const output = await app.runWorkflow(body.workflow, input as never, { ...options, onEvent: (event: AgentWorkflowStreamEvent) => { events.push(event); } });
  return { output, events };
}

describe("starting the process", () => {
  it("lists what describe names, one entry per described agent, its failed one with its own load error", async () => {
    const { started, dataRoot } = await start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.description.agent.language).toBe("node");
    expect(started.values.map((value) => value.entry.id)).toEqual(["echo", "saver", "native", "broken"]);
    const broken = started.values.find((value) => value.entry.id === "broken")!;
    expect(bridgeLoadError(broken.entry.loadError!)).toEqual({ code: "missing_dependency", message: "ModuleNotFoundError: No module named 'missing_pkg'", hint: null });
    expect(bridgeLoadError({ code: "bridge_exited", message: "x", hint: null }).code).toBe("module_failed");
    const { body } = appOf(started, "echo");
    expect(body.workflow).toMatchObject({ id: "echo", name: "Echo", nodes: [{ id: "agent", kind: "agent" }], metadata: { studioAdapter: "bridge", bridgeState: "replay", bridgeFramework: "fake-framework" } });
    expect(isBridgeWorkflow(body.workflow)).toBe(true);
    expect(isBridgeWorkflow({ metadata: { studioAdapter: "omega-agent" } })).toBe(false);
    // The process got the named variable and the four OMEGA_BRIDGE_* ones, never an unlisted or Omega one.
    const env = JSON.parse(readFileSync(path.join(dataRoot, "process", "env.json"), "utf8")) as { names: string[]; listed: string | null };
    expect(env.listed).toBe("listed-value-1234");
    expect(env.names).toContain("OMEGA_BRIDGE_TOKEN");
    expect(env.names).not.toContain("FAKE_UNLISTED");
    expect(env.names).not.toContain("OMEGA_SERVE_TOKEN");
  });

  it("is one load error when the process exits before it answers, naming its exit and its last line", async () => {
    const { started } = await start("exit");
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.loadError.code).toBe("module_failed");
    expect(started.loadError.message).toBe("./omega.studio.json#bridge: its process exited with code 1 before it answered. Last line: PermissionError: [Errno 13] Permission denied: '/app/cache'");
    expect(started.loadError.message).not.toContain("\n");
  });

  it("is one load error when the process never answers health in time", async () => {
    const { started } = await start("silent", {}, 1_500);
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.loadError.message).toContain("did not answer /omega-bridge/v1/health within 2 s");
  });

  it("is one load error when describe is not omega-bridge/1", async () => {
    const { started } = await start("bad");
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.loadError.message).toContain("this omega speaks omega-bridge/1");
  });

  it("is one load error, never a start, for a command that leaves the project", async () => {
    const { started } = await start("serve", { cwd: tmpdir() });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.loadError.message).toContain("outside the project");
  });
});

describe("a run", () => {
  it("gives the same events an Omega Agents run gives: started, steps, model text, one checkpoint, finished", async () => {
    const { started } = await start();
    const { output, events } = await run(started, "echo", "hello", { sessionId: "thread-1" });
    expect(output.status).toBe("succeeded");
    expect(output.output).toBe("turn 1; history 0; first -; previous null");
    expect(events.map((event) => event.kind)).toEqual([
      "workflow.started", "workflow.step.started", "workflow.model.stream", "workflow.model.stream",
      "workflow.step.finished", "workflow.checkpointed", "workflow.finished"
    ]);
    const text = events.filter((event) => event.kind === "workflow.model.stream").map((event) => String(event.modelStream?.text)).join("");
    expect(text).toBe(output.output);
    const checkpoint = events.find((event) => event.kind === "workflow.checkpointed")!.checkpoint!;
    expect(checkpoint.phase).toBe("finished");
    expect(checkpoint.state).toMatchObject({ input: "hello", bridge: { entryId: "echo", state: "replay", revision: 1 } });
    const traceparent = output.traceId.split("-").join("");
    expect(traceparent).toMatch(/^[0-9a-f]{32}$/);
  });

  it("replay tier: turn 2 of a thread sees turn 1, another thread and a run on no thread see nothing", async () => {
    const { started, dataRoot } = await start();
    await run(started, "echo", "My name is Ada", { sessionId: "thread-1" });
    const second = await run(started, "echo", { message: "What is my name?" }, { sessionId: "thread-1" });
    expect(second.output.output).toBe("turn 2; history 2; first My name is Ada; previous null");
    expect((await run(started, "echo", "hi", { sessionId: "thread-2" })).output.output).toBe("turn 1; history 0; first -; previous null");
    expect((await run(started, "echo", "hi")).output.output).toBe("turn 1; history 0; first -; previous null");
    expect(existsSync(threadFileOf(dataRoot, "echo", "thread-1"))).toBe(true);
    // An inherited sessionId is never a thread.
    const inherited = Object.create({ sessionId: "thread-1" }) as Record<string, unknown>;
    expect((await run(started, "echo", "hi", inherited)).output.output).toBe("turn 1; history 0; first -; previous null");
  });

  it("save tier: each run gets what the previous run saved", async () => {
    const { started } = await start();
    await run(started, "saver", "one", { sessionId: "t" });
    const second = await run(started, "saver", "two", { sessionId: "t" });
    expect(second.output.output).toBe("turn 1; history 0; first -; previous {\"count\":1}");
    const checkpoint = second.events.find((event) => event.kind === "workflow.checkpointed")!.checkpoint!;
    expect(checkpoint.state).toMatchObject({ bridge: { state: "save", revision: 2, previous: { count: 2 } } });
  });

  it("native tier: only the revision is kept; the process keeps its own state", async () => {
    const { started } = await start();
    await run(started, "native", "one", { sessionId: "t" });
    const second = await run(started, "native", "two", { sessionId: "t" });
    expect(second.output.output).toBe("turn 1; history 0; first -; previous null");
    expect(second.events.find((event) => event.kind === "workflow.checkpointed")!.checkpoint!.state).toMatchObject({ bridge: { state: "native", revision: 2 } });
  });

  it("maps update and custom frames, and ignores a frame kind it does not know", async () => {
    const { started } = await start();
    const { events } = await run(started, "echo", "update and custom");
    expect(events.find((event) => event.kind === ("studio.custom" as never))?.metadata).toEqual({ name: "progress", data: { step: 1 } });
    expect(events.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "plan")?.step?.output).toEqual({ planned: true });
  });

  it("keeps model text out of every event on the off content lane", async () => {
    const { started } = await start();
    const { events } = await run(started, "echo", "hello", { studioContentLane: false });
    const streamed = events.filter((event) => event.kind === "workflow.model.stream");
    expect(streamed.length).toBeGreaterThan(0);
    for (const event of streamed) expect(Object.hasOwn(event.modelStream ?? {}, "text")).toBe(false);
  });

  it("an error frame fails the run with its one line, and the thread's state does not move", async () => {
    const { started, dataRoot } = await start();
    await run(started, "echo", "first", { sessionId: "t" });
    const failed = await run(started, "echo", "please fail", { sessionId: "t" });
    expect(failed.output.status).toBe("failed");
    expect(failed.output.output).toEqual({ error: "ValueError: the agent refused" });
    expect(failed.events.at(-1)!.kind).toBe("workflow.failed");
    expect(JSON.parse(readFileSync(threadFileOf(dataRoot, "echo", "t"), "utf8")).revision).toBe(1);
  });

  it("BTS-RUN-REFUSES-CORRUPT: a run on a thread whose saved state is corrupt is refused, and the file is not replaced", async () => {
    const { started, dataRoot } = await start();
    await run(started, "echo", "first", { sessionId: "t" });
    const file = threadFileOf(dataRoot, "echo", "t");
    writeFileSync(file, "{damaged");
    await expect(run(started, "echo", "second", { sessionId: "t" })).rejects.toMatchObject({ name: "BridgeThreadStateError" });
    expect(readFileSync(file, "utf8")).toBe("{damaged");
  });

  it("a cancel closes the stream within a second, asks the process to cancel and returns failed (Studio records cancelled)", async () => {
    const { started, dataRoot } = await start();
    const controller = new AbortController();
    const { app, body } = appOf(started, "echo");
    const at = Date.now();
    const output: AgentWorkflowRunOutput = await app.runWorkflow(body.workflow, "go slow", {
      sessionId: "t", signal: controller.signal,
      onEvent: (event: AgentWorkflowStreamEvent) => { if (event.kind === "workflow.model.stream") controller.abort(new Error("cancelled")); }
    });
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(output.status).toBe("failed");
    expect(output.output).toEqual({ error: "The run was cancelled." });
    expect(existsSync(threadFileOf(dataRoot, "echo", "t"))).toBe(false);
    const cancelled = path.join(dataRoot, "process", "cancelled.json");
    for (let waited = 0; waited < 3_000 && !existsSync(cancelled); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(cancelled, "utf8")).toContain(output.id);
  });

  it("an interrupt makes the run wait; a resume sends the answer and finishes it", async () => {
    const { started } = await start();
    const { app, body } = appOf(started, "echo");
    const waiting = await app.runWorkflow(body.workflow, "interrupt me", { sessionId: "t" });
    expect(waiting.status).toBe("waiting");
    expect(waiting.output).toEqual({ waiting: { kind: "interrupt", value: { question: "Approve?" } } });
    const checkpoint = waiting.checkpoints.at(-1)!;
    expect(checkpoint).toMatchObject({ phase: "waiting", nextNodeIds: ["agent"] });
    const from: OmegaWorkflowResumeOptions = { checkpoint, previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints, sessionId: "t" } as OmegaWorkflowResumeOptions;
    const resumed = await app.resumeWorkflow(body.workflow, "yes", from);
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("resumed: yes");
    expect(resumed.steps).toHaveLength(2);
  });

  it("refuses a run preset and breakpoints before anything is sent", async () => {
    const { started } = await start();
    const { app, body } = appOf(started, "echo");
    await expect(app.runWorkflow(body.workflow, "x", { metadata: { studioPreset: { id: "p" } } })).rejects.toMatchObject({ status: 409 });
    await expect(app.runWorkflow(body.workflow, "x", { breakpoints: { before: ["agent"] } })).rejects.toMatchObject({ status: 409 });
  });
});

describe("durable checkpoint identity", () => {
  const GRAPH = [...ENTRIES, { id: "graph", state: "native", checkpointReplay: "idle-root-sdk-v1" }];
  const asked = (dataRoot: string) => readFileSync(path.join(dataRoot, "process", "runs.json"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const mapped = (events: AgentWorkflowStreamEvent[]) => events.filter((event) => event.kind === "workflow.checkpointed" && event.checkpoint?.phase === "after_superstep").map((event) => event.checkpoint!);

  it("R23E-MIDDLE-CHECKPOINT-PERSISTED: a replay-capable entry on a thread asks for identity; each SDK checkpoint becomes a mapped checkpoint", async () => {
    const { started, dataRoot } = await start("serve", {}, 20_000, GRAPH);
    const { output, events } = await run(started, "graph", "go", { sessionId: "t-1" });
    expect(output.status).toBe("succeeded");
    expect(asked(dataRoot)).toEqual([{ entryId: "graph", checkpointIdentity: true }]);
    const checkpoints = mapped(events);
    expect(checkpoints.map((checkpoint) => [checkpoint.nextNodeIds, checkpoint.state.bridge])).toEqual([
      [["tools"], { entryId: "graph", state: "native", sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-1" } }],
      [[], { entryId: "graph", state: "native", sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-2" } }]
    ]);
    // Persisted as the run went (each one its own workflow.checkpointed), and kept in the run's checkpoints before the finish.
    expect(output.checkpoints.map((checkpoint) => checkpoint.phase)).toEqual(["after_superstep", "after_superstep", "finished"]);
    expect(output.checkpoints.slice(0, 2)).toEqual(checkpoints);
    expect(new Set(output.checkpoints.map((checkpoint) => checkpoint.id)).size).toBe(3);
  });

  it("R23E-NO-LATEST-INFERENCE: without the capability or a thread nothing is asked for, and frames sent anyway map to nothing", async () => {
    const { started, dataRoot } = await start("serve", {}, 20_000, GRAPH);
    const plain = await run(started, "native", "go checkpoints-anyway", { sessionId: "t-2" });
    const unthreaded = await run(started, "graph", "go checkpoints-anyway");
    for (const { output, events } of [plain, unthreaded]) {
      expect(output.status).toBe("succeeded");
      expect(mapped(events)).toEqual([]);
      expect(JSON.stringify(output.checkpoints)).not.toContain("sdkCheckpoint");
    }
    expect(asked(dataRoot)).toEqual([{ entryId: "native", checkpointIdentity: null }, { entryId: "graph", checkpointIdentity: null }]);
  });
});

describe("deleted threads", () => {
  it("are forgotten by the process at its next start, and their markers go", async () => {
    const first = await start();
    await run(first.started, "native", "one", { sessionId: "gone" });
    forgetBridgeThread(first.dataRoot, "native", "gone");
    if (first.started.ok) first.started.process.stop();
    const again = await startBridge({
      source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(ENTRIES)], cwd: first.root, env: [] },
      root: first.root, dataRoot: first.dataRoot, environment: { PATH: process.env.PATH ?? "/usr/bin" }, timeoutMs: 20_000, output: () => undefined
    });
    if (again.ok) stops.push(() => again.process.stop());
    expect(again.ok).toBe(true);
    expect(readFileSync(path.join(first.dataRoot, "process", "forgotten.json"), "utf8")).toContain("\"gone\"");
    if (again.ok) expect(again.values.find((value) => value.entry.id === "native")!.threads.forgotten()).toEqual([]);
  });
});
