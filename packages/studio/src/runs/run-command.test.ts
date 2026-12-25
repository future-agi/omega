// A thread run that carries a LangGraph Command (`POST /studio/v1/threads/{id}/runs` with `{ command: { resume?, update?, goto? } }`),
// through the real /studio/v1 routes on a file-backed dev store. Two kinds of entry wait on the thread:
// - a simulated LangGraph bridge entry (the omega-bridge/1 frames the Python adapter sends, NOT an actual LangGraph run; the
//   scripted bridge records each run request, so the Command envelope the adapter would receive is checked exactly);
// - a deterministic native workflow (no model) waiting at a wait step, whose `draft` output a state update writes.
// Fake-detector: the bridge's recorded resume must carry every field the command sent (a Send goto keeps its input), and the
// native run that carries on must hold both the answer and the written key.
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, listInterrupts, type StudioRunView } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const steered: BridgeDescribedEntry = {
  id: "steered", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [], graph: {
    schema: "langgraph-root/1",
    nodes: [{ id: "__start__", label: "__start__" }, { id: "ask", label: "ask" }, { id: "side", label: "side" }, { id: "__end__", label: "__end__" }],
    edges: [{ source: "__start__", target: "ask", conditional: false, label: null }, { source: "ask", target: "__end__", conditional: false, label: null },
      { source: "__start__", target: "side", conditional: false, label: null }, { source: "side", target: "__end__", conditional: false, label: null }]
  }
};
const PAUSES: Record<string, unknown> = { single: { question: "ok?" }, list: [{ id: "a", value: { question: "first?" } }, { id: "b", value: { question: "second?" } }] };

/** The same waiting workflow; `withChannels` declares reducer channels (`count` sums from 10, `items` appends from ["seed"]). */
function nativeEntry(withChannels = false): StudioProjectEntry {
  const id = withChannels ? "ask-channels" : "ask";
  const definition = defineWorkflow({
    id, name: id,
    steps: [inputStep("input"), decisionStep("draft"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }), outputStep("final")],
    edges: [workflowEdge("input", "draft"), workflowEdge("draft", "ask"), workflowEdge("ask", "final")]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = withChannels
    ? { ...definition.workflow, state: { channels: { count: { reducer: "sum", default: 10 }, items: { reducer: "append", default: ["seed"] } } } }
    : definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: { ...definition, workflow } as never } }
  };
}

/** Two waits, one after the other: input -> first (waits) -> second (waits) -> final. */
function twiceEntry(): StudioProjectEntry {
  const wait = (id: string) => waitStep(id, { resumeKey: id, config: {} });
  const definition = defineWorkflow({
    id: "twice", name: "twice", steps: [inputStep("input"), wait("first"), wait("second"), outputStep("final")],
    edges: [workflowEdge("input", "first"), workflowEdge("first", "second"), workflowEdge("second", "final")]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "twice", kind: "workflow", label: "twice", source: { module: "./entries/twice.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

/** The review's graph: input -> pre -> ask (waits) -> b, c -> post, and an extra node d with an edge into post. */
function fanEntry(): StudioProjectEntry {
  const definition = defineWorkflow({
    id: "fan", name: "fan",
    steps: [inputStep("input"), decisionStep("pre"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }),
      decisionStep("b"), decisionStep("c"), decisionStep("d"), outputStep("post")],
    edges: [workflowEdge("input", "pre"), workflowEdge("pre", "ask"), workflowEdge("ask", "b"), workflowEdge("ask", "c"),
      workflowEdge("b", "post"), workflowEdge("c", "post"), workflowEdge("d", "post")]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "fan", kind: "workflow", label: "fan", source: { module: "./entries/fan.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function serve(options: { readonly serve?: boolean } = {}) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/run-command", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const pause = typeof request.input === "string" ? PAUSES[request.input] : undefined;
    // A resume answered "again" (bare, or in a command envelope) waits at a second interrupt in the same run.
    const again = JSON.stringify(request.resume).includes('"again"');
    const [event, data] = pause !== undefined && (request.resume === null || again)
      ? ["interrupt", { value: again ? { question: "and then?" } : pause }] : ["final", { output: { resumedWith: request.resume } }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: steered, client: bridge, threads: new BridgeThreadStore(dataRoot, steered.id),
    hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, ...(options.serve === true ? { identity: { mode: "serve" as const, deployment: null, authHandlers: false } } : {}), project: {
    root, name: "run-command-simulation", source: "manifest", secretValues: [], entries: [
      { id: steered.id, kind: "bridge", label: steered.label, source: { module: "./omega.studio.json#bridge", export: steered.id }, body },
      nativeEntry(), nativeEntry(true), fanEntry(), twiceEntry()
    ]
  } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  const post = async (pathname: string, payload: unknown, headers: Record<string, string> = {}) => {
    const response = await decidedFetch(`${server.url}${pathname}`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(payload)
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  };
  const waitingRun = async (entryId: string, input: unknown) => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    return { thread, run, rows: (await listInterrupts(client, { runId: run.id })).interrupts };
  };
  const receiptIds = async (): Promise<string[]> => ((await (await decidedFetch(`${server.url}/studio/v1/receipts`, { headers: { authorization: `Bearer ${server.token}` } })).json()) as { receipts: Array<{ id: string }> }).receipts.map((item) => item.id);
  const command = (threadId: string, value: unknown, headers?: Record<string, string>) =>
    post(`/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { command: value }, headers);
  const raw = (pathname: string, payload: unknown) => decidedFetch(`${server.url}${pathname}`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  return { client, requests, post, raw, command, waitingRun, receiptIds, url: server.url, token: server.token };
}

const outputOf = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId && step.status === "succeeded").at(-1)?.output;

describe("a thread run with a LangGraph command, on a LangGraph bridge entry (scripted bridge, real HTTP and SQLite)", () => {
  it("sends resume, update and a goto with a Send as one native Command to the run waiting at the interrupt", async () => {
    const { client, requests, command, waitingRun } = await serve();
    const { thread, run, rows } = await waitingRun(steered.id, "single");
    const goto = [{ node: "side", input: { topic: "cats" } }, "ask"];
    const answered = await command(thread.id, { resume: "yes", update: { note: "n" }, goto });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ id: run.id, status: "succeeded" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "yes", update: { note: "n" }, goto } });
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts)
      .toMatchObject([{ id: rows[0]!.id, status: "resolved", resolution: { decision: "answer", answer: "yes" } }]);
    // Receipted as a resume of the waiting run, as resumeRun is, not as a new turn.
    const receipts = (await client.send<{ receipts: Array<{ action: string; runId: string | null }> }>("GET", "/studio/v1/receipts")).receipts;
    expect(receipts.filter((receipt) => receipt.runId === run.id).map((receipt) => receipt.action).sort()).toEqual(["run.resume", "run.start"]);
  });

  it("takes an update or a goto without resume, and a resume map when several interrupts wait", async () => {
    const { requests, command, waitingRun } = await serve();
    const one = await waitingRun(steered.id, "single");
    expect((await command(one.thread.id, { update: { note: "only" } })).body).toMatchObject({ id: one.run.id, status: "succeeded" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { update: { note: "only" } } });
    const two = await waitingRun(steered.id, "single");
    await command(two.thread.id, { goto: { node: "side", input: null } });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { goto: { node: "side", input: null } } });
    const several = await waitingRun(steered.id, "list");
    await command(several.thread.id, { resume: { a: "one", b: "two" }, goto: "side" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { a: "one", b: "two" }, goto: "side" } });
  });

  it("sends a repeated update key to the bridge as given: the graph's own channels decide whether it can take one", async () => {
    const { requests, command, waitingRun } = await serve();
    const { thread } = await waitingRun(steered.id, "single");
    const pairs = [["total", 1], ["note", "n"], ["total", 2]];
    const answered = await command(thread.id, { resume: "yes", update: pairs });
    expect(answered.status).toBe(200);
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "yes", update: pairs } });
  });

  it("answers 202 with the run when the request prefers respond-async, and a keyed retry replays that run without resuming again", async () => {
    const { requests, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun(steered.id, "single");
    const headers = { prefer: "respond-async", "idempotency-key": "command-once" };
    const first = await command(thread.id, { resume: "yes" }, headers);
    expect(first.status).toBe(202);
    expect(first.body.id).toBe(run.id);
    const sent = requests.length;
    const again = await command(thread.id, { resume: "yes" }, headers);
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body.id).toBe(run.id);
    expect(requests).toHaveLength(sent);
  });

  it("streams the resumed run from the stream start route, receipted as a resume", async () => {
    const { client, requests, raw, waitingRun } = await serve();
    const { thread, run } = await waitingRun(steered.id, "single");
    const response = await raw(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs/stream`, { command: { resume: "yes", goto: { node: "side", input: 1 } } });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBe(`/studio/v1/runs/${encodeURIComponent(run.id)}`);
    const text = await response.text();
    expect(text).toContain("studio.end");
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume: "yes", goto: { node: "side", input: 1 } } });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("receipts each resume of the same run on its own, through the stream route too, and a keyed retry adds none", async () => {
    const { client, raw, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun(steered.id, "single");
    const receipts = async () => (await client.send<{ receipts: Array<{ id: string; action: string; runId: string | null }> }>("GET", "/studio/v1/receipts"))
      .receipts.filter((receipt) => receipt.runId === run.id && receipt.action === "run.resume");
    const path = `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs/stream`;
    const first = await raw(path, { command: { resume: "again" } });
    expect(first.status).toBe(200);
    await first.text();
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const second = await raw(path, { command: { resume: "yes" } });
    await second.text();
    expect((await client.getRun(run.id)).status).toBe("succeeded");
    const both = await receipts();
    expect(both).toHaveLength(2);
    expect(new Set([first.headers.get("studio-receipt-id"), second.headers.get("studio-receipt-id")])).toEqual(new Set(both.map((receipt) => receipt.id)));
    // Both pauses are answered, by their own receipts, none withdrawn.
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts.map((row) => row.status)).toEqual(["resolved", "resolved"]);
    // A keyed retry of a decided command answers with its run and adds no receipt of any kind.
    const other = await waitingRun(steered.id, "single");
    const headers = { "idempotency-key": "once-only" };
    await command(other.thread.id, { resume: "yes" }, headers);
    const count = (await client.send<{ receipts: unknown[] }>("GET", "/studio/v1/receipts")).receipts.length;
    const again = await command(other.thread.id, { resume: "yes" }, headers);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body.id).toBe(other.run.id);
    expect((await client.send<{ receipts: unknown[] }>("GET", "/studio/v1/receipts")).receipts).toHaveLength(count);
  });

  it("refuses a goto to a node the graph does not have, before anything is sent", async () => {
    const { client, requests, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun(steered.id, "single");
    const sent = requests.length;
    for (const goto of ["nowhere", [{ node: "nowhere", input: 1 }]]) {
      const refused = await command(thread.id, { resume: "yes", goto });
      expect(refused.status, JSON.stringify(goto)).toBe(409);
      expect(refused.body.error).toMatchObject({ details: { field: "command.goto", nodeId: "nowhere" } });
    }
    expect(requests).toHaveLength(sent);
    expect((await client.getRun(run.id)).status).toBe("waiting");
  });
});

describe("a thread run with a LangGraph command, on a native workflow entry", () => {
  it("takes resume and update as one decision: the run that carries on has the answer and the written state", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", update: { plan: "B" } });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.id).not.toBe(run.id);
    expect(carried.status).toBe("succeeded");
    expect(outputOf(carried, "draft")).toMatchObject({ plan: "B" });
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
    expect((await client.threadState(thread.id)).runId).toBe(carried.id);
    // One receipt for the decision, which names the update by its keys; the command started no turn of its own.
    const receipts = (await client.send<{ receipts: Array<{ action: string; detail: Record<string, unknown> }> }>("GET", "/studio/v1/receipts")).receipts;
    expect(receipts.filter((receipt) => receipt.action === "interrupt.resolve").map((receipt) => receipt.detail))
      .toMatchObject([{ decision: "answer", update: { keys: ["plan"], runId: carried.id } }]);
    expect(receipts.filter((receipt) => receipt.action === "run.start")).toHaveLength(1);
  }, 20_000);

  it("takes update as [key, value] pairs, as LangGraph does, and writes each key by name", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", update: [["plan", "B"], ["note", "n"]] });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(outputOf(carried, "draft")).toMatchObject({ plan: "B", note: "n" });
    expect(outputOf(carried, "draft")).not.toHaveProperty("0");
  }, 20_000);

  it("applies each value of a key repeated on a reducer channel, in order, as LangGraph does", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("ask-channels", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", update: [["count", 1], ["items", ["a"]], ["count", 2], ["items", ["b"]]] });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    // count sums from its default 10 and items appends to ["seed"], one reduction per pair, in the order sent.
    expect(carried.checkpoints.at(-1)?.state.state).toEqual({ count: 13, items: ["seed", "a", "b"] });
  }, 20_000);

  it("refuses a key repeated on a channel without a reducer with LangGraph's one-value-per-step rule, naming command.update, and the run keeps waiting", async () => {
    const { client, command, waitingRun } = await serve();
    for (const [entry, update] of [
      ["ask", [["plan", "B"], ["plan", "C"]]],
      ["ask-channels", [["plan", "B"], ["count", 1], ["plan", "C"]]],
      ["ask-channels", [["count", 1], ["count", 2], ["plan", "B"], ["plan", "C"]]]
    ] as const) {
      const { thread, run } = await waitingRun(entry, { question: "which plan?" });
      const refused = await command(thread.id, { resume: "yes", update });
      expect(refused.status, JSON.stringify(update)).toBe(400);
      expect(refused.body.error, JSON.stringify(update)).toMatchObject({ code: "invalid_run", details: { field: "command.update" } });
      expect(refused.body.error.message, JSON.stringify(update)).toContain("one value per step");
      expect(refused.body.error.message).toContain("plan");
      expect((await client.getRun(run.id)).status).toBe("waiting");
    }
  }, 30_000);

  it("refuses update pairs that name no state or are malformed, naming command.update, and the run keeps waiting", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    for (const update of [[["", "B"]], [["plan"]], ["plan", "B"], [[1, "B"]]]) {
      const refused = await command(thread.id, { resume: "yes", update });
      expect(refused.status, JSON.stringify(update)).toBe(400);
      expect(refused.body.error, JSON.stringify(update)).toMatchObject({ code: "invalid_run" });
    }
    expect((await client.getRun(run.id)).status).toBe("waiting");
  }, 20_000);

  it("takes an empty update beside a resume as a no-op: the answer is decided and nothing is written", async () => {
    const { command, waitingRun } = await serve();
    for (const update of [[], {}]) {
      const { thread, run } = await waitingRun("ask", { question: "which plan?" });
      const answered = await command(thread.id, { resume: "yes", update });
      expect(answered.status, JSON.stringify(update)).toBe(200);
      const carried = answered.body as unknown as StudioRunView;
      // Nothing is written, so the decision resumes the waiting run itself, as a resume alone does.
      expect(carried.id).toBe(run.id);
      expect(carried.status).toBe("succeeded");
      expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
      expect(outputOf(carried, "draft")).toEqual({ question: "which plan?" });
    }
  }, 30_000);

  it("takes resume alone as the waiting interrupt's answer", async () => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes" });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ id: run.id, status: "succeeded" });
    expect(outputOf(answered.body as unknown as StudioRunView, "ask")).toMatchObject({ resumed: true, value: "yes" });
  }, 20_000);

  it("refuses an answer by the id of a question that has been answered: sent again, or twice at once, it never answers the next one", async () => {
    const { client, command, waitingRun } = await serve();
    const waits = async (threadId: string) => {
      const { interrupts } = await listInterrupts(client, { status: "pending" });
      return interrupts.filter((row) => row.threadId === threadId).map((row) => ({ id: row.id, nodeId: row.nodeId }));
    };
    const { thread, rows } = await waitingRun("twice", { question: "go on?" });
    const answer = { resume: { [rows[0]!.id]: { ok: true } } };
    expect((await command(thread.id, answer)).body).toMatchObject({ status: "waiting" });
    const [second] = await waits(thread.id);
    expect(second!.nodeId).toBe("second");
    const again = await command(thread.id, answer);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({
      message: expect.stringContaining("This question has been answered already; another one waits. Nothing ran."),
      details: { refusal: "interrupt_already_answered", interruptIds: [rows[0]!.id], pendingInterruptIds: [second!.id] }
    });
    expect(await waits(thread.id)).toEqual([second]);
    const gone = await command(thread.id, { resume: { [`${second!.id.split(":")[0]}:wait:never-asked`]: "yes" } });
    expect([gone.status, gone.body.error.details.refusal]).toEqual([409, "interrupt_not_pending"]);
    expect(await waits(thread.id)).toEqual([second]);
    const ended = await command(thread.id, { resume: { [second!.id]: { ok: false } } });
    expect(ended.body).toMatchObject({ status: "succeeded" });
    expect(outputOf(ended.body as unknown as StudioRunView, "first")).toMatchObject({ value: { ok: true } });
    expect(outputOf(ended.body as unknown as StudioRunView, "second")).toMatchObject({ value: { ok: false } });

    // Keys that only look like ids are an answer, as before.
    const tools = await waitingRun("twice", { question: "which tools may run?" });
    const allowed = { "mcp:tool:search": true, "mcp:tool:pay": false, "approval:v1:x": 1 };
    for (const resume of [{ "mcp:tool:search": true }, allowed]) expect((await command(tools.thread.id, { resume })).status).toBe(200);
    expect(outputOf((await client.getRun(tools.run.id)) as unknown as StudioRunView, "second")).toMatchObject({ value: allowed });

    const other = await waitingRun("twice", { question: "go on?" });
    const both = { resume: { [other.rows[0]!.id]: "yes" } };
    const answers = await Promise.all([command(other.thread.id, both), command(other.thread.id, both)]);
    expect(answers.map((item) => item.status).sort()).toEqual([200, 409]);
    expect((await waits(other.thread.id)).map((row) => row.nodeId)).toEqual(["second"]);
  }, 20_000);

  it("takes a goto with resume: the run that carries on runs the goto target beside the waiting node, which resumes with the answer", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run, rows } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", goto: "final" });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.id).not.toBe(run.id);
    expect(carried.status).toBe("succeeded");
    expect(carried.steps.some((step) => step.nodeId === "final" && step.status === "succeeded")).toBe(true);
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
    expect((await client.getRun(run.id)).status).toBe("cancelled");
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts)
      .toMatchObject([{ id: rows[0]!.id, status: "resolved", resolution: { decision: "answer", answer: "yes" } }]);
    expect((await client.threadState(thread.id)).runId).toBe(carried.id);
  }, 20_000);

  it("takes a goto with resume and update: the update is written and the goto target runs beside the waiting node", async () => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", update: { plan: "B" }, goto: ["final"] });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.id).not.toBe(run.id);
    expect(carried.status).toBe("succeeded");
    expect(outputOf(carried, "draft")).toMatchObject({ plan: "B" });
    expect(carried.steps.some((step) => step.nodeId === "final" && step.status === "succeeded")).toBe(true);
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
  }, 20_000);

  it("takes a Send goto: its node runs next with the Send's input", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes", goto: { node: "final", input: { picked: "cats" } } });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.id).not.toBe(run.id);
    expect(carried.status).toBe("succeeded");
    const sent = carried.steps.filter((step) => step.status === "succeeded" && JSON.stringify(step.input) === JSON.stringify({ picked: "cats" }));
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.nodeId).startsWith("send:")).toBe(true); // a Send runs as a send instance of final
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
    expect((await client.getRun(run.id)).status).toBe("cancelled");
  }, 20_000);

  it("refuses a goto to a node the graph does not have, or a Send to a node no edge reaches, with 409, and the run keeps waiting", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run, rows } = await waitingRun("ask", { question: "which plan?" });
    const cases: Array<[unknown, string]> = [
      ["nowhere", "nowhere"], [["final", { node: "nowhere", input: 1 }], "nowhere"], [{ node: "input", input: { picked: "cats" } }, "input"]
    ];
    for (const [goto, nodeId] of cases) {
      const refused = await command(thread.id, { resume: "yes", goto });
      expect(refused.status, JSON.stringify(goto)).toBe(409);
      expect(refused.body.error, JSON.stringify(goto)).toMatchObject({ code: "invalid_run", details: { field: "command.goto", nodeId } });
    }
    expect((await client.getRun(run.id)).status).toBe("waiting");
    expect((await listInterrupts(client, { runId: run.id, status: "all" })).interrupts).toMatchObject([{ id: rows[0]!.id, status: "pending" }]);
  }, 20_000);

  it("refuses an update without resume or goto with a 400 naming command.resume: the waiting interrupt needs its answer", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    for (const value of [{ update: { plan: "B" } }]) {
      const refused = await command(thread.id, value);
      expect(refused.status, JSON.stringify(value)).toBe(400);
      expect(refused.body.error, JSON.stringify(value)).toMatchObject({ code: "invalid_run", details: { field: "command.resume", entryKind: "workflow" } });
    }
    expect((await client.getRun(run.id)).status).toBe("waiting");
  }, 20_000);
});

describe("a waiting thread run with a command and Prefer: respond-early", () => {
  // As a plain waiting start (threads/run-start-early-head.test.ts), the response head names the run that carries on
  // (Location, Content-Location, Studio-Thread-Id) as soon as it is known; the body that follows is the run as it ended.
  it("names the resumed bridge run in the head, and the body is that run as it ended", async () => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun(steered.id, "single");
    const answered = await command(thread.id, { resume: "yes" }, { prefer: "respond-early" });
    expect(answered.status).toBe(200);
    expect(answered.headers.get("content-location")).toBe(`/studio/v1/runs/${run.id}`);
    expect(answered.headers.get("location")).toBe(`/studio/v1/runs/${run.id}`);
    expect(answered.headers.get("studio-thread-id")).toBe(thread.id);
    expect(answered.body).toMatchObject({ id: run.id, status: "succeeded" });
  });

  it("names the run that carries on in the head of a native workflow's decision", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("ask", { question: "which plan?" });
    const answered = await command(thread.id, { resume: "yes" }, { prefer: "respond-early" });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(answered.headers.get("content-location")).toBe(`/studio/v1/runs/${carried.id}`);
    expect(answered.headers.get("studio-thread-id")).toBe(thread.id);
    expect(carried.status).toBe("succeeded");
  }, 20_000);

  it("advertises a receipt id in the head only for a receipt that is written: the bridge resume's, and none for a native decision", async () => {
    const { command, waitingRun, receiptIds } = await serve();
    const bridge = await waitingRun(steered.id, "single");
    const resumed = await command(bridge.thread.id, { resume: "yes" }, { prefer: "respond-early" });
    const bridgeReceipt = resumed.headers.get("studio-receipt-id");
    expect(bridgeReceipt).not.toBeNull();
    expect(await receiptIds()).toContain(bridgeReceipt);
    const native = await waitingRun("ask", { question: "which plan?" });
    const decided = await command(native.thread.id, { resume: "yes" }, { prefer: "respond-early" });
    expect(decided.status).toBe(200);
    // The decision receipts itself (interrupt.resolve) under its own id, so the command appends none and its head names none.
    const advertised = decided.headers.get("studio-receipt-id");
    if (advertised !== null) expect(await receiptIds()).toContain(advertised);
    expect(advertised).toBeNull();
  }, 30_000);

  it("(control) sends no run head before the answer without the opt-in, and a refused command is still an ordinary error", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("ask", { question: "which plan?" });
    expect((await command(thread.id, { resume: "yes" })).headers.get("content-location")).toBeNull();
    const none = await command(thread.id, { resume: "again" }, { prefer: "respond-early" });
    expect(none.status).toBe(409);
    expect(none.headers.get("content-location")).toBeNull();
  }, 20_000);
});

// LangGraph 1.2.22 (the version the fixture lock pins), the same graph (pre -> ask(interrupt) -> b, c -> post, extra node d -> post), InMemorySaver; a scratch
// run recorded the order the nodes ran in (a node written in the same step as another is listed in its write order):
//   Command(resume="yes")                    pre, ask:yes, b, c, post
//   Command(resume="yes", goto="d")          pre, ask:yes, d, b, c, post, post
//   Command(resume="yes", goto=["d"])        the same
// The native order differs in one place: post runs once (see the first test).
//   Command(goto="d")                        pre, d, and the run stays interrupted at ask
// A native workflow follows the same rules: goto targets are added to the step that resumes the waiting node.
describe("a native goto adds targets, as LangGraph's Command does", () => {
  const ranOrder = (run: StudioRunView) => run.steps.filter((step) => step.status === "succeeded").sort((x, y) => x.superstep - y.superstep).map((step) => step.nodeId);
  const supersteps = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId && step.status === "succeeded").map((step) => step.superstep);

  it("resume with goto: the goto target runs beside the waiting node, which resumes with the answer, and its successors still run", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("fan", { question: "go?" });
    const answered = await command(thread.id, { resume: "yes", goto: "d" });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.status).toBe("succeeded");
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
    const names = ranOrder(carried);
    for (const node of ["pre", "d", "ask", "b", "c", "post"]) expect(names, node).toContain(node);
    expect(supersteps(carried, "d")).toEqual(supersteps(carried, "ask"));
    expect(Math.max(...supersteps(carried, "b"))).toBeGreaterThan(supersteps(carried, "ask")[0]!);
    // One difference from LangGraph, which runs post twice (once for d alone, once for b and c): a native node is scheduled
    // once, when all its matched incoming edges are in (core workflow.ts nodeIsReady, ~:1169-1170), so post runs once.
    expect(names.filter((node) => node === "post")).toHaveLength(1);
  }, 30_000);

  it("a one-element goto list does the same as the bare name", async () => {
    const { command, waitingRun } = await serve();
    const { thread } = await waitingRun("fan", { question: "go?" });
    const carried = (await command(thread.id, { resume: "yes", goto: ["d"] })).body as unknown as StudioRunView;
    expect(carried.status).toBe("succeeded");
    expect(outputOf(carried, "ask")).toMatchObject({ resumed: true, value: "yes" });
    expect(ranOrder(carried).filter((node) => node === "post")).toHaveLength(1);
  }, 30_000);

  it("goto alone runs the target and leaves the run waiting at the same interrupt", async () => {
    const { client, command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("fan", { question: "go?" });
    const answered = await command(thread.id, { goto: "d" });
    expect(answered.status).toBe(200);
    const carried = answered.body as unknown as StudioRunView;
    expect(carried.status).toBe("waiting");
    expect(ranOrder(carried)).toContain("d");
    expect(ranOrder(carried)).not.toContain("b");
    expect((await listInterrupts(client, { runId: carried.id })).interrupts).toMatchObject([{ status: "pending" }]);
    // The question is still open: the thread's next command answers it.
    const done = (await command(thread.id, { resume: "yes" })).body as unknown as StudioRunView;
    expect(done.status).toBe("succeeded");
    expect(outputOf(done, "ask")).toMatchObject({ resumed: true, value: "yes" });
    expect(run.id).not.toBe(carried.id);
  }, 30_000);
});

describe("a thread command is taken only on a run the front authorized", () => {
  it("refuses a command whose waiting run is outside the authorized set, and takes it when the run is in the set", async () => {
    const { client, command, waitingRun } = await serve({ serve: true });
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    // The front names the runs it authorized in x-omega-command-runs; a run created and paused after that check is not among them.
    const refused = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": JSON.stringify(["run-created-later"]) });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { threadId: thread.id, retryable: true } });
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const taken = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": JSON.stringify([run.id]) });
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ id: run.id, status: "succeeded" });
  }, 30_000);

  it("with a real second run on the thread: the set the front read before it started is refused, and the set read after takes it", async () => {
    const { client, command, waitingRun } = await serve({ serve: true });
    const { thread, run: first } = await waitingRun("ask", { question: "first?" });
    // The front authorizes the runs that can be taken now: the thread's one waiting run.
    const before = JSON.stringify([first.id]);
    // A second run is then started on the same thread and pauses at the same wait, after that check.
    const second = await client.runOnThread(thread.id, { input: { question: "second?" } });
    expect(second.status).toBe("waiting");
    const refused = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": before });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { threadId: thread.id, retryable: true } });
    expect((await client.getRun(first.id)).status).toBe("waiting");
    expect((await client.getRun(second.id)).status).toBe("waiting");
    // Sent again with the set read after the second run exists (each waiting run and the newest), the command takes the newest waiting run.
    const taken = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": JSON.stringify([first.id, second.id]) });
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ id: second.id, status: "succeeded" });
  }, 30_000);

  it("takes a command with no authorized set (a Studio with no front) as before", async () => {
    const { command, waitingRun } = await serve({ serve: true });
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    expect((await command(thread.id, { resume: "yes" })).body).toMatchObject({ id: run.id, status: "succeeded" });
  }, 30_000);
});


describe("x-omega-command-runs is read only in serve mode, once, and refused when it cannot be read", () => {
  /** The thread's command, sent as raw HTTP so a header can be repeated. */
  const rawCommand = (url: string, token: string, threadId: string, headers: Record<string, string | string[]>) => new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
    const target = new URL(`${url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`);
    const request = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => { resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any> }); });
    });
    request.on("error", reject);
    request.end(JSON.stringify({ command: { resume: "yes" } }));
  });

  it("refuses a header that is not a JSON list of at most 64 run ids with one fixed 400 and takes nothing", async () => {
    const { client, command, waitingRun } = await serve({ serve: true });
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const tooMany = JSON.stringify(Array.from({ length: 65 }, (_unused, index) => `run-${index}`));
    for (const header of ["not json", "{}", "\"run\"", "null", "[1]", "[null]", tooMany, ""]) {
      const refused = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": header });
      expect(refused.status, header.slice(0, 20)).toBe(400);
      expect(refused.body.error, header.slice(0, 20)).toMatchObject({ code: "invalid_request" });
      expect(refused.body.error.details?.retryable).toBeUndefined();
      expect(JSON.stringify(refused.body)).not.toContain("run-0");
    }
    expect((await client.getRun(run.id)).status).toBe("waiting");
  }, 40_000);

  it("refuses a header that appears twice, even when each copy lists the waiting run", async () => {
    const { client, waitingRun, url, token } = await serve({ serve: true });
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const twice = await rawCommand(url, token, thread.id, { "x-omega-command-runs": [JSON.stringify([run.id]), JSON.stringify([run.id])] });
    expect(twice.status).toBe(400);
    expect(twice.body.error).toMatchObject({ code: "invalid_request" });
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const once = await rawCommand(url, token, thread.id, { "x-omega-command-runs": JSON.stringify([run.id]) });
    expect(once.status).toBe(200);
  }, 40_000);

  it("ignores the header on a Studio that is not behind a front (dev mode), as it ignores any client header", async () => {
    const { command, waitingRun } = await serve();
    const { thread, run } = await waitingRun("ask", { question: "which plan?" });
    const taken = await command(thread.id, { resume: "yes" }, { "x-omega-command-runs": JSON.stringify(["run-created-later"]) });
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ id: run.id, status: "succeeded" });
    const malformed = await waitingRun("ask", { question: "again?" });
    expect((await command(malformed.thread.id, { resume: "yes" }, { "x-omega-command-runs": "not json" })).status).toBe(200);
  }, 40_000);
});

describe("a run request with a command is checked before anything is decided", () => {
  it("refuses a stateless command, a thread with nothing waiting, a command beside an input or other run fields, and bad shapes", async () => {
    const { client, requests, post, command, waitingRun } = await serve();
    const stateless = await post("/studio/v1/runs", { entry: "ask", command: { resume: "yes" } });
    expect(stateless.status).toBe(400);
    expect(stateless.body.error).toMatchObject({ code: "invalid_run", details: { field: "entry" } });
    const bare = await post("/studio/v1/runs", { command: { resume: "yes" } });
    expect(bare.status).toBe(400);
    expect(bare.body.error).toMatchObject({ code: "invalid_run", details: { field: "command" } });
    const idle = await client.createThread({ entryId: steered.id });
    const nothing = await command(idle.id, { resume: "yes" });
    expect(nothing.status).toBe(409);
    expect(nothing.body.error).toMatchObject({ code: "no_waiting_interrupt", details: { threadId: idle.id } });
    const { thread, run } = await waitingRun(steered.id, "single");
    const sent = requests.length;
    const path = `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`;
    const refusals: Array<[unknown, string]> = [
      [{ command: { resume: "yes" }, input: "hello" }, "input"],
      [{ command: { resume: "yes" }, metadata: { a: 1 } }, "metadata"],
      [{ command: {} }, "command"],
      [{ command: { resume: "yes", graph: "PARENT" } }, "command"],
      [{ command: { goto: [] } }, "command"],
      [{ command: { goto: { node: "" , input: 1 } } }, "command"],
      [{ command: { goto: { node: "side" } } }, "command"],
      [{ command: { goto: { node: "side", input: 1, extra: true } } }, "command"],
      [{ command: { update: ["note", "n"] } }, "command"]
    ];
    for (const [payload, field] of refusals) {
      const refused = await post(path, payload);
      expect(refused.status, JSON.stringify(payload)).toBe(400);
      expect(refused.body.error, JSON.stringify(payload)).toMatchObject({ code: "invalid_run", details: { field } });
    }
    // A command with input null is the command alone.
    expect((await post(path, { command: { resume: "yes" }, input: null })).body).toMatchObject({ id: run.id, status: "succeeded" });
    expect(requests).toHaveLength(sent + 1);
  });

  it("(control) refuses a command in a batch item: a batch starts stateless runs", async () => {
    const { post } = await serve();
    const refused = await post("/studio/v1/runs/batch", { runs: [{ entry: "ask", command: { resume: "yes" } }] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ details: { path: "$.runs[0].command" } });
  });
});
