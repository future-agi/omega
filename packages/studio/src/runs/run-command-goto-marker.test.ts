// The marker `gotoRun` and the list `gotoRuns` are scheduling input: no stream, read or fork response shows them, and planning
// (a fork, a command) reads the goto line's marker from the internal checkpoint so a fork of a checkpoint resumes as the checkpoint does.
// Deterministic native workflow over the real /studio/v1 routes and SQLite; no model, no provider, no network.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join). `resume + goto pre` leaves the run waiting at
// ask again with the marker (arrived joins) on its last checkpoint.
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
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: cast(app), definition: cast(definition) } }
  };
}

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/run-command-goto-marker", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "goto-marker", source: "manifest", secretValues: [], entries: [joinEntry()] } });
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


const WAITED_AT = 2;
const MODES = ["values", "updates", "messages", "custom", "debug", "events", "tasks", "checkpoints"];
/** The marker, the list or what the marker carries, also inside a string (escaped quotes, one level or more): `gotoRun\"`, `ranBeside`, `ready` under `gotoRun`. */
const leaks = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return /gotoRuns?\\*"/.test(text) || /ranBeside/.test(text) || /gotoRun\\*"\s*:\s*\{[^}]*\\*"ready\\*"/.test(text);
};

/** The stream body so far: read until the server ends it or `ms` pass (a thread stream stays open). */
async function readStream(url: string, token: string, ms = 1500): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  let text = "";
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); }
  } catch { /* aborted: the text read so far is the answer */ } finally { clearTimeout(timer); }
  return text;
}

describe("the leak check itself", () => {
  it("sees the marker in plain and escaped forms, and what it carries", () => {
    expect(leaks({ state: { gotoRun: {} } })).toBe(true);
    expect(leaks({ state: { gotoRuns: ["b"] } })).toBe(true);
    expect(leaks(JSON.stringify({ state: { gotoRun: {} } }))).toBe(true);
    expect(leaks(JSON.stringify({ text: JSON.stringify({ state: { gotoRun: {} } }) }))).toBe(true);
    expect(leaks({ x: { ranBeside: ["b"] } })).toBe(true);
    expect(leaks('{"gotoRun":{"ready":["c"]}}')).toBe(true);
    expect(leaks({ state: { nodes: {} }, status: "ready" })).toBe(false);
  });
});

describe("the goto line's marker and list stay out of every stream and read", () => {
  it("the run stream (default and every stream mode) and the thread stream leave out gotoRun and gotoRuns, while the stored line holds the marker", async () => {
    const { command, waitingRun, server, devStore } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, { resume: "yes", goto: "pre" });
    expect(answered.status).toBe(200);
    const runId = (answered.body as unknown as StudioRunView).id;
    const raw = await devStore.runs.get(runId);
    expect(raw!.run.checkpoints.some((checkpoint) => Object.hasOwn(checkpoint.state, "gotoRun"))).toBe(true);
    const base = `${server.url}/studio/v1`;
    const streamed = new Map<string, string>();
    streamed.set("default", await readStream(`${base}/runs/${runId}/stream`, server.token));
    for (const mode of MODES) streamed.set(mode, await readStream(`${base}/runs/${runId}/stream?streamMode=${mode}`, server.token));
    streamed.set("all modes", await readStream(`${base}/runs/${runId}/stream?streamMode=${MODES.join(",")}`, server.token));
    streamed.set("thread", await readStream(`${base}/threads/${thread.id}/stream`, server.token));
    // The worker's own stream carries lifecycle events only; it is read here so no future event of it can hold the line's state.
    streamed.set("dev", await readStream(`${base}/dev/stream`, server.token, 500));
    for (const [name, text] of streamed) {
      if (name !== "dev") expect(text.length, `${name} stream carried frames`).toBeGreaterThan(0);
      expect(leaks(text), `${name} stream`).toBe(false);
    }
    expect(streamed.get("default")).toContain("workflow.checkpointed");
  }, 60_000);
});

describe("a fork of a checkpoint on the goto line resumes as the checkpoint does", () => {
  it("resuming the checkpoint and resuming a fork of it run the same steps", async () => {
    const { client, command, waitingRun, devStore } = await serve();
    const { thread } = await waitingRun();
    const answered = await command(thread.id, { resume: "yes", goto: "pre" });
    const waiting = answered.body as unknown as StudioRunView;
    expect(waiting.status).toBe("waiting");
    const raw = await devStore.runs.get(waiting.id);
    const marked = raw!.run.checkpoints.filter((checkpoint) => checkpoint.phase === "waiting" && Object.hasOwn(checkpoint.state, "gotoRun")).at(-1);
    expect(marked).toBeDefined();
    const resumed = await client.resume(waiting.id, { checkpointId: marked!.id, metadata: { workflowResumes: { ask: "yes" } } });
    const forked = await client.fork(waiting.id, { checkpointId: marked!.id });
    const forkedAt = (await client.getRun(forked.run.id)).checkpoints.at(-1)!;
    const fromFork = await client.resume(forked.run.id, { checkpointId: forkedAt.id, metadata: { workflowResumes: { ask: "yes" } } });
    // A fork replays the waiting step first (it waits again until it is answered), so compare what ran once answered: the nodes that
    // succeeded after the wait at ask, one group per step, in order.
    const shape = (run: StudioRunView) => {
      const groups = new Map<number, string[]>();
      for (const step of run.steps.filter((item) => item.status === "succeeded" && item.superstep > WAITED_AT + 1)) groups.set(step.superstep, [...(groups.get(step.superstep) ?? []), step.nodeId]);
      return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, names]) => names.sort());
    };
    expect(resumed.status).toBe("succeeded");
    expect(fromFork.status).toBe(resumed.status);
    expect(shape(fromFork)).toEqual(shape(resumed));
    expect(leaks(forked)).toBe(false);
  }, 60_000);
});

describe("commands planned on the goto line", () => {
  const counts = (run: StudioRunView) => Object.fromEntries(["pre", "d", "ask", "b", "c", "post"].map((node) => [node, run.steps.filter((step) => step.nodeId === node && step.status === "succeeded").length]));

  it("a plain resume after resume + goto pre gives LangGraph's counts: pre, ask, b and c twice, post once", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun();
    expect((await command(thread.id, { resume: "x", goto: "pre" })).body.status).toBe("waiting");
    const done = await command(thread.id, { resume: "x" });
    expect(done.status).toBe(200);
    expect(counts(done.body as unknown as StudioRunView)).toEqual({ pre: 2, d: 1, ask: 2, b: 2, c: 2, post: 1 });
  }, 60_000);

  it.each<[string, unknown]>([
    ["a second resume + goto", { resume: "x", goto: "pre" }],
    ["a second goto alone", { goto: "pre" }]
  ])("%s is accepted and the run still carries the marker, so no sequence loses it", async (_name, second) => {
    const { client, command, waitingRun, devStore } = await serve();
    const { thread } = await waitingRun();
    const first = await command(thread.id, { resume: "x", goto: "pre" });
    const carried = await command(thread.id, second);
    expect(carried.status, JSON.stringify(carried.body)).toBe(200);
    const run = carried.body as unknown as StudioRunView;
    expect(run.status).toBe("waiting");
    const raw = await devStore.runs.get(run.id);
    expect(raw!.run.checkpoints.filter((checkpoint) => checkpoint.phase === "waiting" && Object.hasOwn(checkpoint.state, "gotoRun")).length).toBeGreaterThan(0);
    // The run the first command left was superseded by the one that carried on.
    expect((await client.getRun((first.body as unknown as StudioRunView).id)).status).toBe("cancelled");
  }, 60_000);
});
