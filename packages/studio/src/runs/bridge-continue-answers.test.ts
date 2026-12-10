// Scripted omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof.
// An answer-resume whose attempt was interrupted before the run left its waiting checkpoint records the answers it sent,
// but Continue does not re-send them: Studio cannot show the native thread is still at that question. Continue at a
// waiting checkpoint stays refused (it would otherwise send the run's original input, or a stale answer).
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

// The scripted child asks one question on a fresh run and finishes on a resume, or asks again with `askAgain`, or with
// `midway` only reports progress (no checkpoint) before the worker exits. `crash` makes the next attempt's worker exit
// after the child's stream ended, before Studio settled the attempt.
async function serve(options: { crash?: boolean; askAgain?: boolean; midway?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-continue-waiting-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  const resumedWith: unknown[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/history") || url.endsWith("/replay")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    if (request.resume !== null && options.midway === true) {
      // The child reports progress and is still working when its worker goes away: the stream never ends.
      options.midway = false;
      const progress = new TextEncoder().encode(frame("update", { node: "ask", data: { event: "graph_update" } }));
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(progress); } }),
        { headers: { "content-type": "text/event-stream" } });
    }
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
    resumedWith.push(attempt.from === undefined ? undefined : attempt.input);
    const midway = options.midway === true;
    let evented!: () => void;
    const firstEvent = new Promise<void>((resolve) => { evented = resolve; });
    const onEvent: typeof attempt.options.onEvent = (event) => { evented(); attempt.options.onEvent?.(event); };
    const result = attempt.from === undefined
      ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
      : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, onEvent, ...attempt.from });
    // midway: the worker exits once the attempt's first event was recorded, before the child reached a checkpoint.
    if (crash) { await (midway ? firstEvent : result.catch(() => undefined)); throw new StudioWorkerExited(12345, null, "SIGKILL", "exit"); }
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
  return { client, thread, first, requests, resumedWith, devStore, options };
}

const answer = (client: StudioClient, runId: string, checkpointId: string, value: unknown) =>
  client.send("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/resume`,
    { checkpointId, metadata: { workflowResumes: { [`langgraph:${checkpointId}`]: value } } });
const continueRun = (client: StudioClient, runId: string) =>
  client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, {});
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
  return error;
}

describe("Continue after an interrupted answer-resume of a bridged run (scripted transport)", () => {
  it("records the sent answers but refuses Continue, since the native thread may already be past that question", async () => {
    const { client, first, requests, devStore, options } = await serve();
    expect(first.status).toBe("waiting");
    const at = first.lastCheckpointId!;
    Object.assign(options, { crash: true, midway: true });
    await expect(answer(client, first.id, at, "yes")).rejects.toMatchObject({ status: 503 });
    expect(requests.at(-1)!.resume).toBe("yes");
    const interrupted = await client.getRun(first.id);
    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.lastCheckpointId).toBe(at);
    expect(interrupted.checkpoints.at(-1)?.phase).toBe("waiting");
    expect(devStore.index.get(first.id)!.input.metadata?.studioLangGraphAnswers).toEqual({ checkpointId: at, keys: [`langgraph:${at}`] });
    const dispatched = requests.length;
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "interrupt_pending" } });
    expect(requests).toHaveLength(dispatched);
  });

  it("still refuses when the interrupted attempt went on to wait at a new checkpoint (its answers were for the old one)", async () => {
    const { client, first, requests, options } = await serve();
    Object.assign(options, { crash: true, askAgain: true });
    await expect(answer(client, first.id, first.lastCheckpointId!, "yes")).rejects.toMatchObject({ status: 503 });
    const before = await client.getRun(first.id);
    expect(before.status).toBe("interrupted");
    expect(before.lastCheckpointId).not.toBe(first.lastCheckpointId);
    const dispatched = requests.length;
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "interrupt_pending" } });
    expect(requests).toHaveLength(dispatched);
  });

  it("still refuses when nothing answered the waiting checkpoint", async () => {
    const { client, first, requests } = await serve({ crash: true });
    expect(first.status).toBe("interrupted");
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "interrupt_pending" } });
    expect(requests).toHaveLength(1);
  });

  it("does not let a resume request set the recorded answers itself", async () => {
    const { client, first, requests } = await serve();
    await expect(client.send("POST", `/studio/v1/runs/${encodeURIComponent(first.id)}/resume`, {
      checkpointId: first.lastCheckpointId,
      metadata: { studioLangGraphAnswers: { checkpointId: first.lastCheckpointId, keys: [`langgraph:${first.lastCheckpointId}`] } }
    })).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(1);
  });
});
