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
// `upgraded` records the question with an entry that names no checkpoint capability (a LangGraph release Omega was not tested
// with), then serves the same store with one that names them all and reads the native head with it.
// `cutOff` makes the next attempt's worker exit right after Studio recorded that event (a checkpoint of the graph).
async function serve(options: { crash?: boolean; cutOff?: "workflow.started" | "workflow.checkpointed"; askAgain?: boolean; native?: () => unknown; upgraded?: () => unknown; untested?: boolean; asks?: unknown } = {}) {
  const asked = options.asks ?? [{ id: "int-a", value: { question: "Approve A?" } }, { id: "int-b", value: { question: "Approve B?" } }];
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-continue-waiting-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [];
  const replayed: unknown[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (url.endsWith("/replay")) {
      replayed.push((JSON.parse(String(init.body)) as { checkpointId: unknown }).checkpointId);
      return sse(frame("update", { node: "finish", data: { event: "graph_update" } }) + frame("final", { output: { replayed: true } }));
    }
    if (url.endsWith("/history")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    return request.resume === null || options.askAgain === true
      ? sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("interrupt", { value: asked }))
      : sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("final", { output: { answered: request.resume } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id } };
  const open = async (entry: BridgeDescribedEntry, native: (() => unknown) | undefined) => {
    // The shipped remote-app seam, with a scripted worker dispatcher (not process/IPC execution proof).
    const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: [], lastLine: () => "" });
    const execute: StudioRemoteExecute = async (_generation, attempt) => {
      const crash = options.crash === true, cutOff = options.cutOff;
      options.crash = false;
      delete options.cutOff;
      const run = (attemptOptions: typeof attempt.options) => attempt.from === undefined
        ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attemptOptions)
        : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attemptOptions, ...attempt.from });
      if (cutOff !== undefined) return new Promise((_, reject) => void run({ ...attempt.options, onEvent: async (event) => {
        await attempt.options.onEvent?.(event);
        if (event.kind !== cutOff) return;
        reject(new StudioWorkerExited(12345, null, "SIGKILL", "exit"));
        await new Promise(() => undefined); // Nothing of this attempt goes on.
      } }));
      const result = await run(attempt.options);
      if (crash) throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
      return result;
    };
    const project = remoteProject({ root, name: "Bridge continue", source: "manifest", secretValues: [], tracing: "off", entries: [
      { ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }
    ] }, 1, execute, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      native === undefined ? undefined : (async () => native()) as never);
    return startStudioServer({ devStore, project });
  };
  const { checkpointReplay: _none, ...untested } = ENTRY;
  let server = await open(options.upgraded === undefined && options.untested !== true ? ENTRY : untested, options.native);
  cleanups.push(async () => { await server.close(); devStore.close(); });
  let client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: ENTRY.id });
  const started = await client.runOnThread(thread.id, { input: { message: "first message" } }).then(() => undefined, (error: unknown) => error);
  if (started !== undefined && !(started instanceof StudioClientError && started.status === 503)) throw started;
  // The same store under a new server, as after a restart: with tested packages (and what they read in the thread), or untested ones.
  const reopen = async (native: (() => unknown) | undefined): Promise<StudioClient> => {
    await server.close();
    server = await open(native === undefined ? untested : { ...ENTRY, subgraphReplay: "declared-subgraph-v1", stateEdit: "native-update-only-v1", stateEditContinue: "idle-root-sdk-v1", pendingInterrupts: "head-v1" }, native);
    return client = new StudioClient({ baseUrl: server.url, token: server.token });
  };
  if (options.upgraded !== undefined) await reopen(options.upgraded);
  const first = await client.getRun(devStore.threads.runsOf(thread.id)[0]!);
  return { client, thread, first, requests, replayed, devStore, options, reopen };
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

describe("a question recorded before Omega could read the graph's checkpoints", () => {
  const pending = () => ({ checkpointId: "sdk-1", interruptIds: ["int-a", "int-b"] });
  type Served = Awaited<ReturnType<typeof serve>>;
  const answers: ReadonlyArray<readonly [string, (served: Served) => Promise<unknown>]> = [
    ["resume", ({ client, first }) => client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, command: { resume: { "int-a": "yes" } } })],
    ["Continue with an answer", ({ client, first }) => continueWith(client, first.id, { checkpointId: first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } })],
    ["the interrupt's row", async ({ client, first }) => {
      const { interrupts } = await client.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${first.id}`);
      return client.send("POST", `/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`, { decision: "answer", answer: "yes" });
    }]
  ];

  it.each(answers)("is answered through %s while the thread still holds it", async (_route, answer) => {
    const served = await serve({ upgraded: pending });
    expect(served.first.status).toBe("waiting");
    await answer(served);
    await expect.poll(async () => (await served.client.getRun(served.first.id)).status).toBe("succeeded");
    expect(served.requests).toHaveLength(2);
    expect(JSON.stringify(served.requests[1]!.resume)).toContain('"int-a":"yes"');
  });

  it.each(answers)("is refused through %s once the thread holds another one, and nothing is sent", async (_route, answer) => {
    for (const interruptIds of [["int-b", "int-later"], ["int-a", "int-b", "int-later"], ["int-a"], []]) {
      const served = await serve({ upgraded: () => ({ checkpointId: "sdk-9", interruptIds }) });
      expect(await refusal(answer(served))).toMatchObject({ status: 409, details: { refusal: "native_head_moved" } });
      expect(served.requests).toHaveLength(1);
      expect((await served.client.getRun(served.first.id)).status).toBe("waiting");
    }
  });

  it("is refused when the thread cannot be read, or when the question was recorded without its id", async () => {
    const unread = await serve({ upgraded: () => ({ status: "failed" }) });
    expect(await refusal(answers[0]![1](unread))).toMatchObject({ status: 409, details: { refusal: "native_head_unreadable" } });
    const unnamed = await serve({ upgraded: pending, asks: "Approve?" });
    expect(await refusal(unnamed.client.send("POST", `/studio/v1/runs/${unnamed.first.id}/resume`, { checkpointId: unnamed.first.lastCheckpointId, command: { resume: "yes" } })))
      .toMatchObject({ status: 409, details: { refusal: "native_head_moved" } });
    expect([unread.requests.length, unnamed.requests.length]).toEqual([1, 1]);
  });

  it("a compiled breakpoint is refused: it has no id, so another run of the thread may stand at the next one by now", async () => {
    const go = async ({ client, first }: Served) => {
      const { interrupts } = await client.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${first.id}`);
      return client.send("POST", `/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`, { decision: "continue" });
    };
    const asks = { breakpoint: "before", node: "done" };
    for (const upgraded of [() => ({ checkpointId: "sdk-1", interruptIds: [] }), () => ({ checkpointId: "sdk-9", interruptIds: [] }), pending]) {
      const served = await serve({ asks, upgraded });
      const error = await refusal(go(served));
      expect(error).toMatchObject({ status: 409, details: { refusal: "native_head_unknown" } });
      expect(error.message).toContain("Nothing ran. Start the run again.");
      expect(served.requests).toHaveLength(1);
      expect((await served.client.getRun(served.first.id)).status).toBe("waiting");
    }
  });

  it("is answered too when the question before it was recorded with tested packages", async () => {
    const served = await serve({ askAgain: true });
    const next = async (client: StudioClient) => {
      const run = await client.getRun(served.first.id);
      return client.send<{ status: string }>("POST", `/studio/v1/runs/${run.id}/resume`, { checkpointId: run.lastCheckpointId, command: { resume: { "int-a": "yes" } } });
    };
    expect((await next(await served.reopen(undefined))).status).toBe("waiting");
    served.options.askAgain = false;
    // The newest checkpoint Studio recorded is the first question's (sdk-1); the thread is at the second one's by now.
    const tested = await served.reopen(() => ({ checkpointId: "sdk-2", interruptIds: ["int-a", "int-b"] }));
    expect((await next(tested)).status).toBe("succeeded");
    expect(served.requests).toHaveLength(3);
  });
});

describe("a run cut off by a crash, while the server has LangGraph packages Omega was not tested with", () => {
  type Served = Awaited<ReturnType<typeof serve>>;
  const idle = (checkpointId: string) => () => ({ checkpointId, interruptIds: [] });
  /** Continue under untested packages changes nothing; with tested ones again it goes on from the last recorded checkpoint. */
  const keptThenContinued = async (served: Served, checkpointId: string) => {
    const id = served.first.id, cut = served.devStore.index.get(id)!;
    expect(cut).toMatchObject({ status: "interrupted", checkpoints: expect.anything() });
    expect(cut.checkpoints.at(-1)).toMatchObject({ phase: "after_superstep", state: { bridge: { sdkCheckpoint: { checkpointId } } } });
    const dispatched = served.requests.length;
    const untested = await served.reopen(undefined);
    for (let press = 0; press < 2; press += 1) {
      const error = await refusal(continueRun(untested, id));
      expect(error).toMatchObject({ status: 409, details: { refusal: "bridge_checkpoint_unreadable", runId: id, checkpointId: cut.lastCheckpointId } });
      expect(error.message).toContain("Nothing ran, and the run is kept as it is.");
    }
    expect(served.devStore.index.get(id)).toEqual(cut);
    expect([served.requests.length, served.replayed]).toEqual([dispatched, []]);
    const tested = await served.reopen(idle(checkpointId));
    expect(await continueRun(tested, id)).toMatchObject({ status: "succeeded", output: { replayed: true } });
    expect([served.requests.length, served.replayed]).toEqual([dispatched, [checkpointId]]);
  };

  it("is refused by Continue and kept, and continues once tested packages are back", async () => {
    await keptThenContinued(await serve({ cutOff: "workflow.checkpointed" }), "sdk-1");
  });

  it("is refused by Continue at a breakpoint it reached with untested packages, and nothing is sent", async () => {
    const served = await serve({ asks: { breakpoint: "before", node: "done" }, upgraded: idle("sdk-1") });
    const untested = await served.reopen(undefined);
    served.options.cutOff = "workflow.started";
    const { interrupts } = await untested.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${served.first.id}`);
    await untested.send("POST", `/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`, { decision: "continue" });
    await expect.poll(() => served.devStore.index.get(served.first.id)!.status).toBe("interrupted");
    const dispatched = served.requests.length;
    expect(await refusal(continueRun(await served.reopen(idle("sdk-9")), served.first.id))).toMatchObject({ status: 409, details: { refusal: "native_head_unknown" } });
    expect(served.requests).toHaveLength(dispatched);
  });

  it("is kept too when it paused with untested packages and went on with tested ones", async () => {
    const served = await serve({ upgraded: () => ({ checkpointId: "sdk-1", interruptIds: ["int-a", "int-b"] }) });
    served.options.cutOff = "workflow.checkpointed";
    await refusal(served.client.send("POST", `/studio/v1/runs/${served.first.id}/resume`, { checkpointId: served.first.lastCheckpointId, command: { resume: { "int-a": "yes" } } }));
    await expect.poll(() => served.devStore.index.get(served.first.id)!.status).toBe("interrupted");
    await keptThenContinued(served, "sdk-2");
  });

  it("is still told to answer its question when it was cut off at one", async () => {
    const served = await serve();
    served.options.cutOff = "workflow.started";
    await refusal(served.client.send("POST", `/studio/v1/runs/${served.first.id}/resume`, { checkpointId: served.first.lastCheckpointId, command: { resume: { "int-a": "yes" } } }));
    expect(served.devStore.index.get(served.first.id)!.status).toBe("interrupted");
    expect(await refusal(continueRun(await served.reopen(undefined), served.first.id))).toMatchObject({ status: 409, details: { refusal: "interrupt_pending" } });
  });
});

describe("two runs of one thread that wait", () => {
  type Served = Awaited<ReturnType<typeof serve>>;
  const row = async ({ client }: Served, runId: string) => {
    const { interrupts } = await client.send<{ interrupts: Array<{ id: string }> }>("GET", `/studio/v1/interrupts?runId=${runId}`);
    return `/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`;
  };
  const second = async ({ client, thread }: Served) => {
    const run = await client.send<{ id: string; status: string }>("POST", `/studio/v1/threads/${thread.id}/runs`, { entry: ENTRY.id, input: { message: "second message" } });
    expect(run.status).toBe("waiting");
    return run.id;
  };

  it.each([
    ["a breakpoint", { breakpoint: "before", node: "done" }, { decision: "continue" }],
    ["a question", undefined, { decision: "answer", answer: "yes" }]
  ] as const)("the older one at %s is refused where Omega cannot read the graph's checkpoints, and the newer one goes on", async (_name, asks, decision) => {
    const served = await serve({ untested: true, ...(asks === undefined ? {} : { asks }) });
    const newer = await second(served);
    const sent = served.requests.length;
    const error = await refusal(served.client.send("POST", await row(served, served.first.id), decision));
    expect(error).toMatchObject({ status: 409, details: { refusal: "newer_run_on_thread", newerRunId: newer } });
    expect(error.message).toContain(`Nothing ran. Decide on run ${newer}, or start a new run.`);
    expect(served.requests).toHaveLength(sent);
    expect((await served.client.getRun(served.first.id)).status).toBe("waiting");
    await served.client.send("POST", await row(served, newer), decision);
    await expect.poll(async () => (await served.client.getRun(newer)).status).toBe("succeeded");
  });

  it("the older one is refused by resume and by Continue too, and by its name when the thread moved on", async () => {
    const served = await serve({ untested: true });
    const newer = await second(served);
    const refused = { status: 409, details: { refusal: "newer_run_on_thread", newerRunId: newer } };
    expect(await refusal(resume(served.client, served.first.id, served.first.lastCheckpointId))).toMatchObject(refused);
    expect(await refusal(continueWith(served.client, served.first.id, { checkpointId: served.first.lastCheckpointId, answer: { interruptId: "int-a", value: "yes" } }))).toMatchObject(refused);
    const read = await serve({ native: () => ({ checkpointId: "sdk-9", interruptIds: ["int-a", "int-b"] }) });
    const after = await second(read);
    expect(await refusal(resume(read.client, read.first.id, read.first.lastCheckpointId))).toMatchObject({ status: 409, details: { refusal: "newer_run_on_thread", newerRunId: after } });
  });

  it("the older one is refused as a command on the thread too, once the newer one has ended, and keeps waiting", async () => {
    const served = await serve({ untested: true });
    const newer = await second(served);
    const command = (resume: unknown) => served.client.send("POST", `/studio/v1/threads/${served.thread.id}/runs`, { command: { resume } });
    await served.client.send("POST", await row(served, newer), { decision: "answer", answer: "yes" });
    await expect.poll(async () => (await served.client.getRun(newer)).status).toBe("succeeded");
    const sent = served.requests.length;
    const error = await refusal(command({ "int-a": "yes" }));
    expect(error).toMatchObject({ status: 409, details: { refusal: "newer_run_on_thread", newerRunId: newer } });
    expect(error.message).toContain("Nothing ran. Start a new run.");
    expect(served.requests).toHaveLength(sent);
    expect((await served.client.getRun(served.first.id)).status).toBe("waiting");
    const alone = await serve({ untested: true });
    expect(await alone.client.send("POST", `/studio/v1/threads/${alone.thread.id}/runs`, { command: { resume: { "int-a": "yes" } } })).toMatchObject({ id: alone.first.id, status: "succeeded" });
  });

  it("a run that was cancelled before it started holds nothing back", async () => {
    const served = await serve({ untested: true });
    const later = await served.client.send<{ id: string }>("POST", `/studio/v1/threads/${served.thread.id}/runs`, { entry: ENTRY.id, input: { message: "later" }, afterSeconds: 3600 }, { prefer: "respond-async" });
    await served.client.send("POST", `/studio/v1/runs/${later.id}/cancel`, {});
    await expect.poll(async () => (await served.client.getRun(later.id)).status).toBe("cancelled");
    await served.client.send("POST", await row(served, served.first.id), { decision: "answer", answer: "yes" });
    await expect.poll(async () => (await served.client.getRun(served.first.id)).status).toBe("succeeded");
  });
});

describe("a resume without an answer", () => {
  it("is refused at a waiting question and names it; nothing is sent and the run keeps waiting", async () => {
    for (const more of [{}, { metadata: { workflowResumes: {} } }, { input: { message: "first message" } }]) {
      const { client, first, requests } = await serve();
      const error = await refusal(client.send("POST", `/studio/v1/runs/${first.id}/resume`, { checkpointId: first.lastCheckpointId, ...more }));
      expect(error).toMatchObject({ status: 409, details: { refusal: "interrupt_pending", pendingInterruptIds: ["int-a", "int-b"] } });
      expect(error.message).toContain("this resume carries no answer");
      expect(error.message).not.toContain("first message");
      expect(requests).toHaveLength(1);
      expect((await client.getRun(first.id)).status).toBe("waiting");
    }
  });

  it("goes on at a compiled breakpoint, and with an answer in any of its forms at a question", async () => {
    const at = await serve({ asks: { breakpoint: "before", node: "done" } });
    expect(await resume(at.client, at.first.id, at.first.lastCheckpointId)).toMatchObject({ status: "succeeded" });
    for (const answer of [{ command: { resume: { "int-a": "yes" } } }, { metadata: { workflowResumes: { "langgraph:id:int-a": "yes" } } }]) {
      const served = await serve();
      expect(await served.client.send("POST", `/studio/v1/runs/${served.first.id}/resume`, { checkpointId: served.first.lastCheckpointId, ...answer }), JSON.stringify(answer)).toMatchObject({ status: "succeeded" });
      expect(JSON.stringify(served.requests[1]!.resume)).not.toContain("first message");
    }
  });
});
