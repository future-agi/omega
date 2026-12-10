// A second goto on a thread: a goto after a goto, with and without an answer, is carried out as LangGraph does (it adds the target to the
// step the thread waits in), not refused. The expected node runs are the ones sdks/python/omega_bridge/fixtures/langgraph-python/goto_oracle.py
// records for the same four sequences on the same graph (checked by scripts/python-fixtures/goto-oracle.test.mjs, core's workflow-goto-oracle-rows).
// Deterministic native workflow over the real /studio/v1 routes and SQLite; no model, no provider, no network.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join).
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { StudioClient, listInterrupts, type StudioRunView } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The fixture takes the project's own types; the test builds them from core's. */
function cast<T>(value: unknown): T { return value as T; }

function entryOf(id: string, definition: ReturnType<typeof defineWorkflow>): StudioProjectEntry {
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: cast(app), definition: cast(definition) } }
  };
}

const answerSchema = { type: "string" };
function joinEntry(): StudioProjectEntry {
  return entryOf("join", defineWorkflow({
    id: "join", name: "join",
    steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), waitStep("ask", { resumeKey: "ask", config: { answerSchema } }),
      decisionStep("b"), decisionStep("c"), outputStep("post")],
    edges: [workflowEdge("input", "pre"), workflowEdge("input", "d"), workflowEdge("pre", "ask"), workflowEdge("ask", "b"), workflowEdge("ask", "c"),
      workflowEdge("b", "post"), workflowEdge("c", "post"), workflowEdge("d", "post")]
  }));
}

/** A graph with nothing beside the wait: input -> a -> ask (waits) -> b -> post. */
function plainEntry(): StudioProjectEntry {
  return entryOf("plain", defineWorkflow({
    id: "plain", name: "plain",
    steps: [inputStep("input"), decisionStep("a"), waitStep("ask", { resumeKey: "ask", config: { answerSchema } }), decisionStep("b"), outputStep("post")],
    edges: [workflowEdge("input", "a"), workflowEdge("a", "ask"), workflowEdge("ask", "b"), workflowEdge("b", "post")]
  }));
}

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/run-command-second-goto", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "second-goto", source: "manifest", secretValues: [], entries: [joinEntry(), plainEntry()] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const command = async (threadId: string, value: unknown) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify({ command: value })
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const waitingRun = async (entryId = "join") => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input: { question: "go?" } });
    expect(run.status).toBe("waiting");
    return { thread, run };
  };
  return { client, command, waitingRun, server, devStore };
}


/**
 * The node runs after the first wait as the oracle counts them, left out for `ask`: a goto that replays the waiting step replaces that
 * step's record of the ask in the thread's run, so the asks are not countable from it (core's workflow-goto-oracle-rows counts them).
 */
function runsAfter(run: StudioRunView, firstSteps: number): { runs: Record<string, number>; waiting: string[] } {
  const counts: Record<string, number> = {};
  for (const step of run.steps.slice(firstSteps)) if (step.status === "succeeded" || step.status === "waiting") counts[step.nodeId] = (counts[step.nodeId] ?? 0) + 1;
  const top = Math.max(...run.steps.filter((step) => step.status === "waiting").map((step) => step.superstep));
  const waiting = run.status !== "waiting" ? [] : [...new Set(run.steps.filter((step) => step.status === "waiting" && step.superstep === top).map((step) => step.nodeId))].sort();
  delete counts.ask;
  return { runs: Object.fromEntries(Object.entries(counts).sort()), waiting };
}

describe("a second goto on a thread", () => {
  it.each<[string, unknown, unknown, Record<string, number>]>([
    ["goto pre, then goto pre again", { goto: "pre" }, { goto: "pre" }, { pre: 1 }],
    ["goto pre, then resume and goto pre", { goto: "pre" }, { resume: "x", goto: "pre" }, { b: 1, c: 1, pre: 1 }],
    ["goto pre, then goto d", { goto: "pre" }, { goto: "d" }, { d: 1, pre: 1 }],
    ["resume and goto pre, then goto pre", { resume: "x", goto: "pre" }, { goto: "pre" }, { b: 1, c: 1, pre: 2 }]
  ])("%s: accepted, the run waits at ask, and the node runs match LangGraph's", async (_name, first, second, expected) => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun();
    const one = await command(thread.id, first);
    expect(one.status).toBe(200);
    const two = await command(thread.id, second);
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(runsAfter(two.body as unknown as StudioRunView, run.steps.length)).toEqual({ runs: expected, waiting: ["ask"] });
  }, 60_000);

  it("a goto with no answer after a goto leaves one pending interrupt, and each plain answer after it asks once more until the join runs", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun();
    await command(thread.id, { goto: "pre" });
    const second = await command(thread.id, { goto: "pre" });
    expect(second.status).toBe(200);
    const waiting = second.body as unknown as StudioRunView;
    expect((await listInterrupts(client, { runId: waiting.id })).interrupts.filter((row) => row.status === "pending")).toHaveLength(1);
    // LangGraph answers the wait and then waits again at the ask that the second pre carried to the next step.
    const answered = await command(thread.id, { resume: "x" });
    expect(answered.status).toBe(200);
    const again = answered.body as unknown as StudioRunView;
    expect(runsAfter(again, run.steps.length)).toEqual({ runs: { b: 1, c: 1, pre: 1 }, waiting: ["ask"] });
    expect((await listInterrupts(client, { runId: again.id })).interrupts.filter((row) => row.status === "pending")).toHaveLength(1);
    const done = await command(thread.id, { resume: "y" });
    expect(done.status).toBe(200);
    const finished = done.body as unknown as StudioRunView;
    expect(finished.status).toBe("succeeded");
    expect(runsAfter(finished, run.steps.length)).toEqual({ runs: { b: 2, c: 2, post: 1, pre: 1 }, waiting: [] });
  }, 60_000);

  it("a state write after a goto of the waiting node alone is planned from the checkpoint before the goto, so the goto is dropped", async () => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("plain");
    expect((await command(thread.id, { goto: "ask" })).status).toBe(200);
    const written = await command(thread.id, { resume: "x", update: { note: "written" } });
    expect(written.status, JSON.stringify(written.body)).toBe(200);
    expect(runsAfter(written.body as unknown as StudioRunView, run.steps.length)).toEqual({ runs: { b: 1, post: 1 }, waiting: [] });
  }, 60_000);

  it("a state write after a goto alone is refused when another node finished beside the wait", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun();
    expect((await command(thread.id, { goto: "pre" })).status).toBe(200);
    const written = await command(thread.id, { resume: "x", update: { note: "written" } });
    expect(written.status).toBe(422);
    expect((written.body as { error: { code: string } }).error.code).toBe("invalid_decision");
  }, 60_000);
});
