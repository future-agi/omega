// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run. Real Studio HTTP routes, the
// bridge adapter and the SQLite dev store carry the simulated frames. The frames follow the Python adapter: a single
// interrupt() sends its value, several send [{id, value}], a compiled breakpoint sends {breakpoint, node}; a resume
// sends a plain answer, an {__omega_command__: {resume_map}} envelope keyed by interrupt id, or any value at a breakpoint.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, listInterrupts, resolveInterrupt, resolveInterrupts, type StudioResumeRequest } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const graph: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: []
};
// The same simulated graph describing its root topology, so a command's goto can be checked against its nodes.
const steered: BridgeDescribedEntry = { ...graph, id: "steered", graph: {
  schema: "langgraph-root/1",
  nodes: [{ id: "__start__", label: "__start__" }, { id: "ask", label: "ask" }, { id: "side", label: "side" }, { id: "__end__", label: "__end__" }],
  edges: [{ source: "__start__", target: "ask", conditional: false, label: null }, { source: "ask", target: "__end__", conditional: false, label: null },
    { source: "__start__", target: "side", conditional: false, label: null }, { source: "side", target: "__end__", conditional: false, label: null }]
} };
const parking: AgentWorkflow = {
  id: "parking", name: "Native workflow wait", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const PAUSES: Record<string, unknown> = {
  single: { question: "ok?" },
  list: [{ id: "a", value: { question: "first?" } }, { id: "b", value: { question: "second?" } }],
  breakpoint: { breakpoint: "before", node: "tools" },
  options: [{ id: "yes", value: "Approve" }]
};

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/langgraph-interrupts", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const entered = barrier(), finish = barrier();
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    if (request.input === "hold") { entered.release(); await finish.promise; }
    const pause = typeof request.input === "string" ? PAUSES[request.input] : undefined;
    const [event, data] = pause !== undefined && request.resume === null
      ? ["interrupt", { value: pause }] : ["final", { output: { resumedWith: request.resume } }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge, threads: new BridgeThreadStore(dataRoot, graph.id),
    hidden: [], lastLine: () => "" });
  const steeredBody = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: steered, client: bridge, threads: new BridgeThreadStore(dataRoot, steered.id),
    hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: {
    root, name: "langgraph-interrupts-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body },
      { id: steered.id, kind: "bridge", label: steered.label, source: { module: "./omega.studio.json#bridge", export: steered.id }, body: steeredBody },
      { id: parking.id, kind: "workflow", label: parking.name, source: { module: "./parking.ts", export: "workflow" },
        body: { workflow: parking, agents: [], tools: [], fixture: { workflow: parking } } }
    ]
  } });
  cleanups.push(async () => { finish.release(); await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const waitingRun = async (input: string, entryId = graph.id) => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    return { run, rows: (await listInterrupts(client, { runId: run.id })).interrupts };
  };
  return { client, devStore, requests, waitingRun, entered, finish };
}

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("a LangGraph interrupt() or compiled breakpoint answered from Studio (scripted bridge, real HTTP and SQLite)", () => {
  it("lists one pending answer row carrying the interrupt value, and an answer resumes the graph with it", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: run.id, kind: "wait", status: "pending", input: { question: "ok?" }, answerSchema: null,
      breakpoint: null, decisions: ["answer"] });
    const resolved = await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "yes" });
    expect(resolved.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "answer", answer: "yes" } });
    expect(resolved.run.status).toBe("succeeded");
    expect(requests.at(-1)!.resume).toBe("yes");
    expect((await client.getRun(run.id)).output).toEqual({ resumedWith: "yes" });
    expect((await listInterrupts(client, { runId: run.id })).interrupts).toEqual([]);
  });

  it("keeps an answer that looks like a resume envelope an ordinary value", async () => {
    const { client, requests, waitingRun } = await serve();
    const { rows } = await waitingRun("single");
    const answer = { __omega_command__: { goto: "elsewhere" } };
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: answer } });
  });

  it("refuses a null answer, which LangGraph cannot resume with, and leaves the row pending", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single");
    await expect(resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: null }))
      .rejects.toMatchObject({ status: 422, code: "invalid_answer" });
    expect(requests).toHaveLength(1);
    expect((await listInterrupts(client, { runId: run.id })).interrupts).toMatchObject([{ id: rows[0]!.id, status: "pending" }]);
  });

  it("lists one row per interrupt id, and answering both sends one resume map keyed by id", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("list");
    expect(rows.map((row) => [row.kind, row.input])).toEqual([["wait", { question: "first?" }], ["wait", { question: "second?" }]]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    const result = await resolveInterrupts(client, { resolutions: [
      { interruptId: rows[0]!.id, decision: "answer", answer: "one" }, { interruptId: rows[1]!.id, decision: "answer", answer: { n: 2 } }
    ] });
    expect(result.receipts).toHaveLength(2);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { a: "one", b: { n: 2 } } } });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("answering one of several interrupts sends a resume map with just that id", async () => {
    const { client, requests, waitingRun } = await serve();
    const { rows } = await waitingRun("list");
    const second = rows.find((row) => JSON.stringify(row.input) === JSON.stringify({ question: "second?" }))!;
    await resolveInterrupt(client, second.id, { decision: "answer", answer: "only b" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { b: "only b" } } });
  });

  it("keeps a one-item list an interrupt's own value: the adapter sends a list only when several interrupts wait", async () => {
    const { client, requests, waitingRun } = await serve();
    const { rows } = await waitingRun("options");
    expect(rows).toMatchObject([{ kind: "wait", input: [{ id: "yes", value: "Approve" }] }]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "yes" });
    expect(requests.at(-1)!.resume).toBe("yes");
  });

  it("shows a compiled breakpoint as a breakpoint row whose Continue resumes without an answer", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("breakpoint");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "breakpoint", nodeId: "tools", input: null, decisions: ["continue"],
      breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] } });
    await expect(resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "no" })).rejects.toMatchObject({ status: 422 });
    const resolved = await resolveInterrupt(client, rows[0]!.id, { decision: "continue" });
    expect(resolved.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "continue", answer: null } });
    expect(resolved.run.status).toBe("succeeded");
    // The adapter continues a static pause from its checkpoint whatever the resume carries; Studio sends the run's
    // own input, exactly as a plain resume of the run does, and never an answer.
    expect(requests.at(-1)!.resume).toBe("breakpoint");
  });

  it("refuses a decision while another run executes on the thread, and the row stays pending", async () => {
    const { client, requests, entered, finish } = await serve();
    const thread = await client.createThread({ entryId: graph.id });
    const run = await client.runOnThread(thread.id, { input: "single" });
    const [row] = (await listInterrupts(client, { runId: run.id })).interrupts;
    const other = client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await entered.promise;
    await expect(resolveInterrupt(client, row!.id, { decision: "answer", answer: "yes" })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
    expect(requests.map((request) => request.resume)).toEqual([null, null]);
    expect((await listInterrupts(client, { runId: run.id })).interrupts).toMatchObject([{ id: row!.id, status: "pending" }]);
    finish.release();
    await other;
  });

  it("resumeRun with a LangGraph command sends one native Command envelope of its resume, update and goto", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single", steered.id);
    const answer = { __omega_command__: "an ordinary answer" };
    const resumed = await client.resume(run.id, { checkpointId: rows[0]!.checkpointId, command: { resume: answer, update: { note: "n" }, goto: ["side"] } } as StudioResumeRequest);
    expect(resumed.status).toBe("succeeded");
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: answer, update: { note: "n" }, goto: ["side"] } });
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts)
      .toMatchObject([{ id: rows[0]!.id, status: "resolved", resolution: { decision: "answer", answer } }]);
    const several = await waitingRun("list", steered.id);
    await client.resume(several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { resume: { b: "two" }, goto: "side" } } as StudioResumeRequest);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { b: "two" }, goto: "side" } });
  });

  it("a waiting LangGraph bridge run accepts resume with command {resume, goto: \"<node>\", update: {k: v}}", async () => {
    // The request the Studio page's Command editor sends (studio-ui interrupts/command-input.ts resumeRequestFor).
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single", steered.id);
    const resumed = await client.resume(run.id, { checkpointId: rows[0]!.checkpointId, command: { resume: "yes", goto: "side", update: { note: "n" } } });
    expect(resumed.status).toBe("succeeded");
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "yes", update: { note: "n" }, goto: "side" } });
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts)
      .toMatchObject([{ id: rows[0]!.id, status: "resolved", resolution: { decision: "answer", answer: "yes" } }]);
  });

  it("leaves a goto to the adapter when the entry describes no graph to check it against", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single");
    await client.resume(run.id, { checkpointId: rows[0]!.checkpointId, command: { resume: "x", goto: "anywhere" } } as StudioResumeRequest);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "x", goto: "anywhere" } });
  });

  it("refuses a resumeRun command no LangGraph interrupt() waits for, before anything is sent", async () => {
    const { client, requests, waitingRun } = await serve();
    const breakpoint = await waitingRun("breakpoint", steered.id);
    const several = await waitingRun("list", steered.id);
    const parked = await waitingRun("question", parking.id);
    const sent = requests.length;
    const refusals: Array<[string, Record<string, unknown>, number]> = [
      [breakpoint.run.id, { checkpointId: breakpoint.rows[0]!.checkpointId, command: { goto: "tools" } }, 409],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { resume: "not a map" } }, 409],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { resume: { unknown: "x" } } }, 409],
      [parked.run.id, { checkpointId: parked.rows[0]!.checkpointId, command: { resume: "fine" } }, 409],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: {} }, 400],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { resume: null } }, 400],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { graph: "PARENT" } }, 400],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { goto: [] } }, 400],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { resume: { b: "two" }, goto: "nowhere" } }, 409],
      [several.run.id, { checkpointId: several.rows[0]!.checkpointId, command: { goto: ["side", "__end__"] } }, 409]
    ];
    for (const [runId, request, status] of refusals) {
      await expect(client.resume(runId, request as never), JSON.stringify(request)).rejects.toMatchObject({ status });
    }
    expect(requests).toHaveLength(sent);
    for (const run of [breakpoint.run, several.run, parked.run]) expect((await client.getRun(run.id)).status).toBe("waiting");
  });

  it("checks a goto against the nodes the adapter accepts: __start__ is one, __end__ is not", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single", steered.id);
    const sent = requests.length;
    await expect(client.resume(run.id, { checkpointId: rows[0]!.checkpointId, command: { goto: "__end__" } } as StudioResumeRequest))
      .rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(sent);
    await client.resume(run.id, { checkpointId: rows[0]!.checkpointId, command: { resume: "x", goto: "__start__" } } as StudioResumeRequest);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "x", goto: "__start__" } });
  });

  it("sends goto Send targets and update pairs verbatim; a Send to a node the graph lacks, or to __start__, is refused with 409", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("single", steered.id);
    const checkpointId = rows[0]!.checkpointId;
    const sent = requests.length;
    for (const goto of [{ node: "nowhere", input: {} }, ["side", { node: "nowhere", input: {} }], { node: "__start__", input: {} }, [{ node: "__end__", input: 1 }]]) {
      await expect(client.resume(run.id, { checkpointId, command: { resume: "x", goto } } as unknown as StudioResumeRequest), JSON.stringify(goto))
        .rejects.toMatchObject({ status: 409 });
    }
    expect(requests).toHaveLength(sent);
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const command = { resume: "x", update: [["note", "a"], ["note", "b"]], goto: ["side", { node: "ask", input: { total: 3 } }] };
    await client.resume(run.id, { checkpointId, command } as unknown as StudioResumeRequest);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: command });
    const unchecked = await waitingRun("single");
    await client.resume(unchecked.run.id, { checkpointId: unchecked.rows[0]!.checkpointId, command: { goto: { node: "anywhere", input: null } } } as unknown as StudioResumeRequest);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { goto: { node: "anywhere", input: null } } });
  });

  it("refuses a goto or resume map over the bounds the process accepts with 400, before anything is sent", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("list", steered.id);
    const sent = requests.length;
    const checkpointId = rows[0]!.checkpointId;
    const many = (count: number) => Array.from({ length: count }, (_, index) => `n${index}`);
    for (const command of [
      { goto: many(257) }, { goto: "x".repeat(121) }, { goto: ["side", "y".repeat(121)] },
      { resume: Object.fromEntries(many(257).map((id) => [id, "a"])) }
    ]) {
      await expect(client.resume(run.id, { checkpointId, command } as StudioResumeRequest), JSON.stringify(command).slice(0, 80))
        .rejects.toMatchObject({ status: 400 });
    }
    expect(requests).toHaveLength(sent);
    expect((await client.getRun(run.id)).status).toBe("waiting");
  });

  it("leaves a native workflow wait as it was", async () => {
    const { client, devStore, waitingRun } = await serve();
    const { run, rows } = await waitingRun("question", parking.id);
    expect(rows).toMatchObject([{ kind: "wait", key: "answer", nodeId: "answer", input: "question" }]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "fine" });
    const record = (await devStore.runs.get(run.id))!;
    expect(record.status).toBe("succeeded");
    expect(record.input.metadata?.workflowResumes).toEqual({ answer: "fine" });
  });
});
