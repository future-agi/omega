// A provider file id comes from the app's own code and does not arrive in a request body. Each stored-payload write route refuses a request
// that carries providerFileId (either spelling) at depth with 400 `provider_file_id_not_allowed` before any state change, and a preset
// stored before that refusal existed is refused at run start before another run is cancelled, a thread is made or a key is recorded.
// Real routes, runner and SQLite dev store; the only fake is the scripted model.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { parseStudioCronSchedule, StudioClient, withStudioToken, type StudioChatAgentMessage } from "@omega/studio-protocol";
import { loadChatAgentEntry } from "./chat/agent-kind.js";
import { studioLocalFolder } from "./datasets/files.js";
import type { StudioProject, StudioProjectEntry } from "./project/types.js";
import { StudioCronStore } from "./runs/crons.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const CODE = "provider_file_id_not_allowed";
const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const FILE = "file_secret_from_another_account";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });


/** The answer is 400 with the code and the constant message, and does not echo the id. */
function expectRefused(response: { status: number; text: string; body: any }) {
  expect(response.status, response.text).toBe(400);
  expect(response.body.error.code).toBe(CODE);
  expect(response.body.error.message).toBe(MESSAGE);
  expect(response.text).not.toContain(FILE);
}
const KEYS = ["providerFileId", "provider_file_id"] as const;
const deep = (key: string) => ({ note: { deep: [{ [key]: FILE }] } });

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-file-id-refusal-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const counter = { calls: 0 };
  const model = functionModel({ id: "file-id-counting-scripted", respond: async () => { counter.calls += 1; return "ok"; }, supports: ["text", "image"] });
  // slow: a run that stays running until the test releases it, so a start can meet a busy thread.
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const slowModel = functionModel({ id: "file-id-slow-scripted", respond: async () => { await released; return "slow"; }, supports: ["text"] });
  const slowAgent = agent({ id: "slow-agent", name: "Slow", model: slowModel.id, instructions: "Wait.", memory: false });
  const routeAgent = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Answer.", memory: false });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model, slowModel], agents: [helper, slowAgent], trace: new InMemoryTraceSink() });
  const workflowEntry = (id: string, definition: ReturnType<typeof defineWorkflow>): StudioProjectEntry => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  });
  // flow: a run that reaches the model. gate: a run that waits for an answer, then reaches the model.
  const flow = defineWorkflow({
    id: "flow", name: "Flow",
    steps: [inputStep("input"), agentStep("route", routeAgent), outputStep("final")],
    edges: [workflowEdge("input", "route"), workflowEdge("route", "final")]
  });
  const slow = defineWorkflow({
    id: "slow", name: "Slow",
    steps: [inputStep("input"), agentStep("wait", slowAgent), outputStep("final")],
    edges: [workflowEdge("input", "wait"), workflowEdge("wait", "final")]
  });
  const gate = defineWorkflow({
    id: "gate", name: "Gate",
    steps: [inputStep("input"), waitStep("plan", { label: "Plan", resumeKey: "plan-change", reason: "Which plan?" }), agentStep("answer", routeAgent), outputStep("final")],
    edges: [workflowEdge("input", "plan"), workflowEdge("plan", "answer"), workflowEdge("answer", "final")]
  });
  const chatEntry: StudioProjectEntry = {
    id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" },
    body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  };
  const project: StudioProject = {
    name: "file-id-refusal", root: dir, source: "manifest", secretValues: [],
    entries: [workflowEntry("flow", flow), workflowEntry("gate", gate), workflowEntry("slow", slow), chatEntry]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    }));
    const text = await response.text();
    return { status: response.status, text, body: (text === "" ? null : JSON.parse(text)) as any };
  };
  return { dir, devStore, client, call, counter, release: () => release(), url: server.url, token: server.token };
}
type Harness = Awaited<ReturnType<typeof start>>;

async function bulk(h: Harness, name: string, contentType: string, text: string) {
  const response = await fetch(`${h.url}/studio/v1/datasets/${name}/rows:bulk`, withStudioToken(h.token, {
    method: "POST", headers: { "content-type": contentType }, body: text, signal: AbortSignal.timeout(15_000)
  }));
  const raw = await response.text();
  return { status: response.status, text: raw, body: (raw === "" ? null : JSON.parse(raw)) as any };
}

describe.each(KEYS)("write refusal, key %s", (key) => {
  it("G1 dataset bulk rows: jsonl and CSV refuse the whole request and store nothing; clean rows still store", async () => {
    const h = await start();
    const line = (input: unknown) => JSON.stringify({ input });
    expectRefused(await bulk(h, "refused-jsonl", "application/x-ndjson", [line("a"), line(deep(key)), line("c")].join("\n")));
    const cell = (value: unknown) => `"${JSON.stringify(value).replace(/"/g, '""')}"`;
    expectRefused(await bulk(h, "refused-csv", "text/csv", `input\n1\n${cell(deep(key))}\n`));
    expect((await h.call("GET", "/studio/v1/datasets/refused-jsonl")).status).toBe(404);
    expect((await h.call("GET", "/studio/v1/datasets/refused-csv")).status).toBe(404);
    expect((await bulk(h, "clean", "application/x-ndjson", [line("a"), line({ note: 1 })].join("\n"))).status).toBe(201);
  });

  it("G2 presets: create, update and version refuse providerFileId in config.metadata, context, configurable and nodes; nothing is stored", async () => {
    const h = await start();
    for (const config of [{ metadata: deep(key) }, { context: deep(key) }, { configurable: deep(key) }, { nodes: { route: deep(key) } }]) {
      expectRefused(await h.call("POST", "/studio/v1/entries/flow/presets", { id: "refused", name: "Refused", config }));
    }
    expectRefused(await h.call("POST", "/studio/v1/entries/flow/presets", { id: "refused", name: "Refused", config: {}, metadata: deep(key) }));
    expect((await h.call("GET", "/studio/v1/presets/refused")).status).toBe(404);
    const made = await h.call("POST", "/studio/v1/entries/flow/presets", { id: "kept", name: "Kept", config: { metadata: { a: 1 } } });
    expect(made.status, made.text).toBe(201);
    expectRefused(await h.call("PATCH", "/studio/v1/presets/kept", { config: { metadata: deep(key) } }));
    expectRefused(await h.call("PATCH", "/studio/v1/presets/kept", { metadata: deep(key) }));
    expectRefused(await h.call("POST", "/studio/v1/presets/kept/versions", { config: { metadata: deep(key) } }));
    expectRefused(await h.call("POST", "/studio/v1/presets/kept/versions", { context: deep(key) }));
    const read = await h.call("GET", "/studio/v1/presets/kept");
    expect(read.body.activeVersion ?? read.body.active_version ?? 1).toBe(1);
    expect(JSON.stringify(read.body)).not.toContain(FILE);
  });

  it("G2b a preset stored before the refusal existed is refused at run start before any multitask cancel, thread, idempotency record or queue row", async () => {
    const h = await start();
    h.devStore.presets.createIfAbsent({ id: "stored", entryId: "slow", name: "Stored", description: null, config: {}, metadata: deep(key) as any, note: null, makeDefault: false, at: new Date().toISOString() });
    const thread = await h.client.createThread({ entryId: "slow" });
    const busy = await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, { input: "question" }, { prefer: "respond-async" });
    expect(busy.status, busy.text).toBe(202);
    const busyId: string = busy.body.id ?? busy.body.runId;
    await vi.waitFor(async () => { expect((await h.client.getRun(busyId)).status).toBe("running"); });
    const count = (table: string) => (h.devStore.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = { threads: (await h.client.listThreads()).threads.length, runs: (await h.client.listRuns()).runs.length, keys: count("studio_idempotency") };
    for (const [route, extra] of [
      [`/studio/v1/threads/${thread.id}/runs`, { multitaskStrategy: "interrupt" }],
      [`/studio/v1/threads/${thread.id}/runs`, { multitaskStrategy: "rollback" }],
      [`/studio/v1/threads/${thread.id}/runs`, { multitaskStrategy: "enqueue" }],
      ["/studio/v1/runs", {}]
    ] as const) {
      const answer = await h.call("POST", route, { ...(route === "/studio/v1/runs" ? { entry: "slow" } : {}), input: "again", preset: { id: "stored" }, ...extra }, { "idempotency-key": `key-${Object.keys(extra).length}-${String(extra.multitaskStrategy)}-${route.length}` });
      expect(answer.body?.error?.code, `${route} ${JSON.stringify(extra)}: ${answer.text}`).toBe(CODE);
      expectRefused(answer);
    }
    expectRefused(await h.call("POST", "/studio/v1/threads/new-thread-1/runs", { entry: "slow", input: "x", preset: { id: "stored" }, ifNotExists: "create" }));
    expect((await h.client.getRun(busyId)).status).toBe("running");
    h.release();
    await vi.waitFor(async () => { expect((await h.client.getRun(busyId)).status).toBe("succeeded"); });
    expect((await h.client.listThreads()).threads).toHaveLength(before.threads);
    expect((await h.client.listRuns()).runs).toHaveLength(before.runs);
    expect(count("studio_idempotency")).toBe(before.keys);
    expect(h.counter.calls).toBe(0);
    expect((await h.client.listRuns()).runs).toHaveLength(before.runs);
  });

  it("G4 threads: create and update refuse providerFileId in metadata and store nothing", async () => {
    const h = await start();
    expectRefused(await h.call("POST", "/studio/v1/threads", { entryId: "flow", threadId: "refused-thread", metadata: deep(key) }));
    expect((await h.call("GET", "/studio/v1/threads/refused-thread")).status).toBe(404);
    const made = await h.call("POST", "/studio/v1/threads", { entryId: "flow", threadId: "kept-thread", metadata: { a: 1 } });
    expect(made.status, made.text).toBe(201);
    expectRefused(await h.call("PATCH", "/studio/v1/threads/kept-thread", { metadata: deep(key) }));
    expect((await h.call("GET", "/studio/v1/threads/kept-thread")).body.metadata).toEqual({ a: 1 });
  });
});
