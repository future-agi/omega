// A native goto's targets re-run as LangGraph's do: a target is an extra task of the step that resumes the waiting node, it does not
// use up the trigger it would have run on, and its outgoing edges trigger nodes that already ran. Deterministic native workflows over
// the real /studio/v1 routes and SQLite; no model, no provider, no network.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join). The first run stops at ask.
// LangGraph 1.2.22 (the version the python fixture lock pins), the same graph with START in place of `input`, InMemorySaver; a scratch run
// recorded, per step after the resume, the nodes that ran (a goto alone, with no resume, leaves the waiting node waiting and runs the goto's nodes beside it):
//   resume                      [ask] [b c] [post]
//   resume + goto d             [ask d] [b c] [post]
//   resume + goto post          [ask post] [b c] [post]          post twice
//   resume + goto b             [ask b] [b c] [post]             b twice
//   resume + goto pre           [ask pre] [b c, ask waits again] the run waits at ask again, post does not run
//   resume + goto [d, post]     [ask d post] [b c] [post]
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

function joinEntry(): StudioProjectEntry {
  const definition = defineWorkflow({
    id: "join", name: "join",
    steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }),
      decisionStep("b"), decisionStep("c"), outputStep("post")],
    edges: [workflowEdge("input", "pre"), workflowEdge("input", "d"), workflowEdge("pre", "ask"), workflowEdge("ask", "b"), workflowEdge("ask", "c"),
      workflowEdge("b", "post"), workflowEdge("c", "post"), workflowEdge("d", "post")]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "join", kind: "workflow", label: "join", source: { module: "./entries/join.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/run-command-goto-rerun", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "goto-rerun", source: "manifest", secretValues: [], entries: [joinEntry()] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const command = async (threadId: string, value: unknown) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify({ command: value })
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const waitingRun = async () => {
    const thread = await client.createThread({ entryId: "join" });
    const run = await client.runOnThread(thread.id, { input: { question: "go?" } });
    expect(run.status).toBe("waiting");
    return { thread, run };
  };
  return { client, command, waitingRun, server, devStore };
}

/** The nodes that succeeded in each step from `from` on, each step's names sorted, in step order. */
function afterResume(run: StudioRunView, from: number): string[][] {
  const steps = run.steps.filter((step) => step.status === "succeeded" && step.superstep >= from);
  const bySuperstep = new Map<number, string[]>();
  for (const step of steps) bySuperstep.set(step.superstep, [...(bySuperstep.get(step.superstep) ?? []), step.nodeId]);
  return [...bySuperstep.entries()].sort((a, b) => a[0] - b[0]).map(([, names]) => names.sort());
}

const WAITED_AT = 2; // input is step 0; pre and d run in step 1; ask waits in step 2.

describe("a native goto's targets re-run as LangGraph's do", () => {
  it.each<[string, unknown, string[][]]>([
    ["no goto (control)", undefined, [["ask"], ["b", "c"], ["post"]]],
    ["goto d: it runs beside ask and the join runs once", "d", [["ask", "d"], ["b", "c"], ["post"]]],
    ["goto post: it runs beside ask, and again once b and c are in", "post", [["ask", "post"], ["b", "c"], ["post"]]],
    ["goto b: it runs beside ask, and again as ask's successor", "b", [["ask", "b"], ["b", "c"], ["post"]]],
    ["goto d and post", ["d", "post"], [["ask", "d", "post"], ["b", "c"], ["post"]]]
  ])("%s", async (_name, goto, expected) => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, goto === undefined ? { resume: "yes" } : { resume: "yes", goto });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.status).toBe("succeeded");
    expect(afterResume(carried, WAITED_AT)).toEqual(expected);
  }, 30_000);

  it("goto pre: pre runs beside ask and triggers ask again; the run waits at ask again and post does not run", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, { resume: "yes", goto: "pre" });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.status).toBe("waiting");
    expect(afterResume(carried, WAITED_AT)).toEqual([["ask", "pre"], ["b", "c"]]);
    expect(carried.steps.filter((step) => step.nodeId === "ask" && step.status === "waiting").map((step) => step.superstep)).toEqual([WAITED_AT + 1]);
    expect(carried.steps.some((step) => step.nodeId === "post")).toBe(false);
    expect((await listInterrupts(client, { runId: carried.id })).interrupts.filter((row) => row.status === "pending")).toHaveLength(1);
  }, 30_000);
});

describe("gotoRuns is scheduling input: no read shows it, and a fork does not carry it", () => {
  const leaks = (value: unknown) => JSON.stringify(value).includes("gotoRuns");

  it("POST runs command, GET run, GET run checkpoints and GET thread history leave gotoRuns out", async () => {
    const { client, command, waitingRun, server } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, { resume: "yes", goto: "b" });
    expect(answered.status).toBe(200);
    const runId = (answered.body as unknown as StudioRunView).id;
    expect(leaks(answered.body)).toBe(false);
    const get = async (suffix: string) => (await fetch(`${server.url}/studio/v1${suffix}`, { headers: { authorization: `Bearer ${server.token}` } })).json();
    expect(leaks(await get(`/runs/${runId}`))).toBe(false);
    expect(leaks(await get(`/runs/${runId}/checkpoints`))).toBe(false);
    expect(leaks(await get(`/threads/${thread.id}/history`))).toBe(false);
    expect(leaks(await client.getRun(runId))).toBe(false);
  }, 30_000);

  it("a fork from the goto's synthetic checkpoint holds no gotoRuns, so a resume from it does not schedule the goto's nodes again", async () => {
    const { client, command, waitingRun, devStore } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, { resume: "yes", goto: "b" });
    const runId = (answered.body as unknown as StudioRunView).id;
    const raw = await devStore.runs.get(runId);
    const synthetic = raw!.run.checkpoints.find((checkpoint) => Object.hasOwn(checkpoint.state, "gotoRuns"));
    expect(synthetic).toBeDefined();
    const forked = await client.fork(runId, { checkpointId: synthetic!.id });
    expect(leaks(forked)).toBe(false);
    const stored = await devStore.runs.get(forked.run.id);
    expect(stored!.run.checkpoints.some((checkpoint) => Object.hasOwn(checkpoint.state, "gotoRuns"))).toBe(false);
  }, 30_000);
});
