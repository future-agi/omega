// Calls, the content lane and the local trace through the real /studio/v1 routes, in process, on a file-backed dev
// store, with the Studio fixture's `support-tools` entry. Function model (deterministic, streaming, paced): its first
// call reports usage and asks for write_file; its reply after the tool reports none. The agent's instructions carry
// PROMPT_MARKER, which no input or output holds: the fake detector for the content lane is that marker in the
// SQLite store (present on `local`, absent on `off`).

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken,
  type StudioContentLane, type StudioInterrupt, type StudioModelCall, type StudioNodeCalls, type StudioNodeToolCall, type StudioRunTrace
} from "@omega/studio-protocol";
import {
  app as supportApp, FIRST_CALL_USAGE, OUTBOX_ENV, PROGRESS_STEPS, PROMPT_MARKER, workflow as supportTools, WRITE_CALL_ID
} from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { studioTraceDirectory } from "./local-trace.js";

const TOKEN = "studio_unit_test_token_calls_00000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(contentLane?: StudioContentLane): Promise<{ server: StudioServerHandle; store: string; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-calls-"));
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = path.join(dir, "outbox");
  const app = supportApp(studioRuntimeHooks());
  const project: StudioProject = {
    name: "calls-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app, definition: supportTools } }
    }]
  };
  const store = path.join(dir, "studio", "studio.sqlite");
  const devStore = await StudioDevStore.open({ location: store });
  const server = await startStudioServer({ token: TOKEN, project, devStore, ...(contentLane === undefined ? {} : { contentLane }) });
  cleanups.push(async () => {
    await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
  });
  return { server, store, dir };
}

async function get<T>(server: StudioServerHandle, route: string): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route);
  return { status: response.status, body: await response.json() as T };
}

async function post<T = any>(server: StudioServerHandle, route: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const callsOf = (server: StudioServerHandle, runId: string, nodeId: string) =>
  get<StudioNodeCalls>(server, `/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=${encodeURIComponent(nodeId)}`);

/** Starts support-tools in the background and waits for its write_file call to wait for a decision. */
async function waiting(server: StudioServerHandle): Promise<{ runId: string; interrupt: StudioInterrupt }> {
  const started = await post(server, "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
  const runId = started.body.id as string;
  const list = await poll(() => get<{ interrupts: StudioInterrupt[] }>(server, `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
    (answer) => answer.body.interrupts.length > 0, "the write_file approval");
  return { runId, interrupt: list.body.interrupts[0]! };
}

/** Every row of every table in the SQLite file, as text (what `sqlite3 <file> .dump` would show). */
async function dump(file: string): Promise<string> {
  const db = await openStudioSqlite(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
    return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all())).join("\n");
  } finally { db.close(); }
}

const model = (row: StudioNodeCalls["calls"][number]) => row.call as StudioModelCall;
const tool = (row: StudioNodeCalls["calls"][number]) => row.call as StudioNodeToolCall;

describe("Calls, the content lane and the local trace (function model, deterministic)", () => {
  it("Calls shows each model call with its prompt and reply, tokens or none reported, and the tool calls in between; " +
    "a waiting call shows as waiting; the stream carries the streamed text; every list fits the schema", async () => {
    const { server } = await start();
    const { runId, interrupt } = await waiting(server);
    const early = await callsOf(server, runId, "assist");
    expect(early.status).toBe(200);
    expect(early.body).toMatchObject({ runId, nodeId: "assist", contentLane: "local" });
    expect(early.body.calls.map((row) => row.kind)).toEqual(["model", "tool"]);
    const first = model(early.body.calls[0]!);
    expect(first).toMatchObject({
      model: "support-tools-function-deterministic", turn: 0, costUsd: null, toolCalls: [{ id: WRITE_CALL_ID, name: "write_file" }],
      usage: { inputTokens: FIRST_CALL_USAGE.inputTokens, outputTokens: FIRST_CALL_USAGE.outputTokens, totalTokens: 41 }
    });
    expect(first.content?.promptSource).toBe("step-input");
    expect(first.content?.prompt.map((message) => message.role)).toEqual(["system", "user"]);
    expect(first.content?.prompt[0]!.content).toContain(PROMPT_MARKER);
    expect(JSON.parse(first.content!.prompt[1]!.content)).toEqual(NOTE);
    expect(tool(early.body.calls[1]!)).toMatchObject({
      callId: WRITE_CALL_ID, toolName: "write_file", status: "waiting", tag: "destructive", arguments: { path: NOTE.file, content: NOTE.note }
    });

    const edited = { path: NOTE.file, content: "Refund approved by a person (edited)." };
    expect((await post(server, `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`, { decision: "approve", edits: edited })).status)
      .toBe(200);
    const done = await callsOf(server, runId, "assist");
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioNodeCalls" }, done.body, document)).toEqual([]);
    expect(done.body.calls.map((row) => row.kind)).toEqual(["model", "tool", "model"]);
    expect(tool(done.body.calls[1]!)).toMatchObject({ status: "succeeded", arguments: edited, result: { wrote: NOTE.file }, error: null });
    const reply = model(done.body.calls[2]!);
    expect(reply).toMatchObject({ turn: 1, usage: null, costUsd: null, toolCalls: [] });
    expect(reply.content?.promptSource).toBe("transcript");
    expect(reply.content?.prompt.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(reply.content?.prompt[4]!.content).toMatch(/^\[Omega's note, typed by nobody\] .* changed the call before allowing it\./);
    expect(reply.content?.prompt[2]!.toolCalls).toEqual([{ id: WRITE_CALL_ID, name: "write_file" }]);
    expect(reply.content?.response).toMatch(/^The write_file call came back: .*"wrote":"ticket-42.txt".* I told the support desk what happened\.$/);
    expect(reply.durationMs).toBeGreaterThan(0);
    expect(done.body.streaming).toBeNull();

    // The streamed text went out as it came, a few words at a time, before the call's own event, and adds up to the reply.
    const text = await (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream`)).text();
    const frames = text.split("\n\n").filter((frame) => /^data: /m.test(frame)).map((frame) => JSON.parse(frame.split("\n")
      .filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n")) as { kind: string; nodeId?: string; metadata?: any });
    const deltas = frames.filter((frame) => frame.kind === "studio.model.delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((frame) => frame.nodeId === "assist" && frame.metadata.modelDelta.turn === 1)).toBe(true);
    expect(deltas.map((frame) => frame.metadata.modelDelta.text).join("")).toBe(reply.content?.response);
    const called = frames.filter((frame) => frame.kind === "studio.model.called");
    expect(called).toHaveLength(2);
    for (const frame of called) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioModelCallEvent" }, frame, document)).toEqual([]);
    expect(frames.indexOf(deltas.at(-1)!)).toBeLessThan(frames.indexOf(called[1]!));

    const exported = await callsOf(server, runId, "export");
    expect(exported.body.calls).toHaveLength(1);
    expect(tool(exported.body.calls[0]!)).toMatchObject({
      toolName: "export_report", source: "node", status: "succeeded", arguments: { file: NOTE.file },
      progress: Array.from({ length: PROGRESS_STEPS }, (_, index) => ({ page: index + 1, of: PROGRESS_STEPS }))
    });
    expect((await callsOf(server, runId, "final")).body.calls).toEqual([]);
    expect((await get(server, `/studio/v1/runs/${encodeURIComponent(runId)}/calls`)).status).toBe(400);
    // Exactly one node: a second nodeId is refused, not silently dropped.
    const twoNodes = await get<{ error: { code: string } }>(server, `/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=assist&nodeId=sync`);
    expect(twoNodes).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "nodeId" } } } });
    expect((await get(server, `/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=assist&nodeId=assist`)).status).toBe(400);
    expect((await get(server, "/studio/v1/runs/workflow_run_missing/calls?nodeId=assist")).status).toBe(404);
  });

  it("a rejected call shows as not run, with the reason the model was told", async () => {
    const { server } = await start();
    const { runId, interrupt } = await waiting(server);
    await post(server, `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`, { decision: "reject", reason: "Refunds need a manager" });
    const calls = await callsOf(server, runId, "assist");
    const rejected = tool(calls.body.calls[1]!);
    expect(rejected).toMatchObject({ callId: WRITE_CALL_ID, status: "not-run", startedAt: null, durationMs: null });
    expect(rejected.error).toContain("Refunds need a manager");
  });

  it("the run's local trace is a FileTraceSink file beside the store, read back as spans of the run, its steps and their calls", async () => {
    const { server, store } = await start();
    const { runId, interrupt } = await waiting(server);
    // While write_file waits for a person in the attempt's process (the run index says running), the trace says what the
    // header says: the run, the step that asked and the call wait, still open; nothing runs. The call's span keeps its id
    // once it runs.
    const live = await get<StudioRunTrace>(server, `/studio/v1/runs/${encodeURIComponent(runId)}/trace`);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunTrace" }, live.body, document)).toEqual([]);
    expect(live.body.spans.filter((span) => span.status === "running")).toEqual([]);
    expect(live.body.spans.filter((span) => span.status === "waiting").map((span) => [span.kind, span.name, span.endedAt])).toEqual([
      ["run", runId, null], ["step", "assist", null], ["tool", "write_file", null]
    ]);
    const waitingCall = live.body.spans.find((span) => span.kind === "tool")!;
    expect(waitingCall.parentId).toBe(live.body.spans.find((span) => span.kind === "step" && span.name === "assist")!.id);
    await post(server, `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`, { decision: "approve" });
    const file = path.join(studioTraceDirectory(store), `${runId}.json`);
    const events = await poll(async () => existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8")) as Array<{ kind: string; runId: string; data: { attempt?: unknown } }> : [],
    (list) => list.some((event) => event.kind === "workflow.finished"), "the trace file");
    expect(events.every((event) => event.runId === runId)).toBe(true);
    // Each event names the attempt that recorded it (one attempt here: the decision was made while it waited in process).
    expect(new Set(events.map((event) => event.data.attempt)).size).toBe(1);
    expect(String(events[0]!.data.attempt)).toMatch(/^studio_attempt_/);
    expect(readFileSync(file, "utf8")).not.toContain(PROMPT_MARKER);
    const trace = await get<StudioRunTrace>(server, `/studio/v1/runs/${encodeURIComponent(runId)}/trace`);
    expect(trace.status).toBe(200);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunTrace" }, trace.body, document)).toEqual([]);
    expect(trace.body.events).toBe(events.length);
    // The trace names the run's trace id, the one its run view reports, so an export needs no run view.
    const view = await get<{ traceId: string }>(server, `/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(view.body.traceId).not.toBe("");
    expect(Object.hasOwn(trace.body, "traceId")).toBe(true);
    expect(trace.body.traceId).toBe(view.body.traceId);
    expect(live.body.traceId).toBe(view.body.traceId);
    const spans = trace.body.spans;
    expect(spans[0]).toMatchObject({ kind: "run", status: "succeeded" });
    expect(spans.filter((span) => span.kind === "step").map((span) => span.name)).toEqual(["input", "assist", "export", "sync", "final"]);
    const assist = spans.find((span) => span.kind === "step" && span.name === "assist")!;
    expect(spans.find((span) => span.kind === "tool" && span.name === "write_file")).toMatchObject({ id: waitingCall.id, status: "succeeded" });
    expect(spans.filter((span) => span.parentId === assist.id).map((span) => [span.kind, span.name, span.detail])).toEqual([
      ["model", "support-tools-function-deterministic", "32 in · 9 out tokens"], ["tool", "write_file", "destructive"],
      ["model", "support-tools-function-deterministic", "tokens unavailable"]
    ]);
    expect(spans.every((span) => span.endedAt !== null && span.endedAt >= span.startedAt)).toBe(true);
  });

  it("a cancelled run's trace says cancelled, as its header does (core records the attempt as failed); nothing says running", async () => {
    const { server } = await start();
    const { runId } = await waiting(server);
    expect((await post(server, `/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, {})).status).toBeLessThan(300);
    const run = await poll(() => get<{ status: string }>(server, `/studio/v1/runs/${encodeURIComponent(runId)}`),
      (answer) => answer.body.status === "cancelled", "the cancelled run");
    const trace = await get<StudioRunTrace>(server, `/studio/v1/runs/${encodeURIComponent(runId)}/trace`);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunTrace" }, trace.body, document)).toEqual([]);
    expect(trace.body.spans[0]).toMatchObject({ kind: "run", status: run.body.status });
    expect(trace.body.traceId).toBe((await get<{ traceId: string }>(server, `/studio/v1/runs/${encodeURIComponent(runId)}`)).body.traceId);
    expect(trace.body.spans.filter((span) => span.status === "running")).toEqual([]);
  });

  for (const lane of ["local", "off"] as const) {
    it(`fake detector (content lane ${lane}): the prompt marker is in the SQLite store ${lane === "local" ? "(the positive control)" : "nowhere"}; ` +
      `Calls ${lane === "local" ? "shows" : "keeps no"} prompts, streamed text or tool arguments`, async () => {
      const { server, store } = await start(lane);
      const { runId, interrupt } = await waiting(server);
      await post(server, `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`, { decision: "approve" });
      const calls = await callsOf(server, runId, "assist");
      expect(calls.body.contentLane).toBe(lane);
      expect(calls.body.calls.map((row) => row.kind)).toEqual(["model", "tool", "model"]);
      const stored = await dump(store);
      if (lane === "local") {
        expect(stored).toContain(PROMPT_MARKER);
        expect(model(calls.body.calls[0]!).content?.prompt[0]!.content).toContain(PROMPT_MARKER);
        expect(stored).toContain("studio.model.delta");
      } else {
        expect(stored).not.toContain(PROMPT_MARKER);
        expect(stored).not.toContain("studio.model.delta");
        expect(calls.body.calls.filter((row) => row.kind === "model").map((row) => model(row).content)).toEqual([null, null]);
        expect(model(calls.body.calls[0]!).usage).toMatchObject({ inputTokens: FIRST_CALL_USAGE.inputTokens });
        expect(tool(calls.body.calls[1]!)).toMatchObject({ status: "succeeded", arguments: null });
        expect(tool(calls.body.calls[1]!).result).toBeUndefined();
      }
      if (lane === "off") {
        // Not even in the raw bytes of the file or its write-ahead log.
        for (const file of [store, `${store}-wal`]) if (existsSync(file)) expect(readFileSync(file).includes(PROMPT_MARKER)).toBe(false);
      }
    });
  }
});
