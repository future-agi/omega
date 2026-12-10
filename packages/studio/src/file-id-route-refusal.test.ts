// A provider file id comes from the app's own code and does not arrive in a request body. The routes that take an evaluator, a call try,
// run feedback or a prompt version refuse a request that carries providerFileId (either spelling) at depth with 400
// `provider_file_id_not_allowed` before any state change. Each test sends the real HTTP request to the real route, reads the store
// back, and pins that the same request without the key succeeds. Real routes, runner and SQLite dev store; the only fake is the
// scripted model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken, type StudioTraceModelCall, type StudioTraceTree } from "@omega/studio-protocol";
import { loadChatAgentEntry } from "./chat/agent-kind.js";
import type { StudioProject, StudioProjectEntry } from "./project/types.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const CODE = "provider_file_id_not_allowed";
const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const FILE = "file_secret_from_another_account";
const KEYS = ["providerFileId", "provider_file_id"] as const;
const deep = (key: string) => ({ note: { deep: [{ [key]: FILE }] } });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Reply = { status: number; text: string; body: any };

/** The answer is 400 with the code and the constant message, and does not echo the id. */
function expectRefused(response: Reply) {
  expect(response.status, response.text).toBe(400);
  expect(response.body.error.code).toBe(CODE);
  expect(response.body.error.message).toBe(MESSAGE);
  expect(response.text).not.toContain(FILE);
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-file-id-route-refusal-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const counter = { calls: 0 };
  const model = functionModel({ id: "file-id-route-scripted", respond: async () => { counter.calls += 1; return "fast answer"; }, supports: ["text"] });
  const routeAgent = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Answer.", memory: false });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [routeAgent, helper], trace: new InMemoryTraceSink() });
  const flow = defineWorkflow({
    id: "flow", name: "Flow",
    steps: [inputStep("input"), agentStep("route", routeAgent), outputStep("final")],
    edges: [workflowEdge("input", "route"), workflowEdge("route", "final")]
  });
  const entry: StudioProjectEntry = {
    id: "flow", kind: "workflow", label: "flow", source: { module: "./flow.ts", export: "workflow" },
    body: { workflow: flow.workflow, agents: [], tools: [], fixture: { workflow: flow.workflow, app, definition: flow } }
  };
  const chatEntry: StudioProjectEntry = {
    id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" },
    body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" })
  };
  const project: StudioProject = { name: "file-id-route-refusal", root: dir, source: "manifest", secretValues: [], entries: [entry, chatEntry] };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    }));
    const text = await response.text();
    return { status: response.status, text, body: text === "" ? null : JSON.parse(text) };
  };
  /** A finished run of `flow` (or of the chat agent `helper`) and the id of its recorded model call. */
  const finishedRun = async (entryId: "flow" | "helper" = "flow") => {
    const started = await call("POST", "/studio/v1/runs", { entry: entryId, input: entryId === "flow" ? "question" : { message: "question" } });
    expect(started.body.status, started.text).toBe("succeeded");
    const tree = (await call("GET", `/studio/v1/runs/${started.body.id}/trace-tree`)).body as StudioTraceTree;
    const recorded = tree.nodes.find((node): node is StudioTraceModelCall => node.kind === "model");
    expect(recorded, "the run recorded a model call").toBeDefined();
    return { runId: started.body.id as string, callId: recorded!.call.callId as string };
  };
  return { call, counter, devStore, finishedRun };
}
const OUTPUT = (extra: Record<string, unknown> = {}) => ({ kind: "output.contains", params: { text: "fast", ...extra } });

describe.each(KEYS)("route-level write refusal, key %s", (key) => {
  it("G6 POST /studio/v1/evaluators refuses providerFileId in the judge, stores nothing; the same request without it is stored", async () => {
    const h = await start();
    const refused = await h.call("POST", "/studio/v1/evaluators", { name: "answer-check", judge: OUTPUT(deep(key)) });
    expectRefused(refused);
    expect((await h.call("GET", "/studio/v1/evaluators")).body).toMatchObject({ evaluators: [], total: 0 });
    expect((await h.call("GET", "/studio/v1/evaluators/answer-check")).status).toBe(404);
    const stored = await h.call("POST", "/studio/v1/evaluators", { name: "answer-check", judge: OUTPUT() });
    expect(stored.status, stored.text).toBe(201);
    expect((await h.call("GET", "/studio/v1/evaluators")).body.total).toBe(1);
  });

  it("G6 POST /studio/v1/experiments refuses providerFileId in an evaluator, starts nothing and calls no model; the same request without it starts", async () => {
    const h = await start();
    expect((await h.call("POST", "/studio/v1/datasets/pool/rows", { input: "question" })).status).toBe(201);
    const refused = await h.call("POST", "/studio/v1/experiments", { dataset: "pool", entry: "flow", preset: null, evaluators: [OUTPUT(deep(key))] });
    expectRefused(refused);
    expect((await h.call("GET", "/studio/v1/experiments")).body.experiments).toEqual([]);
    expect(h.counter.calls).toBe(0);
    const started = await h.call("POST", "/studio/v1/experiments", { dataset: "pool", entry: "flow", preset: null, evaluators: [OUTPUT()] });
    expect(started.status, started.text).toBe(202);
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      if ((await h.call("GET", `/studio/v1/experiments/${started.body.id}`)).body.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect((await h.call("GET", "/studio/v1/experiments")).body.experiments).toHaveLength(1);
  });

  it("G6 POST /studio/v1/runs/{runId}/evaluations refuses providerFileId in an evaluator and stores no evaluation; the same request without it is stored", async () => {
    const h = await start();
    const { runId } = await h.finishedRun();
    const route = `/studio/v1/runs/${runId}/evaluations`;
    expectRefused(await h.call("POST", route, { evaluators: [OUTPUT(deep(key))] }));
    expect((await h.call("GET", route)).body.evaluations).toEqual([]);
    const stored = await h.call("POST", route, { evaluators: [OUTPUT()] });
    expect(stored.status, stored.text).toBe(201);
    expect((await h.call("GET", route)).body.evaluations).toHaveLength(1);
  });

  it("G6 POST /studio/v1/runs/{runId}/calls/{callId}/try refuses providerFileId in a message and makes no model call; the same request without it is tried", async () => {
    const h = await start();
    const { runId, callId } = await h.finishedRun("helper");
    const route = `/studio/v1/runs/${runId}/calls/${encodeURIComponent(callId)}/try`;
    const before = h.counter.calls;
    expectRefused(await h.call("POST", route, { messages: [{ role: "user", content: "again", metadata: deep(key) }] }));
    expectRefused(await h.call("POST", route, { ...deep(key) }));
    expect(h.counter.calls).toBe(before);
    const tried = await h.call("POST", route, { messages: [{ role: "user", content: "again" }] });
    expect(tried.status, tried.text).toBe(200);
    expect(h.counter.calls).toBe(before + 1);
  });

  it("G6 POST /studio/v1/runs/{runId}/feedback refuses providerFileId in the value and stores no feedback; the same request without it is stored", async () => {
    const h = await start();
    const { runId } = await h.finishedRun();
    const route = `/studio/v1/runs/${runId}/feedback`;
    expectRefused(await h.call("POST", route, { key: "thumbs", value: deep(key) }));
    expectRefused(await h.call("POST", route, { key: "thumbs", correction: deep(key) }));
    expect((await h.call("GET", route)).body.feedback).toEqual([]);
    const stored = await h.call("POST", route, { key: "thumbs", value: true, comment: "good" });
    expect(stored.status, stored.text).toBe(201);
    expect((await h.call("GET", route)).body.feedback).toHaveLength(1);
  });

  it("G6 POST /studio/v1/prompts/{promptId}/versions refuses providerFileId in metadata and variables and writes no version; the same request without it is written", async () => {
    const h = await start();
    const route = "/studio/v1/prompts/greeting/versions";
    const version = (extra: Record<string, unknown>) => ({ name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], ...extra });
    expectRefused(await h.call("POST", route, version({ metadata: deep(key) })));
    expectRefused(await h.call("POST", route, version({ variables: [{ name: "who", defaultValue: deep(key) }] })));
    expect((await h.call("GET", "/studio/v1/prompts")).body.items ?? []).toEqual([]);
    expect((await h.call("GET", route)).status).toBe(404);
    const written = await h.call("POST", route, version({ metadata: { a: 1 } }));
    expect(written.status, written.text).toBe(201);
    expect((await h.call("GET", route)).body.items).toHaveLength(1);
  });
});

