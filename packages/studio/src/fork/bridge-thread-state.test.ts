// Scripted omega-bridge/1 transport, real Studio routes + SQLite; NOT real LangGraph execution proof.
// Wire fixtures follow sdks/python/omega_bridge/bootstrap.py Handler.emit/execute (lines 122-172) and registry.validate_frame:
// adapters/langgraph.py:577-593,707-710 edits emit checkpoint {checkpointId,next}, then final {output};
// validation emits error {message,code:"invalid_state_update"}, never an update/node frame.
// Ordinary updates follow adapters/langgraph.py:639-647: data is {event:"graph_update"}, not native node values.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { scriptedModel } from "@omega/core/testing";
import { workflowRunClaimId } from "@omega/core";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread, threadsBeingAdmitted } from "../threads/thread-admission.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioRemoteAttempt, StudioRemoteExecute } from "../worker/attempts.js";

const cleanups: Array<() => Promise<void>> = [];
type NativeRow = { checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: string; next: string[]; values: Record<string, unknown> };
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const ENTRY: BridgeDescribedEntry & { stateEdit: "native-update-only-v1" } = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function serve(options: {
  capability?: boolean; childBusy?: boolean; malformedIdentity?: boolean; remote?: boolean; interrupted?: boolean; configurable?: Record<string, string>;
  stateEditCapability?: boolean; withoutReplay?: boolean; framework?: string; resumeBusy?: boolean; crashAfterEdit?: boolean; historyBusy?: boolean; timeoutFirstEdit?: boolean; timeoutFirstResume?: boolean;
  reached?: ReturnType<typeof barrier>; hold?: ReturnType<typeof barrier>;
  /** Native history rows (newest first) by subgraph namespace; a namespace not listed answers the bridge's fixed 500. */
  subgraphs?: Record<string, NativeRow[]>;
  /** The project's secret values, and what the root graph holds beside its count. */
  secrets?: string[]; holds?: Record<string, unknown>;
  /** What the thread shows as open (native_pending_interrupts of adapters/langgraph.py); the run then asks under the id int-a. */
  open?: (head: string) => { checkpoint_id: string | null; interrupts: Array<{ id: string }>; edited_head?: string } | undefined
} = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-native-state-edit-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  const historyRequests: Array<{ entryId: string; limit: number; checkpoint_ns?: string; snapshot?: boolean; checkpoint_id?: string }> = [];
  const replayRequests: Array<{ entryId: string; checkpointId: string }> = [];
  const nativeHistory: NativeRow[] = [];
  let nodesRun = 0, nativeHead = 0, proofTimeouts = 0, resumeProofTimeouts = 0;
  const remember = (next: string[], values: Record<string, unknown>, ns = "") => {
    const parent = nativeHead === 0 ? null : `sdk-${nativeHead}`;
    nativeHead += 1;
    nativeHistory.unshift({ checkpoint_id: `sdk-${nativeHead}`, parent_checkpoint_id: parent, checkpoint_ns: ns, next, values });
  };
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/pending-interrupts")) {
      const open = options.open?.(`sdk-${nativeHead}`);
      return open === undefined ? Response.json({ error: "pending_interrupts_failed" }, { status: 500 }) : Response.json(open);
    }
    // bootstrap.py:289-350 replies with exactly entryId/threadId/checkpoints; langgraph.py:768-780 shapes each row.
    if (url.endsWith("/history")) {
      const request = JSON.parse(String(init.body)) as { entryId: string; limit: number; checkpoint_ns?: string };
      historyRequests.push(request);
      if (options.historyBusy) return Response.json({ error: "thread_busy" }, { status: 409 });
      const threadId = decodeURIComponent(new URL(url).pathname.split("/").at(-2)!);
      if (request.checkpoint_ns !== undefined && options.subgraphs !== undefined) {
        const rows = options.subgraphs[request.checkpoint_ns];
        if (rows === undefined) return Response.json({ error: "checkpoint_history_failed" }, { status: 500 });
        return Response.json({ entryId: request.entryId, threadId, checkpoints: rows.slice(0, request.limit) });
      }
      return Response.json({ entryId: request.entryId, threadId,
        checkpoints: nativeHistory.filter(row => row.checkpoint_ns === (request.checkpoint_ns ?? "")).slice(0, request.limit) });
    }
    if (url.endsWith("/replay")) {
      replayRequests.push(JSON.parse(String(init.body)) as { entryId: string; checkpointId: string });
      nodesRun += 1;
      remember([], { replayed: true });
      // langgraph.py:870-879 replay emits graph_update observations and root identity frames, then final.
      return sse(frame("update", { node: "native_two", data: { event: "graph_update" } })
        + frame("checkpoint", { checkpointId: `sdk-${nativeHead}`, next: [] }) + frame("final", { output: { replayed: true } }));
    }
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const fields = request.resume !== null && typeof request.resume === "object" && !Array.isArray(request.resume)
      ? request.resume.__omega_command__ : undefined;
    if (fields !== undefined && fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
      options.reached?.release();
      await options.hold?.promise;
      if (options.childBusy) return Response.json({ error: "thread_busy" }, { status: 409 });
      // The adapter's answer to an edit whose pause proof ran out of time: nothing was written (langgraph.py _PAUSE_PROOF_TIMEOUT_MESSAGE).
      if (options.timeoutFirstEdit && proofTimeouts++ === 0) {
        return sse(frame("error", { message: "The LangGraph pause could not be checked in time; nothing was changed, so the same request can be sent again", code: "pause_proof_timeout" }));
      }
      const update = fields.update as Record<string, unknown>;
      if (fields.as_node === "missing" || Object.hasOwn(update, "unknown")) {
        // A nested graph names its own fields (langgraph.py _edit_subgraph_state).
        return sse(frame("error", { message: typeof fields.checkpoint_ns === "string" ? "This nested graph has no such field. It has: count." : "Invalid LangGraph state update, node or checkpoint", code: "invalid_state_update" }));
      }
      remember(["native_two"], { count: update.count, edited: true }, typeof fields.checkpoint_ns === "string" ? fields.checkpoint_ns : "");
      return sse((options.malformedIdentity ? "" : frame("checkpoint", { checkpointId: `sdk-${nativeHead}`, next: ["native_two"] }))
        + frame("final", { output: { count: update.count, edited: true } }));
    }
    if (options.resumeBusy && request.resume !== null) return Response.json({ error: "thread_busy" }, { status: 409 });
    // The adapter's answer to a resume whose pause proof ran out of time, before anything ran (langgraph.py _PAUSE_PROOF_TIMEOUT_MESSAGE).
    if (options.timeoutFirstResume && request.resume !== null && resumeProofTimeouts++ === 0) {
      return sse(frame("error", { message: "The LangGraph pause could not be checked in time; nothing was changed, so the same request can be sent again", code: "pause_proof_timeout" }));
    }
    nodesRun += 1;
    remember(options.interrupted ? ["native_one"] : [], { ...options.holds, count: nodesRun });
    return sse(frame("update", { node: "native_one", data: { event: "graph_update" } })
      + (request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${nativeHead}`, next: options.interrupted ? ["native_one"] : [] }) : "")
      + (options.interrupted ? frame("interrupt", options.open === undefined ? { value: { question: "Approve?" } }
        : { pause: "interrupt", value: [{ id: "int-a", value: { question: "Approve?" } }] }) : frame("final", { output: { count: nodesRun } })));
  });
  const { checkpointReplay: _capability, stateEdit: _stateEdit, ...withoutCapability } = ENTRY;
  const { stateEdit: _edit, ...replayOnly } = ENTRY;
  // An entry with native state edit but no replay/fork capability.
  const { checkpointReplay: _replay, ...editOnly } = ENTRY;
  const entry = { ...(options.capability === false ? withoutCapability : options.stateEditCapability === false ? replayOnly
      : options.withoutReplay ? editOnly : ENTRY),
    ...(options.framework === undefined ? {} : { framework: options.framework }), ...(options.open === undefined ? {} : { pendingInterrupts: "head-v1" as const }) };
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), entry.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id } };
  const remoteAttempts: StudioRemoteAttempt[] = [];
  let crashed = false;
  // The shipped remote-app seam, with a scripted worker dispatcher (not process/IPC execution proof).
  const execute: StudioRemoteExecute = async (_generation, attempt) => {
    remoteAttempts.push(attempt);
    const result = await (attempt.from === undefined
      ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
      : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, ...attempt.from }));
    if (options.crashAfterEdit && !crashed && requests.at(-1)?.resume !== null) {
      crashed = true;
      throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    }
    return result;
  };
  const project = options.remote ? remoteProject({ root, name: "Native state edits", source: "manifest", secretValues: [], tracing: "off", entries: [
    { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute, undefined, undefined, undefined, undefined, (_generation, request) => bridge.history(entry.id, request.threadId, request.limit, undefined, request.checkpointNs))
    : { root, name: "Native state edits", source: "manifest" as const, secretValues: options.secrets ?? [], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const first = await client.runOnThread(thread.id, { input: { count: 0 },
    ...(options.configurable === undefined ? {} : { metadata: { configurable: options.configurable } }) });
  return { client, thread, first, requests, historyRequests, replayRequests, devStore, threads, remoteAttempts, nodesRun: () => nodesRun };
}
const write = (client: StudioClient, threadId: string, request: StudioThreadStateUpdate) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);

// Names beginning R24 are expected RED on the pinned baseline; no test is marked skipped/todo.
describe("native bridge thread state update (scripted transport)", () => {
  it("R24-HEAD writes native state without running nodes and publishes the new checkpoint in GET state", async () => {
    const { client, thread, first, requests, threads, nodesRun } = await serve();
    const written = await write(client, thread.id, { values: { count: 7 }, asNode: "native_one", reason: "human edit" });
    expect(nodesRun()).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ threadId: thread.id, checkpointIdentity: true, resume: {
      __omega_command__: { update: { count: 7 }, as_node: "native_one", checkpoint_id: "sdk-1" }
    } });
    expect(written.run.status).toBe("succeeded");
    expect(written.run.output).toEqual({ count: 7, edited: true });
    expect(written.state).toMatchObject({ next: ["native_two"], values: { values: { count: 7, edited: true }, bridge: {
      sdkCheckpoint: { threadId: thread.id, checkpointNs: "", checkpointId: "sdk-2" }
    } } });
    expect(written.run.lineage).toMatchObject({ relation: "fork", parentRunId: first.id, reason: "human edit" });
    expect(await client.threadState(thread.id)).toMatchObject({ runId: written.run.id, state: written.state });
    expect((await client.getRun(first.id)).output).toEqual({ count: 1 });
    expect(threads.read(thread.id)?.revision).toBe(2);
    const receipts = await client.send<{ receipts: Array<{ operationId: string; runId: string }> }>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.filter(item => item.runId === written.run.id).map(item => item.operationId)).toEqual(["updateThreadState"]);
    // A later plain run must stay plain; the Python adapter owns one-shot continuation of the edit.
    await client.runOnThread(thread.id, { input: { count: 99 } });
    expect(requests[2]!.resume).toBeNull();
  });

  it("R24R2-STALE-HEAD refuses an implicit edit after a committed native checkpoint frame was lost", async () => {
    const { client, thread, requests, historyRequests } = await serve({ malformedIdentity: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 502 });
    await expect(write(client, thread.id, { values: { count: 8 } })).rejects.toMatchObject({ status: 409, code: "invalid_run" });
    expect(requests).toHaveLength(2); // No second update pinned to stale sdk-1.
    expect(historyRequests).toEqual([{ entryId: "graph", limit: 1 }, { entryId: "graph", limit: 1 }]);
  });

  it("R24R2-HISTORY-BUSY refuses before dispatch when the native root head cannot be read", async () => {
    const { client, thread, requests } = await serve({ historyBusy: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect(requests).toHaveLength(1);
  });

  it("R24R2-CONTINUE-COMMITTED recovers the native checkpoint without a second update_state", async () => {
    const { client, thread, devStore, requests, historyRequests } = await serve({ remote: true, crashAfterEdit: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    expect((await client.getRun(runId)).status).toBe("interrupted");
    const recovered = await client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${runId}/continue`, {});
    expect(recovered).toMatchObject({ status: "succeeded", output: { count: 7, edited: true } });
    expect(requests).toHaveLength(2);
    expect(historyRequests.at(-1)).toEqual({ entryId: "graph", limit: 100 });
    expect(await client.threadState(thread.id)).toMatchObject({ state: { next: ["native_two"], values: {
      values: { count: 7, edited: true }, bridge: { sdkCheckpoint: { checkpointId: "sdk-2" } }
    } } });
  });

  it("R24R2-CONTINUE-ADMISSION takes thread admission before claiming an interrupted edit", async () => {
    const { client, thread, devStore, requests, historyRequests } = await serve({ remote: true, crashAfterEdit: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    const release = await admitOnThread(devStore, thread.id);
    let settled = false;
    const continuing = client.send("POST", `/studio/v1/runs/${runId}/continue`, {}).finally(() => { settled = true; });
    void continuing.catch(() => undefined);
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      expect(devStore.index.get(runId)?.status).toBe("interrupted");
      expect(historyRequests).toHaveLength(1);
    } finally { release(); }
    await continuing;
    expect(requests).toHaveLength(2);
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("R24R2-CONTINUE-HISTORY-BUSY preserves interruption on a pre-execution history refusal and can retry", async () => {
    const options = { remote: true, crashAfterEdit: true, historyBusy: false };
    const { client, thread, devStore, requests } = await serve(options);
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    options.historyBusy = true;
    await expect(client.send("POST", `/studio/v1/runs/${runId}/continue`, {})).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect((await client.getRun(runId)).status).toBe("interrupted");
    expect(threadsBeingAdmitted(devStore)).toBe(0);
    options.historyBusy = false;
    expect(await client.send("POST", `/studio/v1/runs/${runId}/continue`, {})).toMatchObject({ status: "succeeded" });
    expect(requests).toHaveLength(2);
  });

  it("R24R2-REPLAY-EDIT-CHECKPOINT replays the native frontier, not the state-edit operation", async () => {
    const { client, thread, devStore, replayRequests, requests } = await serve();
    const edited = await write(client, thread.id, { values: { count: 7 } });
    const result = await client.send<{ run: { id: string; status: string; output: unknown } }>("POST", `/studio/v1/runs/${edited.run.id}/fork`, {
      checkpointId: edited.run.lastCheckpointId
    });
    expect(result.run).toMatchObject({ status: "succeeded", output: { replayed: true } });
    expect(replayRequests).toHaveLength(1);
    expect(replayRequests[0]).toMatchObject({ entryId: "graph", checkpointId: "sdk-2" });
    expect(requests).toHaveLength(2);
    const input = (await devStore.runs.get(result.run.id))!.input;
    expect(input.metadata).not.toHaveProperty("studioBridgeStateEdit");
    expect(input.input).toEqual({ count: 0 });
  });

  it("R24R2-CONTINUE-UNCERTAIN refuses an interrupted edit whose committed identity never arrived", async () => {
    const { client, thread, devStore, requests } = await serve({ remote: true, crashAfterEdit: true, malformedIdentity: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    await expect(client.send("POST", `/studio/v1/runs/${runId}/continue`, {})).rejects.toMatchObject({ status: 409, code: "invalid_run",
      message: expect.stringContaining("state edit") });
    expect(requests).toHaveLength(2);
    expect((await client.getRun(runId)).status).toBe("interrupted");
  });

  it("R24R2-CONTINUE-LEGACY-EDIT refuses an unmarked durable update envelope instead of treating it as a generic run", async () => {
    const { client, thread, devStore, requests, replayRequests } = await serve({ remote: true, crashAfterEdit: true });
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    const indexed = devStore.index.get(runId)!;
    const { studioBridgeStateEdit: _operation, ...metadata } = indexed.input.metadata!;
    devStore.index.start({ ...indexed, executionId: indexed.executionId ?? runId, status: "interrupted",
      input: { ...indexed.input, metadata } }, undefined);
    await expect(client.send("POST", `/studio/v1/runs/${runId}/continue`, {})).rejects.toMatchObject({ status: 409, code: "invalid_run" });
    expect(requests).toHaveLength(2);
    expect(replayRequests).toHaveLength(0);
    expect((await client.getRun(runId)).status).toBe("interrupted");
  });

  it("R24R2-REFUSAL-STATE keeps the prior readable head and records invalid and busy attempts for audit", async () => {
    for (const childBusy of [false, true]) {
      const options = { childBusy: false };
      const serving = await serve(options);
      await write(serving.client, serving.thread.id, { values: { count: 7 } });
      const before = await serving.client.threadState(serving.thread.id);
      options.childBusy = childBusy;
      await expect(write(serving.client, serving.thread.id, { values: { unknown: 1 } })).rejects.toMatchObject({ status: childBusy ? 409 : 422 });
      expect(await serving.client.threadState(serving.thread.id)).toEqual(before);
      const runIds = serving.devStore.threads.runsOf(serving.thread.id);
      expect(runIds).toHaveLength(3);
      expect((await serving.client.getRun(runIds.at(-1)!)).status).toBe("failed");
    }
  });

  it("PROOF-TIMEOUT-NO-HEAD: an edit answered pause_proof_timeout wrote nothing, so it is not the state head, and the same edit sent again is admitted", async () => {
    const { client, thread, first, requests } = await serve({ timeoutFirstEdit: true });
    const before = await client.threadState(thread.id);
    await expect(write(client, thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 502, code: "run_failed" });
    const after = await client.threadState(thread.id);
    expect(after.runId, "the timed-out attempt is not the thread's head run").toBe(first.id);
    expect(after).toEqual(before);
    const dispatched = requests.length;
    const written = await write(client, thread.id, { values: { count: 7 } });
    expect(requests.length, "the same edit is sent to the bridge again").toBe(dispatched + 1);
    expect(written.run.status).toBe("succeeded");
    expect(written.state?.values).toMatchObject({ values: { count: 7, edited: true } });
    expect(await client.threadState(thread.id)).toMatchObject({ runId: written.run.id, state: written.state });
  });

  it("R24R2-RESUME-ADMISSION waits behind a state edit without claiming or destroying the waiting run", async () => {
    const reached = barrier(), hold = barrier();
    const { client, thread, first, requests, devStore } = await serve({ interrupted: true, reached, hold });
    const editing = write(client, thread.id, { values: { count: 7 } });
    let resuming: Promise<unknown> | undefined;
    try {
      expect(await Promise.race([reached.promise.then(() => "native"), editing.then(() => "returned", () => "refused")])).toBe("native");
      let resumed = false;
      resuming = client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } }).finally(() => { resumed = true; });
      void resuming.catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(resumed).toBe(false);
      expect(requests).toHaveLength(2);
      expect((await client.getRun(first.id)).status).toBe("waiting");
      expect(workflowRunClaimId(await devStore.runs.get(first.id))).toBeUndefined();
      hold.release();
      await editing;
      await expect(resuming).rejects.toMatchObject({ status: 409, code: "invalid_run" });
      expect((await client.getRun(first.id)).status).toBe("waiting");
      expect(workflowRunClaimId(await devStore.runs.get(first.id))).toBeUndefined();
    } finally { hold.release(); await Promise.allSettled([editing, ...(resuming ? [resuming] : [])]); }
  });

  it("a refused native edit is not the state head for GET state, listThreads values or extract", async () => {
    const { client, thread, first } = await serve();
    await expect(write(client, thread.id, { values: { unknown: 1 } })).rejects.toMatchObject({ status: 422 });
    const state = await client.threadState(thread.id);
    expect(state.runId).toBe(first.id);
    const list = (params: Record<string, string>) => client.send<{ threads: Array<{ id: string; extracted?: unknown }>; total: number }>(
      "GET", `/studio/v1/threads?${new URLSearchParams(params)}`);
    // listThreads reads the same head: the first run's values, not the refused attempt's.
    const values = state.state!.values;
    const listed = await list({ values: JSON.stringify(values) });
    expect(listed.threads.map(item => item.id)).toEqual([thread.id]);
    const extracted = await list({ extract: JSON.stringify({ count: "input.count", steps: "steps.0.output.count" }) });
    expect(extracted.threads[0]!.extracted).toEqual({ count: 0, steps: 1 });
  });

  it("RESUME-PROOF-TIMEOUT-KEEPS-WAITING: a resume answered pause_proof_timeout keeps the waiting run, and the same resume sent again is dispatched", async () => {
    const { client, thread, first, requests, devStore } = await serve({ interrupted: true, timeoutFirstResume: true });
    const before = await client.getRun(first.id);
    await expect(client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } }))
      .rejects.toMatchObject({ status: 409, code: "thread_busy" });
    const after = await client.getRun(first.id);
    expect(after.status).not.toBe("failed");
    expect(after).toMatchObject({ id: before.id, status: "waiting", output: before.output,
      lastCheckpointId: before.lastCheckpointId, checkpoints: before.checkpoints, steps: before.steps });
    expect(workflowRunClaimId(await devStore.runs.get(first.id))).toBeUndefined();
    expect(threadsBeingAdmitted(devStore)).toBe(0);
    expect((await client.threadState(thread.id)).runId, "the waiting run is still the thread's waiting run").toBe(first.id);
    const dispatched = requests.length;
    const resumed = await client.send<{ id: string; status: string }>("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } });
    expect(requests.length, "the same resume is sent to the bridge again").toBe(dispatched + 1);
    expect(resumed).toMatchObject({ id: first.id, status: "waiting" });
  });

  it("PROOF-TIMEOUT-NO-HEAD at a pause: an edit answered pause_proof_timeout leaves the waiting run as the head, its resume is dispatched, and a retried edit is admitted", async () => {
    const paused = await serve({ interrupted: true, timeoutFirstEdit: true });
    await expect(write(paused.client, paused.thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 502, code: "run_failed" });
    expect((await paused.client.threadState(paused.thread.id)).runId, "the waiting run is still the thread's head").toBe(paused.first.id);
    const dispatched = paused.requests.length;
    const resumed = await paused.client.send<{ id: string; status: string }>("POST", `/studio/v1/runs/${paused.first.id}/resume`,
      { checkpointId: paused.first.lastCheckpointId, command: { resume: "yes" } });
    expect(paused.requests.length, "the resume is dispatched, not refused").toBe(dispatched + 1);
    expect(resumed).toMatchObject({ id: paused.first.id, status: "waiting" });

    const retried = await serve({ interrupted: true, timeoutFirstEdit: true });
    await expect(write(retried.client, retried.thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 502, code: "run_failed" });
    const before = retried.requests.length;
    const written = await write(retried.client, retried.thread.id, { values: { count: 7 } });
    expect(retried.requests.length, "the same edit is sent to the bridge again").toBe(before + 1);
    expect(written.run.status).toBe("succeeded");
    expect(written.state?.values).toMatchObject({ values: { count: 7, edited: true } });
  });

  it("R24R2-RESUME-CHILD-BUSY preserves a waiting record and releases its pre-execution claim", async () => {
    const { client, thread, first, devStore } = await serve({ interrupted: true, resumeBusy: true });
    const before = await client.getRun(first.id);
    await expect(client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } }))
      .rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect(await client.getRun(first.id)).toMatchObject({ id: before.id, status: "waiting", output: before.output,
      lastCheckpointId: before.lastCheckpointId, checkpoints: before.checkpoints, steps: before.steps });
    expect(workflowRunClaimId(await devStore.runs.get(first.id))).toBeUndefined();
    expect(threadsBeingAdmitted(devStore)).toBe(0);
    expect((await client.threadState(thread.id)).runId).toBe(first.id);
  });

  it("SCOPE-NS sends the subgraph namespace with the pinned root head and maps the edit checkpoint into that namespace", async () => {
    const { client, thread, first, requests } = await serve();
    const written = await write(client, thread.id, { values: { count: 7 }, asNode: "inner", checkpointNs: "sub:task-1" });
    expect(requests[1]!.resume).toEqual({ __omega_command__: {
      update: { count: 7 }, checkpoint_id: "sdk-1", as_node: "inner", checkpoint_ns: "sub:task-1" } });
    expect(written.state).toMatchObject({ values: { bridge: { sdkCheckpoint: { threadId: thread.id, checkpointNs: "sub:task-1", checkpointId: "sdk-2" } } } });
    expect(first.status).toBe("succeeded");
    // The receipt tells a subgraph edit from a root edit.
    const receipts = await client.send<{ receipts: Array<{ runId: string; detail: { checkpointNs: string | null } }> }>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.find(item => item.runId === written.run.id)?.detail).toMatchObject({ checkpointNs: "sub:task-1" });
  });

  it("NS-CONTINUE recovers an interrupted subgraph-namespace edit from that namespace's history, without re-sending update_state", async () => {
    const { client, thread, devStore, requests, historyRequests } = await serve({ remote: true, crashAfterEdit: true });
    await expect(write(client, thread.id, { values: { count: 7 }, asNode: "inner", checkpointNs: "sub:task-1" })).rejects.toMatchObject({ status: 503 });
    const runId = devStore.threads.runsOf(thread.id).at(-1)!;
    expect((await client.getRun(runId)).status).toBe("interrupted");
    const recovered = await client.send<{ status: string; output: unknown }>("POST", `/studio/v1/runs/${runId}/continue`, {});
    expect(recovered).toMatchObject({ status: "succeeded", output: { count: 7, edited: true } });
    expect(requests).toHaveLength(2); // The first run and the one update; Continue never re-sent it.
    expect(historyRequests.at(-1)).toEqual({ entryId: "graph", limit: 100, checkpoint_ns: "sub:task-1" });
  });

  it("NS-RESUME answers the original waiting run natively after a committed subgraph-namespace edit", async () => {
    const { client, thread, first, requests } = await serve({ interrupted: true });
    await write(client, thread.id, { values: { count: 7 }, asNode: "inner", checkpointNs: "sub:task-1" });
    const resumed = await client.send<{ status: string }>("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } });
    expect(resumed.status).toBeDefined();
    expect(requests).toHaveLength(3); // run, namespace edit, native resume dispatched
  });

  it("NS-RESUME-ROOT-FENCE still refuses to answer a waiting run after a committed ROOT edit", async () => {
    const { client, thread, first } = await serve({ interrupted: true });
    await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    await expect(client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } }))
      .rejects.toMatchObject({ status: 409, code: "invalid_run" });
  });

  /** The question asked at sdk-1 still counts, and the thread stands at `head`. */
  const asked = (head: string) => ({ checkpoint_id: "sdk-1", interrupts: [{ id: "int-a" }], ...(head === "sdk-1" ? {} : { edited_head: head }) });

  it("ROOT-RESUME answers the waiting run after a committed ROOT edit when the bridge shows its question open", async () => {
    const { client, thread, first, requests } = await serve({ interrupted: true, open: asked });
    for (const count of [7, 8]) await write(client, thread.id, { values: { count }, asNode: "native_one" });
    await client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } });
    expect(requests).toHaveLength(4); // run, two edits, the answer
    expect(requests[3]!.resume).toEqual({ __omega_command__: { resume_map: { "int-a": "yes" } } });
  });

  it.each([
    ["at the edited head, with nothing open", { checkpoint_id: "sdk-2", interrupts: [] }],
    ["at the edited head, with a question of its own", { checkpoint_id: "sdk-2", interrupts: [{ id: "int-a" }] }],
    ["at the run's checkpoint, with another question", { checkpoint_id: "sdk-1", interrupts: [{ id: "int-b" }], edited_head: "sdk-2" }],
    ["at the run's checkpoint, with nothing open", { checkpoint_id: "sdk-1", interrupts: [] }],
    ["at an edit that Studio did not make", asked("sdk-9")],
    ["nothing that can be read", undefined]
  ])("ROOT-RESUME-REFUSED: after a committed ROOT edit the bridge shows it %s, and nothing is dispatched", async (_what, open) => {
    let edited = false;
    const { client, thread, first, requests } = await serve({ interrupted: true, open: () => edited ? open : { checkpoint_id: "sdk-1", interrupts: [{ id: "int-a" }] } });
    await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    edited = true;
    await expect(client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } }))
      .rejects.toMatchObject({ status: 409, code: "invalid_run", message: expect.stringContaining("edited after this waiting run") });
    expect(requests).toHaveLength(2);
    expect((await client.getRun(first.id)).status).toBe("waiting");
  });

  it("HEAD-AFTER-EDIT: the edit is the thread's state until the waiting run is answered, and an edit of a subgraph never is; the history begins with that state", async () => {
    const { client, thread, first } = await serve({ interrupted: true, open: asked });
    const shown = async () => {
      const state = await client.threadState(thread.id);
      const { items } = await client.send<{ items: Array<{ runId: string; checkpoint: { id: string; createdAt: string } }> }>("GET", `/studio/v1/threads/${thread.id}/history?limit=100`);
      expect(items[0]!.checkpoint.id).toBe(state.state!.checkpointId);
      expect(new Set(items.map((item) => item.checkpoint.id)).size).toBe(items.length);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return state.runId;
    };
    const resume = async () => {
      const { lastCheckpointId } = await client.getRun(first.id);
      await client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: lastCheckpointId, command: { resume: "yes" } });
    };
    expect(await shown()).toBe(first.id);
    await write(client, thread.id, { values: { count: 7 }, asNode: "inner", checkpointNs: "sub:task-1" });
    expect(await shown()).toBe(first.id);
    for (const count of [7, 8]) {
      const edit = await write(client, thread.id, { values: { count }, asNode: "native_one" });
      expect(await shown()).toBe(edit.run.id);
    }
    await resume();
    expect(await shown()).toBe(first.id);
    const later = await write(client, thread.id, { values: { count: 9 }, asNode: "native_one" });
    expect(await shown()).toBe(later.run.id);
  });

  it("ROOT-ANSWER-AT-HEAD an edit that Studio did not make, or an answer that names the head it saw, is refused as moved", async () => {
    let stands = "sdk-1";
    const { client, thread, first, requests } = await serve({ interrupted: true, open: () => asked(stands) });
    const answer = () => client.continueRun(first.id, { checkpointId: first.lastCheckpointId!, answer: { interruptId: "int-a", value: "yes" } });
    const resume = () => client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } });
    stands = "sdk-9";
    for (const act of [answer, resume]) await expect(act()).rejects.toMatchObject({ status: 409, details: { refusal: "native_head_moved" } });
    await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" }).catch(() => undefined);
    stands = "sdk-2";
    await expect(answer()).rejects.toMatchObject({ status: 409, details: { refusal: "native_head_moved" } });
    expect(requests.filter(({ resume: sent }) => JSON.stringify(sent)?.includes("resume_map"))).toHaveLength(0);
    expect((await client.getRun(first.id)).status).toBe("waiting");
  });

  it("SCOPE-NO-REPLAY edits a stateEdit entry that cannot replay or fork (compile-time interrupts)", async () => {
    const { client, thread, first, requests } = await serve({ withoutReplay: true });
    expect(requests[0]!.checkpointIdentity).toBe(true);
    const written = await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    expect(requests[1]!.resume).toEqual({ __omega_command__: { update: { count: 7 }, checkpoint_id: "sdk-1", as_node: "native_one" } });
    expect(written.run.status).toBe("succeeded");
    expect(first.checkpoints.some(item => Object.hasOwn(item.state.bridge as object, "sdkCheckpoint"))).toBe(true);
  });

  it("R24R2-EXPLICIT-CAPABILITY never infers update-only semantics from replay or another framework", async () => {
    for (const options of [{ stateEditCapability: false }, { framework: "other-harness" }]) {
      const { client, thread, first, requests } = await serve(options);
      for (const request of [{ values: { count: 7 } }, { values: { count: 7 }, checkpointId: first.checkpoints[0]!.id, asNode: "agent" }]) {
        await expect(write(client, thread.id, request)).rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
      }
      expect(requests).toHaveLength(1);
    }
  });

  it("R24-CHECKPOINT maps a historical Studio checkpoint on this thread to the real SDK id", async () => {
    const { client, thread, first, requests } = await serve();
    const checkpoint = first.checkpoints.find(item => Object.hasOwn(item.state.bridge as object, "sdkCheckpoint"))!;
    await client.runOnThread(thread.id, { input: { count: 2 } });
    const written = await write(client, thread.id, { values: { count: 8 }, checkpointId: checkpoint.id, asNode: "native_one" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { update: { count: 8 }, checkpoint_id: "sdk-1", as_node: "native_one" } });
    expect(written.run.lineage).toMatchObject({ parentRunId: first.id, parentCheckpointId: checkpoint.id });
  });

  it("an update that names the waiting head checkpoint is applied as a plain update at the native head", async () => {
    const { client, thread, first, requests } = await serve({ interrupted: true });
    const head = (await client.threadState(thread.id)).state.checkpointId;
    expect(head).toBe(first.lastCheckpointId);
    expect(first.checkpoints.find(item => item.id === head)!.state.bridge).not.toHaveProperty("sdkCheckpoint");
    const written = await write(client, thread.id, { values: { count: 7 }, checkpointId: head!, asNode: "native_one" });
    expect(written.run.status).toBe("succeeded");
    expect(requests.at(-1)!.resume).toMatchObject({ __omega_command__: { update: { count: 7 }, checkpoint_id: "sdk-1", as_node: "native_one" } });
    expect(written.run.lineage).toMatchObject({ relation: "fork", parentRunId: first.id });
  });

  it("a run that waits takes another change of its nested graph after a first one, and after one that was refused", async () => {
    const { client, thread, first, requests } = await serve({ interrupted: true });
    const change = (values: Record<string, unknown>) => write(client, thread.id, { values, checkpointId: first.lastCheckpointId!, checkpointNs: "sub:task-1" });
    await expect(change({ unknown: 1 })).rejects.toMatchObject({ status: 422, code: "invalid_request", message: "This nested graph has no such field. It has: count." });
    for (const count of [7, 8]) expect((await change({ count })).run.status).toBe("succeeded");
    expect(requests.slice(1).map((request) => request.resume)).toEqual([{ unknown: 1 }, { count: 7 }, { count: 8 }].map((update) => (
      { __omega_command__: { update, checkpoint_id: "sdk-1", checkpoint_ns: "sub:task-1" } })));
    // The question can still be answered.
    await client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: "yes" } });
    expect(requests).toHaveLength(5);
  });

  it("an update that names a waiting checkpoint that is no longer the head still answers checkpoint_not_found", async () => {
    const { client, thread, first } = await serve({ interrupted: true });
    const staleHead = first.lastCheckpointId!;
    await client.runOnThread(thread.id, { input: { count: 2 } });
    expect((await client.threadState(thread.id)).state.checkpointId).not.toBe(staleHead);
    await expect(write(client, thread.id, { values: { count: 7 }, checkpointId: staleHead, asNode: "native_one" })).rejects.toMatchObject({ status: 422, code: "checkpoint_not_found" });
  });

  it("R24-CONFIGURABLE sends no configurable settings on the update-only request", async () => {
    // Studio refuses metadata.configurable for every bridge run (presets/resolve.ts), so a Studio-started
    // bridge thread never has run-level configurable settings to carry onto the native update.
    const { client, thread, requests } = await serve();
    await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    expect(requests[1]!.configurable).toBeUndefined();
  });

  it("R24-INFER lets the native SDK infer as_node, while checkpoint_id forces update-only semantics at interrupts", async () => {
    const { client, thread, first, requests, nodesRun } = await serve({ interrupted: true });
    expect(first.status).toBe("waiting");
    await write(client, thread.id, { values: { count: 9 } });
    expect(requests[1]!.resume).toEqual({ __omega_command__: { update: { count: 9 }, checkpoint_id: "sdk-1" } });
    expect(nodesRun()).toBe(1);
  });

  it("R24-INVALID maps native invalid values and unknown nodes to 422 invalid_request", async () => {
    const invalid: StudioThreadStateUpdate[] = [{ values: { unknown: 1 }, asNode: "native_one" }, { values: { count: 1 }, asNode: "missing" }];
    for (const request of invalid) {
      const { client, thread, requests, nodesRun, threads } = await serve();
      await expect(write(client, thread.id, request)).rejects.toMatchObject({ status: 422, code: "invalid_request" });
      expect(requests).toHaveLength(2);
      expect(nodesRun()).toBe(1);
      expect(threads.read(thread.id)?.revision).toBe(1);
    }
  });

  it("R24-CHILD-BUSY maps the process's admission refusal to 409 thread_busy", async () => {
    const { client, thread, requests, threads } = await serve({ childBusy: true });
    await expect(write(client, thread.id, { values: { count: 7 }, asNode: "native_one" })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect(requests).toHaveLength(2);
    expect(threads.read(thread.id)?.revision).toBe(1);
  });

  it("R24-IDENTITY refuses to claim success if the child omits the new checkpoint identity", async () => {
    const { client, thread } = await serve({ malformedIdentity: true });
    await expect(write(client, thread.id, { values: { count: 7 }, asNode: "native_one" })).rejects.toMatchObject({ status: 502, code: "run_failed" });
  });

  it("R24-REMOTE uses the shipped worker resume seam rather than a bridge-only in-process app method", async () => {
    const { client, thread, remoteAttempts, requests } = await serve({ remote: true });
    const written = await write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    expect(written.state.values).toMatchObject({ bridge: { sdkCheckpoint: { checkpointId: "sdk-2" } } });
    expect(remoteAttempts[1]!.from).toMatchObject({ previousSteps: [], previousCheckpoints: [], checkpoint: { state: { bridge: {
      sdkCheckpoint: { threadId: thread.id, checkpointNs: "", checkpointId: "sdk-1" }
    } } } });
    expect(requests[1]!.resume).toMatchObject({ __omega_command__: { update: { count: 7 }, as_node: "native_one" } });
  });

  it("R24-ADMISSION waits for thread admission before dispatch and releases it after editing", async () => {
    const { client, thread, requests, devStore } = await serve();
    const release = await admitOnThread(devStore, thread.id);
    let settled = false;
    const editing = write(client, thread.id, { values: { count: 7 }, asNode: "native_one" }).then(
      result => { settled = true; return result; }, error => { settled = true; throw error; });
    // Attach a handler before the baseline can reject.
    void editing.catch(() => undefined);
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      expect(requests).toHaveLength(1);
    } finally { release(); }
    await editing;
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("R24-EXCLUSION keeps starts and deletion behind native edit settlement", async () => {
    const reached = barrier(), hold = barrier();
    const { client, thread, requests, devStore } = await serve({ reached, hold });
    const editing = write(client, thread.id, { values: { count: 7 }, asNode: "native_one" });
    let starting: Promise<unknown> | undefined, deleting: Promise<unknown> | undefined;
    try {
      expect(await Promise.race([reached.promise.then(() => "native"), editing.then(() => "returned", () => "refused")])).toBe("native");
      let startDone = false, deleteDone = false;
      starting = client.runOnThread(thread.id, { input: { count: 99 } }).finally(() => { startDone = true; });
      deleting = client.deleteThread(thread.id).finally(() => { deleteDone = true; });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect([startDone, deleteDone]).toEqual([false, false]);
      expect(requests).toHaveLength(2);
      hold.release();
      expect((await editing).state.values).toMatchObject({ bridge: { sdkCheckpoint: { checkpointId: "sdk-2" } } });
    } finally {
      hold.release();
      await Promise.allSettled([editing, ...(starting ? [starting] : []), ...(deleting ? [deleting] : [])]);
    }
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("GREEN-R24-CHECKPOINT-SCOPE rejects a raw SDK id or another thread's Studio checkpoint with 404, as the read does, without dispatch", async () => {
    const { client, thread, first, requests } = await serve();
    const other = await client.createThread({ entryId: ENTRY.id });
    const foreign = await client.runOnThread(other.id, { input: { count: 0 } });
    for (const checkpointId of ["sdk-1", foreign.checkpoints[0]!.id]) {
      await expect(write(client, thread.id, { values: { count: 7 }, checkpointId, asNode: "native_one" })).rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
    }
    expect(requests).toHaveLength(2);
    expect((await client.getRun(first.id)).output).toEqual({ count: 1 });
  });

  it("GREEN-R24-BUSY refuses a queued thread before dispatch", async () => {
    const serving = await serve();
    serving.devStore.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run("queued", serving.first.id);
    await expect(write(serving.client, serving.thread.id, { values: { count: 7 } })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect(serving.requests).toHaveLength(1);
  });

  it("GREEN-R24-NO-CAPABILITY preserves the exact append-only refusal and never dispatches", async () => {
    const { client, thread, first, requests } = await serve({ capability: false });
    await expect(write(client, thread.id, { values: { count: 7 }, asNode: "agent", checkpointId: first.checkpoints.at(-1)!.id })).rejects.toMatchObject({
      status: 409, code: "checkpoint_not_forkable",
      message: "This agent's threads are append-only: its thread state lives with its own process. Start a new thread instead"
    });
    expect(requests).toHaveLength(1);
  });

  it("GREEN-R24-OMEGA-AGENT preserves the exact append-only refusal on the shipped Omega Agents adapter", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const root = await mkdtemp(path.join(tmpdir(), "studio-agent-state-control-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    // Same real adapter + deterministic provider fixture as chat/omega-agent.test.ts; no live provider.
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => createOmegaAgent({ workspaceRoot: root,
      provider: scriptedModel({ stream: true, turns: ["A deterministic reply."] }) }) });
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ devStore, project: { root, name: "Agent state control", source: "manifest", secretValues: [], entries: [
      { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
    ] } });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const thread = await client.createThread({ entryId: "helper" });
    const run = await client.sendChatMessage(thread.id, { message: "hello" });
    await expect(write(client, thread.id, { values: { count: 7 }, asNode: "agent", checkpointId: run.checkpoints.at(-1)!.id })).rejects.toMatchObject({
      status: 409, code: "checkpoint_not_forkable", message: "Omega Agents sessions are append-only; start a new thread instead"
    });
    expect((await client.getThread(thread.id)).runCount).toBe(1);
  });

  it("GREEN-R24-BODY rejects an empty values object without dispatch", async () => {
    const { client, thread, requests } = await serve();
    await expect(write(client, thread.id, { values: {} })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(requests).toHaveLength(1);
  });

  it("BRIDGE-STATE-UPDATE-NO-VALUES-422: a write that names asNode and no values is refused 422 invalid_request without dispatch", async () => {
    const { client, thread, requests, historyRequests } = await serve();
    const dispatched = requests.length, reads = historyRequests.length;
    await expect(write(client, thread.id, { asNode: "node" })).rejects.toMatchObject({ status: 422, code: "invalid_request", details: { field: "values" } });
    expect(requests).toHaveLength(dispatched);
    expect(historyRequests).toHaveLength(reads);
  });
});

// Subgraph checkpoints of a LangGraph bridge thread: the entry is a real LangGraph graph, so state and history by
// checkpointNs come from its own checkpointer, read through the bridge, not from Studio's recorded children.
describe("bridge thread subgraph reads by checkpointNs (scripted transport)", () => {
  const NS = "review:task-1";
  const row = (id: string, parent: string | null, next: string[], values: Record<string, unknown>, ns = NS): NativeRow =>
    ({ checkpoint_id: id, parent_checkpoint_id: parent, checkpoint_ns: ns, next, values });
  // Newest first, as the bridge replies.
  const SUB = [row("sg-3", "sg-2", [], { total: 9 }), row("sg-2", "sg-1", ["leaf"], { total: 4 }), row("sg-1", null, ["inner"], { total: 1 })];
  // Each answer also validates against the published component schema, as the native namespace reads do.
  const get = async (client: StudioClient, threadId: string, route: "state" | "history", query: Record<string, string>) => {
    const body = await client.send<Record<string, any>>("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/${route}?${new URLSearchParams(query)}`);
    if (query.checkpointNs !== undefined) {
      expect(validateStudioJsonSchema({ $ref: `#/components/schemas/${route === "state" ? "StudioThreadState" : "StudioHistoryPage"}` }, body,
        { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    }
    return body;
  };

  it("GET state?checkpointNs answers the newest namespace checkpoint from the graph, in the native namespace read's shape", async () => {
    const { client, thread, first, historyRequests } = await serve({ subgraphs: { [NS]: SUB } });
    const body = await get(client, thread.id, "state", { checkpointNs: NS });
    expect(body).toMatchObject({ threadId: thread.id, runId: first.id, checkpointNs: NS, state: {
      runId: first.id, threadId: thread.id, status: "succeeded", checkpointId: "sg-3", phase: "finished", values: { total: 9 }, next: [], output: null
    } });
    expect(historyRequests.at(-1)).toEqual({ entryId: "graph", limit: 100, checkpoint_ns: NS });
  });

  it("GET state?checkpointNs&checkpointId reads that namespace checkpoint; an id the namespace lacks is 404 checkpoint_not_found", async () => {
    const { client, thread } = await serve({ subgraphs: { [NS]: SUB } });
    const older = await get(client, thread.id, "state", { checkpointNs: NS, checkpointId: "sg-2" });
    expect(older.state).toMatchObject({ checkpointId: "sg-2", phase: "after_superstep", status: "waiting", values: { total: 4 }, next: ["leaf"] });
    await expect(get(client, thread.id, "state", { checkpointNs: NS, checkpointId: "nope" }))
      .rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
  });

  it("GET history?checkpointNs lists the namespace newest first with its namespace, pages by before, and reads no root history", async () => {
    const { client, thread, first } = await serve({ subgraphs: { [NS]: SUB } });
    const page = await get(client, thread.id, "history", { checkpointNs: NS, limit: "2" });
    expect(page.items.map((item: any) => item.checkpoint.id)).toEqual(["sg-3", "sg-2"]);
    expect(page.items[0]).toMatchObject({ runId: first.id, threadId: thread.id, checkpointNs: NS,
      checkpoint: { id: "sg-3", phase: "finished", nextNodeIds: [], state: { total: 9 } }, metadata: { run_id: first.id } });
    expect(page.before).toBe("sg-2");
    const rest = await get(client, thread.id, "history", { checkpointNs: NS, limit: "2", before: "sg-2" });
    expect(rest.items.map((item: any) => item.checkpoint.id)).toEqual(["sg-1"]);
    expect(rest.before).toBeNull();
  });

  it("a namespace the graph cannot read is a 502, and a busy bridge thread is a 409", async () => {
    const unknown = await serve({ subgraphs: {} });
    await expect(get(unknown.client, unknown.thread.id, "state", { checkpointNs: "missing:task-9" })).rejects.toMatchObject({ status: 502 });
    await expect(get(unknown.client, unknown.thread.id, "history", { checkpointNs: "missing:task-9" })).rejects.toMatchObject({ status: 502 });
    const busy = await serve({ historyBusy: true });
    await expect(get(busy.client, busy.thread.id, "state", { checkpointNs: NS })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  });

  it("a thread with no run has no namespace to read: 404", async () => {
    const { client } = await serve({ subgraphs: { [NS]: SUB } });
    const empty = await client.createThread({ entryId: "graph" });
    await expect(get(client, empty.id, "state", { checkpointNs: NS })).rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
  });

  it("the worker (remote) seam carries the namespace to the graph", async () => {
    const { client, thread, historyRequests } = await serve({ remote: true, subgraphs: { [NS]: SUB } });
    const body = await get(client, thread.id, "state", { checkpointNs: NS });
    expect(body.state).toMatchObject({ checkpointId: "sg-3" });
    expect(historyRequests.at(-1)).toEqual({ entryId: "graph", limit: 100, checkpoint_ns: NS });
  });

  it("metadata and checkpoint filters stay refused beside a namespace on a bridge thread's history", async () => {
    const { client, thread } = await serve({ subgraphs: { [NS]: SUB } });
    for (const query of [{ checkpointNs: NS, metadata: "{}" }, { checkpointNs: NS, checkpoint: "x" }]) {
      await expect(get(client, thread.id, "history", query)).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    }
  });

  it("a root read is unchanged: no namespace asks the root history only", async () => {
    const { client, thread, historyRequests } = await serve({ subgraphs: { [NS]: SUB } });
    const before = historyRequests.length;
    const state = await get(client, thread.id, "state", {});
    const history = await get(client, thread.id, "history", {});
    // A root read reads the native root history (the thread state's native view): snapshot reads at the root's native
    // checkpoint, not a namespace. The check cannot pass on an empty slice.
    const reads = historyRequests.slice(before);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((request) => request.checkpoint_ns === undefined)).toBe(true);
    expect(reads).toEqual([
      { entryId: "graph", limit: 1, snapshot: true, checkpoint_id: "sdk-1" },
      { entryId: "graph", limit: 100, snapshot: true, checkpoint_id: "sdk-1" }
    ]);
    // The bodies are the root's own: Studio checkpoint ids, no namespace on the state or on any history item, and no native
    // view here because the scripted bridge answers no thread-state rows.
    expect(state).not.toHaveProperty("checkpointNs");
    expect(state).not.toHaveProperty("native");
    expect(state.state.checkpointId).not.toMatch(/^sdk-/);
    expect(history.items).toHaveLength(2);
    for (const item of history.items) {
      expect(item).not.toHaveProperty("checkpointNs");
      expect(item).not.toHaveProperty("native");
      expect(item.checkpoint.id).not.toMatch(/^sdk-/);
    }
  });

  it("a subgraph's values shaped like the root's native marker are not read as one: no native read, no native view", async () => {
    const subgraphs: Record<string, NativeRow[]> = { [NS]: [] };
    const { client, thread, historyRequests } = await serve({ subgraphs });
    // The rows are read when the request arrives, so they can name the thread that exists now.
    const marker = { entryId: "graph", state: "native", sdkCheckpoint: { threadId: thread.id, checkpointNs: "", checkpointId: "sdk-1" } };
    subgraphs[NS] = [row("sg-2", "sg-1", [], { total: 9, bridge: marker }), row("sg-1", null, ["inner"], { total: 1, bridge: marker })];
    const before = historyRequests.length;
    const page = await get(client, thread.id, "history", { checkpointNs: NS });
    expect(page.items).toHaveLength(2);
    for (const item of page.items) expect(item).not.toHaveProperty("native");
    // Only the namespace read reaches the graph: no snapshot read at a native id taken from the subgraph's values.
    expect(historyRequests.slice(before)).toEqual([{ entryId: "graph", limit: 100, checkpoint_ns: NS }]);
  });

  describe("a hidden value that is sent back", () => {
    const secrets = ["mail-51c0-for-tests", "pay-9e2b-for-tests"], HIDDEN = "[redacted]";
    const MAIL = { name: "mail", key: secrets[0]! }, PAY = { name: "pay", key: secrets[1]! }, holds = { creds: [MAIL, PAY] };
    const shown = { mail: { ...MAIL, key: HIDDEN }, pay: { ...PAY, key: HIDDEN } };
    const sentOn = (requests: BridgeRunRequest[]) => (requests.at(-1)!.resume as { __omega_command__: { update: unknown } }).__omega_command__.update;
    const nested = { checkpoint_id: "sdk-n", parent_checkpoint_id: null, checkpoint_ns: NS, next: ["inner"], values: holds };

    it.each([["the thread's own state", {}], ["a nested graph's", { checkpointNs: NS }]])("goes to the graph as what its own entry holds there: %s", async (_name, where) => {
      const { client, thread, requests } = await serve({ secrets, holds, subgraphs: { [NS]: [nested] } });
      const edit = (values: unknown) => write(client, thread.id, { values, asNode: "inner", ...where } as StudioThreadStateUpdate);
      const before = requests.length;
      for (const [values, words] of [
        [{ creds: [{ ...shown.pay, name: "sms" }] }, "creds.0.key holds [redacted], and it is not clear which value it stands for. Type the value to use."],
        // The graph can add what is sent to the list that it has: this is a new entry then, and never gets another one's key.
        [{ creds: [shown.mail, { ...shown.pay, name: "sms" }] }, "creds.0.key holds [redacted], and it is not clear which value it stands for. Type the value to use."],
        [{ note: HIDDEN }, "note holds [redacted], which stands for a hidden value. Type the value to use, or take it out."],
        [{ creds: [{ [HIDDEN]: 1 }] }, "creds.0 has a name that holds [redacted], which stands for a hidden value. Type the name to use, or take it out."]
      ] as const) await expect(edit(values)).rejects.toMatchObject({ status: 422, code: "invalid_request", message: words });
      expect(requests).toHaveLength(before);
      await edit({ creds: [shown.pay, shown.mail] });
      expect(sentOn(requests)).toEqual({ creds: [PAY, MAIL] });
    });

    it("is refused where the graph cannot be read, and is a text like any other where nothing is hidden", async () => {
      const unread = await serve({ secrets, holds, subgraphs: {} });
      await expect(write(unread.client, unread.thread.id, { values: { creds: [shown.pay] }, checkpointNs: NS })).rejects.toMatchObject({ status: 422, message: expect.stringContaining("creds.0.key holds [redacted]") });
      const plain = await serve({ secrets, holds: { creds: [] } });
      await write(plain.client, plain.thread.id, { values: { note: HIDDEN }, asNode: "inner" });
      expect(sentOn(plain.requests)).toEqual({ note: HIDDEN });
    });
  });

  it("a state write into a namespace without a checkpointId reaches the graph (the shared parser leaves that rule to native workflows)", async () => {
    const { client, thread, requests } = await serve();
    const written = await write(client, thread.id, { values: { count: 5 }, asNode: "inner", checkpointNs: NS });
    expect(written.run.status).toBe("succeeded");
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { update: { count: 5 }, checkpoint_id: "sdk-1", as_node: "inner", checkpoint_ns: NS } });
  });
});
