// Time travel and entry introspection on the client: `client.graph` and `client.schemas`, and `runs.rerun`,
// `runs.continue`, `runs.resume`, `runs.checkpoints`, `runs.checkpoint`, `runs.previewFork` and `runs.fork`. Each
// method is checked against the `/studio/v1` route it stands for (method, path, query, headers and body), and each
// refusal against the typed error it becomes. No server runs: a fake fetch records each request and answers it.
// `prefer: respond-async` goes only with `background` (a rerun that waits sends `respond-early`), an Idempotency-Key only on a rerun
// or a fork, and nothing is retried.
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError, type RemoteAgentClient, type RemoteForkRequest } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ENTRY = "support desk/v2";
const ENTRY_PATH = "/studio/v1/entries/support%20desk%2Fv2";
const RUN = "run 1/a";
const RUN_PATH = "/studio/v1/runs/run%201%2Fa";
const CHECKPOINT = "cp 3/b";
const FORK = { checkpointId: "cp_2", patch: [{ nodeId: "draft", op: "replace", path: "/text", value: "Shorter." }], reason: "try a shorter draft" } as const;
const RESUME = { checkpointId: "cp_4", approval: { nodeId: "review", approved: true } } as const;

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly text: string | undefined;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`. */
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const text = typeof init?.body === "string" ? init.body : undefined;
    const call: Call = {
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      text,
      body: text === undefined ? undefined : JSON.parse(text) as unknown,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** A run as the server shows it. */
const RUN_VIEW = {
  id: "run_2", workflowId: "support", traceId: "trace_2", status: "queued", createdAt: "2026-11-16T10:00:00.000Z",
  updatedAt: "2026-11-16T10:00:00.000Z", startedAt: "2026-11-16T10:00:00.000Z", endedAt: null, output: null,
  supersteps: 0, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support",
  lineage: { relation: "fork", parentRunId: "run_1", parentCheckpointId: "cp_2", rootRunId: "run_1" }
};
const CHECKPOINT_STATE = { runId: "run_1", threadId: "thread_1", checkpoint: { id: "cp_2", phase: "after_step", superstep: 1 } };
const PLAN = {
  kind: "fork", runId: "run_1", checkpointId: "cp_2", step: 2, editedNodeIds: ["draft"], inheritedNodeIds: ["plan"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["review"], wasFrontier: ["review"], willRun: ["review", "send"],
  nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [],
  drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: ["Messages already sent stay sent."]
};

describe("time travel: one request per operation", () => {
  it("sends typed state envelopes and legacy arrays unchanged for preview and fork", async () => {
    const { calls, fetch } = recorder(() => json(200, { run: RUN_VIEW, plan: PLAN }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const requests: readonly RemoteForkRequest[] = [
      { checkpointId: "cp", patch: { state: [{ channel: "count", update: 2 }] } },
      { checkpointId: "cp", patch: { nodes: FORK.patch, state: [{ channel: "meta", update: { keep: true } }] } },
      FORK
    ];
    const expectedBodies = structuredClone(requests.flatMap((request) => [request, request]));
    for (const request of requests) {
      await client.runs.previewFork(RUN, request);
      await client.runs.fork(RUN, request);
    }
    expect(calls.map((call) => call.body)).toEqual(expectedBodies);
  });
  it("graph, schemas, rerun, continue, resume, checkpoints, checkpoint, previewFork and fork", async () => {
    const { calls, fetch } = recorder(() => json(200, RUN_VIEW));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.graph(ENTRY);
    await client.graph(ENTRY, { xray: 2 });
    await client.graph(ENTRY, { xray: 0 });
    await client.graph(ENTRY, { xray: -1 });
    await client.schemas(ENTRY);
    await client.runs.rerun(RUN);
    await client.runs.rerun(RUN, { multitaskStrategy: "enqueue", afterSeconds: 30 });
    await client.runs.continue(RUN);
    await client.runs.continue(RUN, { checkpointId: "cp_5", breakpoints: { before: ["review"] } });
    await client.runs.resume(RUN, RESUME);
    await client.runs.checkpoints(RUN);
    await client.runs.checkpoints(RUN, { limit: 5 });
    await client.runs.checkpoints(RUN, { before: "cp 9" });
    await client.runs.checkpoints(RUN, { limit: 5, before: "cp 9" });
    await client.runs.checkpoint(RUN, CHECKPOINT);
    await client.runs.previewFork(RUN, FORK);
    await client.runs.fork(RUN, FORK);
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["GET", `${ENTRY_PATH}/graph`, undefined],
      ["GET", `${ENTRY_PATH}/graph?xray=2`, undefined],
      ["GET", `${ENTRY_PATH}/graph`, undefined],
      ["GET", `${ENTRY_PATH}/graph`, undefined],
      ["GET", `${ENTRY_PATH}/schemas`, undefined],
      ["POST", `${RUN_PATH}/rerun`, {}],
      ["POST", `${RUN_PATH}/rerun`, { multitaskStrategy: "enqueue", afterSeconds: 30 }],
      ["POST", `${RUN_PATH}/continue`, {}],
      ["POST", `${RUN_PATH}/continue`, { checkpointId: "cp_5", breakpoints: { before: ["review"] } }],
      ["POST", `${RUN_PATH}/resume`, RESUME],
      ["GET", `${RUN_PATH}/checkpoints`, undefined],
      ["GET", `${RUN_PATH}/checkpoints?limit=5`, undefined],
      ["GET", `${RUN_PATH}/checkpoints?before=cp+9`, undefined],
      ["GET", `${RUN_PATH}/checkpoints?limit=5&before=cp+9`, undefined],
      ["GET", `${RUN_PATH}/checkpoints/cp%203%2Fb`, undefined],
      ["POST", `${RUN_PATH}/fork?dryRun=1`, FORK],
      ["POST", `${RUN_PATH}/fork`, FORK]
    ]);
    expect(calls[1]!.url).toBe(`${BASE}/studio/v1/entries/support%20desk%2Fv2/graph?xray=2`);
    expect(calls[15]!.url).toBe(`${BASE}/studio/v1/runs/run%201%2Fa/fork?dryRun=1`);
    expect(calls.filter((call) => call.path.includes("dryRun"))).toHaveLength(1);
    for (const call of calls) {
      const label = `${call.method} ${call.path}`;
      expect(call.headers.get("authorization"), label).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("accept"), label).toBe("application/json");
      expect(call.headers.get("content-type"), label).toBe(call.body === undefined ? null : "application/json");
      // A rerun waits for its run unless it asks for a background answer: it asks for the early head.
      expect(call.headers.get("prefer"), label).toBe(call.path.endsWith("/rerun") ? "respond-early" : null);
      expect(call.headers.get("idempotency-key"), label).toBeNull();
      expect(call.init?.credentials, label).toBe("omit");
      expect(call.init?.redirect, label).toBe("manual");
      expect(call.url, label).not.toContain(TOKEN);
    }
  });

  it("sends respond-async only with background (a rerun that waits asks for respond-early), and an Idempotency-Key only on a rerun or a fork", async () => {
    const { calls, fetch } = recorder(() => json(202, RUN_VIEW));
    const client = connect(BASE, { token: TOKEN, fetch });
    const stray = { background: true, idempotencyKey: "stray-key" } as never;
    await client.runs.rerun(RUN, {}, { background: true, idempotencyKey: "rerun-key" });
    await client.runs.rerun(RUN, undefined, { background: false, idempotencyKey: "rerun-key-2" });
    await client.runs.rerun(RUN, { durability: "exit" }, { background: false });
    await client.runs.fork(RUN, FORK, { background: true, idempotencyKey: "fork-key" });
    await client.runs.fork(RUN, FORK, { idempotencyKey: "fork-key-2" });
    await client.runs.fork(RUN, FORK, { background: true });
    await client.runs.continue(RUN, {}, stray);
    await client.runs.continue(RUN, undefined, { background: false });
    await client.runs.resume(RUN, RESUME, stray);
    await client.runs.resume(RUN, RESUME, { background: false });
    await client.runs.previewFork(RUN, FORK, stray);
    await client.runs.checkpoints(RUN, stray);
    await client.runs.checkpoint(RUN, CHECKPOINT, stray);
    await client.graph(ENTRY, stray);
    await client.schemas(ENTRY, stray);
    expect(calls.map((call) => [call.method, call.path, call.headers.get("prefer"), call.headers.get("idempotency-key")])).toEqual([
      ["POST", `${RUN_PATH}/rerun`, "respond-async", "rerun-key"],
      ["POST", `${RUN_PATH}/rerun`, "respond-early", "rerun-key-2"],
      ["POST", `${RUN_PATH}/rerun`, "respond-early", null],
      ["POST", `${RUN_PATH}/fork`, "respond-async", "fork-key"],
      ["POST", `${RUN_PATH}/fork`, null, "fork-key-2"],
      ["POST", `${RUN_PATH}/fork`, "respond-async", null],
      ["POST", `${RUN_PATH}/continue`, "respond-async", null],
      ["POST", `${RUN_PATH}/continue`, null, null],
      ["POST", `${RUN_PATH}/resume`, "respond-async", null],
      ["POST", `${RUN_PATH}/resume`, null, null],
      ["POST", `${RUN_PATH}/fork?dryRun=1`, null, null],
      ["GET", `${RUN_PATH}/checkpoints`, null, null],
      ["GET", `${RUN_PATH}/checkpoints/cp%203%2Fb`, null, null],
      ["GET", `${ENTRY_PATH}/graph`, null, null],
      ["GET", `${ENTRY_PATH}/schemas`, null, null]
    ]);
    expect(calls.map((call) => call.body)).toEqual([
      {}, {}, { durability: "exit" }, FORK, FORK, FORK, {}, {}, RESUME, RESUME, FORK, undefined, undefined, undefined, undefined
    ]);
    for (const call of calls) {
      expect(call.text ?? "", `${call.method} ${call.path}`).not.toContain("background");
      expect(call.text ?? "", `${call.method} ${call.path}`).not.toContain("idempotencyKey");
    }
  });

  it("passes the server's answers through as they are", async () => {
    const graph = {
      protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: "support", name: "Support",
      fingerprint: "sha256:abc", entryNodeIds: ["plan"], outputNodeId: "send", xray: { requested: 1, available: 2 },
      nodes: [{ id: "plan", localId: "plan", parentId: null, depth: 0, kind: "agent", label: "Plan", description: null, config: null, fingerprint: "sha256:def", subgraph: null }],
      edges: [{ id: "e1", localId: "e1", parentId: null, source: "plan", target: "send", kind: null, label: null, condition: null, config: null }],
      issues: [{ severity: "info", code: "xray_depth_cut", path: "$.nodes[0]", message: "Opened 1 of 2 levels.", nodeId: "plan", edgeId: null }]
    };
    const schemas = {
      protocol: "studio-schemas/1", entryId: "support", input: { source: "manifest", schema: { type: "object" } }, output: null, state: null,
      tools: [{ name: "lookup", description: "Looks up an order.", input: { type: "object" }, nodeIds: ["lookup"] }]
    };
    const history = { order: "newest_first", items: [CHECKPOINT_STATE], before: "cp_1" };
    const { fetch } = recorder((call) => {
      if (call.path.endsWith("/graph")) return json(200, graph);
      if (call.path.endsWith("/schemas")) return json(200, schemas);
      if (call.path.endsWith("/checkpoints")) return json(200, history);
      if (call.path.includes("/checkpoints/")) return json(200, CHECKPOINT_STATE);
      if (call.path.endsWith("?dryRun=1")) return json(200, { plan: PLAN });
      if (call.path.endsWith("/fork")) return json(202, { run: RUN_VIEW, plan: PLAN });
      return json(200, RUN_VIEW);
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.graph(ENTRY)).toEqual(graph);
    expect(await client.schemas(ENTRY)).toEqual(schemas);
    expect(await client.runs.checkpoints(RUN)).toEqual(history);
    expect(await client.runs.checkpoint(RUN, CHECKPOINT)).toEqual(CHECKPOINT_STATE);
    expect(await client.runs.previewFork(RUN, FORK)).toEqual({ plan: PLAN });
    expect(await client.runs.fork(RUN, FORK, { background: true })).toEqual({ run: RUN_VIEW, plan: PLAN });
    expect(await client.runs.rerun(RUN)).toEqual(RUN_VIEW);
    expect(await client.runs.continue(RUN)).toEqual(RUN_VIEW);
    expect(await client.runs.resume(RUN, RESUME)).toEqual(RUN_VIEW);
  });

  it("passes a caller's signal to every request, and a stopped request rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.init?.signal?.aborted === true) throw call.init.signal.reason;
      return json(200, RUN_VIEW);
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const signal = controller.signal;
    await client.graph(ENTRY, { xray: 1, signal });
    await client.schemas(ENTRY, { signal });
    await client.runs.rerun(RUN, {}, { signal });
    await client.runs.continue(RUN, {}, { signal });
    await client.runs.resume(RUN, RESUME, { signal });
    await client.runs.checkpoints(RUN, { limit: 2, signal });
    await client.runs.checkpoint(RUN, CHECKPOINT, { signal });
    await client.runs.previewFork(RUN, FORK, { signal });
    await client.runs.fork(RUN, FORK, { signal });
    expect(calls).toHaveLength(9);
    for (const call of calls) {
      expect(call.init?.signal, `${call.method} ${call.path}`).toBe(signal);
      expect(call.text ?? "", `${call.method} ${call.path}`).not.toContain("signal");
      expect(call.path, `${call.method} ${call.path}`).not.toContain("signal");
    }
    expect(calls[5]!.path).toBe(`${RUN_PATH}/checkpoints?limit=2`);
    controller.abort(new Error("stopped by the caller"));
    await expect(client.runs.fork(RUN, FORK, { signal })).rejects.toThrow("stopped by the caller");
    await expect(client.graph(ENTRY, { signal })).rejects.toThrow("stopped by the caller");
  });
});

describe("time travel: refusals", () => {
  const cases: Array<[string, number, Record<string, unknown>, (client: RemoteAgentClient) => Promise<unknown>]> = [
    ["the graph of an entry that is not there", 404,
      { code: "not_found", message: "No entry has this id." },
      (client) => client.graph("missing")],
    ["the schemas of an entry that is not there", 404,
      { code: "not_found", message: "No entry has this id." },
      (client) => client.schemas("missing")],
    ["a rerun on a busy thread", 409,
      { code: "thread_busy", message: "The thread has a run that has not ended." },
      (client) => client.runs.rerun(RUN, { multitaskStrategy: "reject" }, { idempotencyKey: "rerun-key" })],
    ["a continue of a run that has moved past the checkpoint", 409,
      { code: "conflict", message: "The run has moved past this checkpoint." },
      (client) => client.runs.continue(RUN, { checkpointId: "cp_old" }, { background: true })],
    ["a resume without the decision the run waits for", 400,
      { code: "invalid_request", message: "approval is required." },
      (client) => client.runs.resume(RUN, { checkpointId: "cp_4" })],
    ["a checkpoint the run does not have", 404,
      { code: "not_found", message: "The run has no such checkpoint." },
      (client) => client.runs.checkpoint(RUN, "cp_missing")],
    ["a checkpoint page with a limit the server does not take", 400,
      { code: "invalid_request", message: "limit must be 1 to 200." },
      (client) => client.runs.checkpoints(RUN, { limit: 1000 })],
    ["a fork preview from a child step", 422,
      { code: "fork_child_level", message: "Forks start at the parent level." },
      (client) => client.runs.previewFork(RUN, { ...FORK, ns: ["research"] })],
    ["a fork after the entry's code changed", 409,
      { code: "conflict", message: "The entry's code changed since the run; acknowledge it to run with the current code." },
      (client) => client.runs.fork(RUN, FORK, { background: true, idempotencyKey: "fork-key" })]
  ];

  it.each(cases)("%s is a RemoteAgentError with the server's status and code, sent once", async (_label, status, error, call) => {
    const { calls, fetch } = recorder(() => json(status, { error }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(call(client));
    expect([refused.status, refused.code]).toEqual([status, error.code]);
    expect(refused.message).toContain(String(error.message));
    expect(isRemoteAgentError(refused, String(error.code))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("a proxy's 503 is refused, not retried, even with an Idempotency-Key", async () => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const client = connect(BASE, { token: TOKEN, fetch });
    for (const attempt of [
      () => client.runs.fork(RUN, FORK, { idempotencyKey: "fork-key" }),
      () => client.runs.rerun(RUN, {}, { idempotencyKey: "rerun-key" }),
      () => client.runs.checkpoints(RUN)
    ]) {
      const refused = await refusal(attempt());
      expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    }
    expect(calls).toHaveLength(3);
  });

  it("a server that cannot be reached is a network_error with no status, sent once", async () => {
    let sent = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { sent += 1; throw new TypeError("fetch failed"); } });
    const offline = await refusal(client.runs.resume(RUN, RESUME, { background: true }));
    expect([offline.status, offline.code]).toEqual([null, "network_error"]);
    expect(sent).toBe(1);
  });

  it("no refusal carries the token", async () => {
    const needle = "synthetic-time-travel-token";
    const { fetch } = recorder(() => json(409, { error: { code: "conflict", message: `bad ${needle}`, details: { echo: needle } } }));
    const client = connect(BASE, { token: needle, fetch });
    const refused = await refusal(client.runs.fork(RUN, FORK));
    for (const text of [refused.message, JSON.stringify(refused), JSON.stringify(refused.details ?? null)]) expect(text).not.toContain(needle);
  });
});
