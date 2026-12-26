// Scripted omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof.
// A bridged run whose latest checkpoint waits on an interrupt is answered through the decision path only: Continue
// would send the run's original input as the answer, so it is refused before anything runs or is stored.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { AgentWorkflow } from "@omega/core";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject, type StudioRemoteExecute } from "../worker/remote-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const ENTRY: BridgeDescribedEntry = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

// The scripted child asks one question on a fresh run and finishes on a resume, or asks again with `askAgain`.
// `crash` makes the next attempt's worker exit after the child answered, before Studio settled the attempt.
async function serve(options: { crash?: boolean; askAgain?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-continue-waiting-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history") || url.endsWith("/replay")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    return request.resume === null || options.askAgain === true
      ? sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("interrupt", { value: { question: "Approve?" } }))
      : sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("final", { output: { answered: request.resume } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id } };
  // The shipped remote-app seam, with a scripted worker dispatcher (not process/IPC execution proof).
  const execute: StudioRemoteExecute = async (_generation, attempt) => {
    const crash = options.crash === true;
    options.crash = false;
    const result = await (attempt.from === undefined
      ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
      : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, ...attempt.from }));
    if (crash) throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    return result;
  };
  const project = remoteProject({ root, name: "Bridge continue", source: "manifest", secretValues: [], tracing: "off", entries: [
    { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute);
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: ENTRY.id });
  const started = await client.runOnThread(thread.id, { input: { message: "first message" } }).then(() => undefined, (error: unknown) => error);
  if (started !== undefined && !(started instanceof StudioClientError && started.status === 503)) throw started;
  const first = await client.getRun(devStore.threads.runsOf(thread.id)[0]!);
  return { client, thread, first, requests, devStore, options };
}

const resume = (client: StudioClient, runId: string, checkpointId: string | null | undefined) =>
  client.send("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, { checkpointId, command: { resume: "yes" } });
const continueRun = (client: StudioClient, runId: string) =>
  client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, {});
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
  return error;
}

describe("Continue on a bridged run waiting for an answer (scripted transport)", () => {
  it("refuses Continue at an interrupted resume whose latest checkpoint waits on a new question, before dispatch or any write", async () => {
    const { client, first, requests, devStore, options } = await serve();
    expect(first.status).toBe("waiting");
    Object.assign(options, { crash: true, askAgain: true });
    await expect(resume(client, first.id, first.lastCheckpointId)).rejects.toMatchObject({ status: 503 });
    const before = await client.getRun(first.id);
    expect(before.status).toBe("interrupted");
    expect(before.checkpoints.at(-1)?.phase).toBe("waiting");
    expect(before.lastCheckpointId).not.toBe(first.lastCheckpointId);
    const indexed = devStore.index.get(first.id), stored = await devStore.runs.get(first.id);
    const dispatched = requests.length;

    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "interrupt_pending" } });
    expect(error.message).toContain("answer");
    expect(error.message).toContain("pending question");

    expect(requests).toHaveLength(dispatched);
    expect(await client.getRun(first.id)).toEqual(before);
    expect(devStore.index.get(first.id)).toEqual(indexed);
    expect(await devStore.runs.get(first.id)).toEqual(stored);
  });

  it("refuses Continue when the run's first attempt died after it asked its question", async () => {
    const { client, first, requests, devStore } = await serve({ crash: true });
    expect(first.status).toBe("interrupted");
    expect(first.checkpoints.at(-1)?.phase).toBe("waiting");
    const indexed = devStore.index.get(first.id), stored = await devStore.runs.get(first.id);
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "interrupt_pending" } });
    expect(requests).toHaveLength(1);
    expect(await client.getRun(first.id)).toEqual(first);
    expect(devStore.index.get(first.id)).toEqual(indexed);
    expect(await devStore.runs.get(first.id)).toEqual(stored);
  });

  it("still continues a bridged run interrupted after its waiting checkpoint was answered", async () => {
    const { client, first, requests, options } = await serve();
    options.crash = true;
    await expect(resume(client, first.id, first.lastCheckpointId)).rejects.toMatchObject({ status: 503 });
    const interrupted = await client.getRun(first.id);
    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.checkpoints.at(-1)?.phase).not.toBe("waiting");
    const dispatched = requests.length;
    expect(await continueRun(client, first.id)).toMatchObject({ status: "succeeded" });
    expect(requests).toHaveLength(dispatched + 1);
  });

  it("answering through resume stays the way to carry a waiting bridged run on", async () => {
    const { client, first, requests } = await serve();
    expect(await resume(client, first.id, first.lastCheckpointId)).toMatchObject({ status: "succeeded" });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.resume).not.toBeNull();
  });
});


// The refusal is the bridge's: a native workflow cut off at a waiting checkpoint continues as before (its runner resumes
// the waiting node from durable state, never with the run input as an answer).
describe("Continue on a native workflow interrupted at a waiting checkpoint is unchanged", () => {
  it("continues a native run whose last checkpoint waits on an approval", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const root = await mkdtemp(path.join(tmpdir(), "studio-native-continue-waiting-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workflow: AgentWorkflow = {
      id: "review", name: "Review", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "review", kind: "approval", config: { approvalId: "release", reason: "Check first" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }],
      edges: [{ id: "input-review", source: "input", target: "review" }, { id: "review-final", source: "review", target: "final" }]
    };
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ devStore, fixture: { workflow } });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const waiting = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: "go" });
    expect(waiting.status).toBe("waiting");
    const indexed = devStore.index.get(waiting.id)!;
    expect(indexed.checkpoints.at(-1)?.phase).toBe("waiting");
    devStore.index.start({ ...indexed, executionId: indexed.executionId ?? waiting.id, status: "interrupted" }, undefined);
    expect(await continueRun(client, waiting.id)).toMatchObject({ status: "waiting" });
  });
});
