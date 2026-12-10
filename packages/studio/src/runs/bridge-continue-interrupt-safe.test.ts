// K1 (fi-security RSI-K1-K3-K4-SAFE-ON-FORMS-RULING): Continue at a pending interrupt() never answers it. Scripted
// omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof (fixture class).
// Continue at a pending interrupt gives 409 interrupt_pending naming the pending ids and the answer route; an explicit
// answer must name a pending interrupt id and the head checkpoint it saw; the run's input is never a resume value.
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
async function serve(options: { crash?: boolean; askAgain?: boolean; native?: () => unknown } = {}) {
  const asked = [{ id: "int-a", value: { question: "Approve A?" } }, { id: "int-b", value: { question: "Approve B?" } }];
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
      ? sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("interrupt", { value: asked }))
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
  ] }, 1, execute, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    options.native === undefined ? undefined : (async () => options.native!()) as never);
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
  client.send("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, { checkpointId });
const continueRun = (client: StudioClient, runId: string) =>
  client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, {});
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
  return error;
}


const continueWith = (client: StudioClient, runId: string, body: object) =>
  client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, body);

describe("K1: Continue at a pending interrupt() is safe", () => {
  it("K1-PENDING-409: Continue gives 409 interrupt_pending naming the pending ids and the answer route; nothing runs or changes", async () => {
    const { client, first, requests, devStore } = await serve();
    expect(first.status).toBe("waiting");
    const indexed = devStore.index.get(first.id), stored = await devStore.runs.get(first.id);
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, code: "invalid_run", details: {
      refusal: "interrupt_pending", pendingInterruptIds: ["int-a", "int-b"],
      answerRoute: `/studio/v1/runs/${first.id}/resume`, checkpointId: first.lastCheckpointId } });
    expect(requests).toHaveLength(1);
    expect(devStore.index.get(first.id)).toEqual(indexed);
    expect(await devStore.runs.get(first.id)).toEqual(stored);
  });

  it("K1-ORIGINAL-INPUT-NEVER-RESUME: no dispatch after a refused Continue carries the run input as a resume value", async () => {
    const { client, first, requests } = await serve();
    await refusal(continueRun(client, first.id));
    expect(requests.slice(1)).toEqual([]);
    expect(requests.filter((request) => JSON.stringify(request.resume).includes("first message"))).toEqual([]);
  });

  it("K1-ANSWER-STALE-HEAD-409: an explicit answer on a stale head checkpoint gives 409 and dispatches nothing", async () => {
    const { client, first, requests } = await serve();
    const error = await refusal(continueWith(client, first.id, { checkpointId: "stale-head", answer: { interruptId: "int-a", value: "yes" } }));
    expect(error.status).toBe(409);
    expect(requests).toHaveLength(1);
  });

  it("K1-ANSWER-NOT-PENDING-409: an explicit answer naming an interrupt id that is not pending gives 409", async () => {
    const { client, first, requests } = await serve();
    const error = await refusal(continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-z", value: "yes" } }));
    expect(error).toMatchObject({ status: 409, details: { refusal: "interrupt_not_pending", pendingInterruptIds: ["int-a", "int-b"] } });
    expect(requests).toHaveLength(1);
  });

  it("K1-ANSWER-NEEDS-HEAD: an explicit answer without the head checkpoint id it was fenced on is refused", async () => {
    const { client, first, requests } = await serve();
    const error = await refusal(continueWith(client, first.id, { answer: { interruptId: "int-a", value: "yes" } }));
    expect(error.status).toBe(400);
    expect(requests).toHaveLength(1);
  });

  it("K1-ANSWER-NAMED-RESUMES: an explicit answer naming a pending id on the head resumes with exactly that answer", async () => {
    const { client, first, requests } = await serve();
    const run = await continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } });
    expect(run.status).toBe("succeeded");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]!.resume)).toContain("yes");
    expect(JSON.stringify(requests[1]!.resume)).not.toContain("first message");
  });
});

describe("K1: the native head is read in the same request", () => {
  it("K1-NATIVE-PENDING-409: native interrupts pending where the record shows none give 409 with the native ids, nothing dispatched", async () => {
    let calls = 0;
    const { client, first, requests } = await serve({ native: () => { calls += 1; return { checkpointId: "sdk-1", interruptIds: ["native-q"] }; } });
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, details: { refusal: "interrupt_pending", pendingInterruptIds: ["native-q"] } });
    expect(calls).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("K1-NATIVE-UNREADABLE-FAILS-CLOSED: a failed native head read refuses Continue and dispatches nothing", async () => {
    const { client, first, requests } = await serve({ native: () => ({ status: "failed" }) });
    const error = await refusal(continueRun(client, first.id));
    expect(error).toMatchObject({ status: 409, details: { refusal: "native_head_unreadable" } });
    expect(requests).toHaveLength(1);
  });

  it("K1-NATIVE-ANSWER-HEAD-MOVED-409: an explicit answer is refused when the native head is not the recorded checkpoint", async () => {
    const { client, first, requests } = await serve({ native: () => ({ checkpointId: "sdk-moved", interruptIds: ["int-a"] }) });
    const error = await refusal(continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } }));
    expect(error).toMatchObject({ status: 409, details: { refusal: "native_head_moved" } });
    expect(requests).toHaveLength(1);
  });

  it("K1-NATIVE-ANSWER-NOT-PENDING-409: an answer naming an id the native head no longer holds is refused", async () => {
    const { client, first, requests } = await serve({ native: () => ({ checkpointId: "sdk-1", interruptIds: ["other"] }) });
    const error = await refusal(continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } }));
    expect(error).toMatchObject({ status: 409, details: { refusal: "interrupt_not_pending", pendingInterruptIds: ["other"] } });
    expect(requests).toHaveLength(1);
  });

  it("K1-NATIVE-ANSWER-RESUMES: native head equal to the record with the id pending resumes with that answer", async () => {
    const { client, first, requests } = await serve({ native: () => ({ checkpointId: "sdk-1", interruptIds: ["int-a", "int-b"] }) });
    const run = await continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } });
    expect(run.status).toBe("succeeded");
    expect(requests).toHaveLength(2);
  });
});
