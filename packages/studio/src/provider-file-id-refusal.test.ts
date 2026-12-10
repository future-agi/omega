// A request that carries providerFileId on any object at any depth is refused over HTTP with 400
// `provider_file_id_not_allowed` and a fixed message before any provider call. Each test names one request path, sends a
// request whose content part carries the id, and checks the answer, that a counting scripted model saw no call, and
// (where the path records something) that nothing was recorded or created. Real routes, runner and SQLite dev store;
// the only fake is the scripted model. The last cases pass parts with base64 data or a URL as before.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

/** A content part naming a provider file. */
const part = (key = "providerFileId") => ({ type: "image", mimeType: "image/png", [key]: FILE });
const withPart = (key?: string) => [{ type: "text", text: "look" }, part(key)];

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-file-id-refusal-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const counter = { calls: 0 };
  const model = functionModel({ id: "file-id-counting-scripted", respond: async () => { counter.calls += 1; return "ok"; }, supports: ["text", "image"] });
  const routeAgent = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Answer.", memory: false });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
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
    entries: [workflowEntry("flow", flow), workflowEntry("gate", gate), chatEntry]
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
  return { dir, devStore, client, call, counter, url: server.url };
}
type Harness = Awaited<ReturnType<typeof start>>;

/** The answer is 400 with the code and the fixed message, and never echoes the id. */
function expectRefused(response: { status: number; text: string; body: any }) {
  expect(response.status, response.text).toBe(400);
  expect(response.body.error.code).toBe(CODE);
  expect(response.body.error.message).toBe(MESSAGE);
  expect(response.text).not.toContain(FILE);
}

/** The scripted model was never called, and no run was recorded beyond the `runs` the test started itself. */
async function expectUntouched(h: Harness, runs = 0, calls = 0) {
  expect(h.counter.calls).toBe(calls);
  expect((await h.client.listRuns()).runs).toHaveLength(runs);
}

/** A flow run on a fresh thread: one model call so far. */
async function threadWithRun(h: Harness) {
  const thread = await h.client.createThread({ entryId: "flow" });
  const run = await h.client.runOnThread(thread.id, { input: { question: "first" } });
  expect(run.status).toBe("succeeded");
  expect(h.counter.calls).toBe(1);
  return { thread, run };
}

/** A gate run parked at its wait, with its pending interrupt. */
async function parked(h: Harness) {
  const run = await h.client.run({ entry: "gate", input: "question" });
  expect(run.status).toBe("waiting");
  const { interrupts } = await h.client.send<{ interrupts: Array<{ id: string; status: string }> }>(
    "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.id)}`);
  expect(interrupts).toHaveLength(1);
  return { run, interrupt: interrupts[0]!, checkpointId: run.checkpoints.at(-1)!.id };
}

const placements: Array<[string, (key: string) => Record<string, unknown>]> = [
  ["a content part of the input", (key) => ({ input: withPart(key) })],
  ["a history message", (key) => ({ input: { history: [{ role: "user", content: withPart(key) }], question: "q" } })],
  ["a tool result", (key) => ({ input: { messages: [{ role: "tool", content: [{ type: "tool_result", toolCallId: "c1", content: [part(key)] }] }] } })],
  ["metadata", (key) => ({ input: "hello", metadata: { note: { deep: [{ [key]: FILE }] } } })]
];

describe("start routes refuse providerFileId before any model call", () => {
  describe.each([["providerFileId"], ["provider_file_id"]])("key %s", (key) => {
    it.each(placements)("POST /runs: %s", async (_name, body) => {
      const h = await start();
      expectRefused(await h.call("POST", "/studio/v1/runs", { entry: "flow", ...body(key) }));
      await expectUntouched(h);
    });
  });

  it("POST /runs/stream answers 400 JSON, not a stream", async () => {
    const h = await start();
    const response = await h.call("POST", "/studio/v1/runs/stream", { entry: "flow", input: withPart() });
    expectRefused(response);
    await expectUntouched(h);
  });

  it("POST /runs with Prefer respond-async answers 400, not 202", async () => {
    const h = await start();
    expectRefused(await h.call("POST", "/studio/v1/runs", { entry: "flow", input: withPart() }, { prefer: "respond-async" }));
    await expectUntouched(h);
  });

  it("POST /runs/batch with a bad item 3 starts nothing for items 0 to 2", async () => {
    const h = await start();
    const good = (n: number) => ({ entry: "flow", input: `item ${n}` });
    expectRefused(await h.call("POST", "/studio/v1/runs/batch", { runs: [good(0), good(1), good(2), { entry: "flow", input: withPart() }] }));
    await expectUntouched(h);
  });

  describe("POST /threads/{id}/runs", () => {
    const variants: Array<[string, Record<string, unknown>, Record<string, string>]> = [
      ["sync", {}, {}],
      ["Prefer respond-async", {}, { prefer: "respond-async" }],
      ["queued with afterSeconds", { afterSeconds: 60 }, { prefer: "respond-async" }],
      ["multitask enqueue", { multitaskStrategy: "enqueue" }, {}],
      ["multitask enqueue with afterSeconds", { multitaskStrategy: "enqueue", afterSeconds: 60 }, { prefer: "respond-async" }]
    ];
    it.each(variants)("%s", async (_name, extra, headers) => {
      const h = await start();
      const thread = await h.client.createThread({ entryId: "flow" });
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, { input: withPart(), ...extra }, headers));
      await expectUntouched(h);
      expect((await h.client.getThread(thread.id)).runCount).toBe(0);
    });

    it("POST /threads/{id}/runs/stream", async () => {
      const h = await start();
      const thread = await h.client.createThread({ entryId: "flow" });
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs/stream`, { input: withPart() }));
      await expectUntouched(h);
      expect((await h.client.getThread(thread.id)).runCount).toBe(0);
    });

    it("a thread run in the history of an existing thread is refused and the thread keeps its one run", async () => {
      const h = await start();
      const { thread } = await threadWithRun(h);
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, { input: { history: [{ role: "user", content: withPart() }] } }));
      await expectUntouched(h, 1, 1);
      expect((await h.client.getThread(thread.id)).runCount).toBe(1);
    });
  });
});

describe("POST /threads/{id}/runs with a command refuses providerFileId before any state answer", () => {
  const commands: Array<[string, (key: string) => Record<string, unknown>]> = [
    ["resume", (key) => ({ command: { resume: { files: [part(key)] } } })],
    ["update", (key) => ({ command: { update: { messages: [{ role: "user", content: [part(key)] }] } } })],
    ["goto with Send input", (key) => ({ command: { goto: { node: "answer", input: { files: [part(key)] } } } })],
    ["goto list with Send input", (key) => ({ command: { goto: ["a", { node: "b", input: [part(key)] }] } })],
    ["resume beside update and goto", (key) => ({ command: { resume: part(key), update: { a: 1 }, goto: "answer" } })]
  ];
  describe.each([["providerFileId"], ["provider_file_id"]])("key %s", (key) => {
    it.each(commands)("a thread with no waiting run: %s", async (_name, make) => {
      const h = await start();
      const { thread } = await threadWithRun(h);
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, make(key)));
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, make(key), { prefer: "respond-async" }));
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs/stream`, make(key)));
      await expectUntouched(h, 1, 1);
      expect((await h.client.getThread(thread.id)).runCount).toBe(1);
    });

    it.each(commands)("a thread with a run waiting at a wait step: %s", async (_name, make) => {
      const h = await start();
      const thread = await h.client.createThread({ entryId: "gate" });
      const run = await h.client.runOnThread(thread.id, { input: "question" });
      expect(run.status).toBe("waiting");
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, make(key)));
      expect((await h.client.getRun(run.id)).status).toBe("waiting");
      await expectUntouched(h, 1);
      expect((await h.client.getThread(thread.id)).runCount).toBe(1);
    });
  });
  it("an unknown thread is 404 and a thread with a clean command answers as before", async () => {
    const h = await start();
    const { thread } = await threadWithRun(h);
    const clean = await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, { command: { resume: { files: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } } });
    expect(clean.body?.error?.code).not.toBe(CODE);
    expect((await h.call("POST", "/studio/v1/threads/no-such-thread/runs", { command: { resume: part() } })).status).toBe(404);
  });
});

describe("stored values cannot carry a provider file id into a run", () => {
  it("a rerun of a stored run whose input has a part is refused and records no run", async () => {
    const h = await start();
    const { thread, run } = await threadWithRun(h);
    // The stored input is what a rerun reads back; seed it with a part directly in the run index.
    const row = h.devStore.sqlite.prepare("SELECT input_json FROM studio_runs WHERE id = ?").get(run.id) as { input_json: string };
    const input = { ...JSON.parse(row.input_json), input: withPart() };
    h.devStore.sqlite.prepare("UPDATE studio_runs SET input_json = ? WHERE id = ?").run(JSON.stringify(input), run.id);
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/rerun`, {}));
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/rerun`, {}, { prefer: "respond-async" }));
    await expectUntouched(h, 1, 1);
    expect((await h.client.getThread(thread.id)).runCount).toBe(1);
  });

  it("fromThreadState refuses a seed whose stored values carry a part and records no run", async () => {
    const h = await start();
    const { thread, run } = await threadWithRun(h);
    const record = (await h.devStore.runs.get(run.id))!;
    const checkpoints = record.run.checkpoints.map((checkpoint, index, all) => index !== all.length - 1 ? checkpoint : {
      ...checkpoint, state: { ...checkpoint.state, nodes: { ...(checkpoint.state as any).nodes, input: { attachment: part() } } }
    });
    await h.devStore.runs.save({ ...record, run: { ...record.run, checkpoints } });
    expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/runs`, { input: "next", fromThreadState: true }));
    await expectUntouched(h, 1, 1);
    expect((await h.client.getThread(thread.id)).runCount).toBe(1);
  });
});

describe("resume, continue and interrupts refuse providerFileId and leave the run waiting", () => {
  const resumes: Array<[string, (checkpointId: string) => Record<string, unknown>]> = [
    ["input", (checkpointId) => ({ checkpointId, input: withPart() })],
    ["metadata", (checkpointId) => ({ checkpointId, metadata: { workflowResume: { plan: { provider_file_id: FILE } } } })],
    ["command.resume", (checkpointId) => ({ checkpointId, command: { resume: { value: [part()] } } })]
  ];
  it.each(resumes)("POST /runs/{id}/resume: %s", async (_name, body) => {
    const h = await start();
    const { run, checkpointId } = await parked(h);
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/resume`, body(checkpointId)));
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/resume`, body(checkpointId), { prefer: "respond-async" }));
    expect((await h.client.getRun(run.id)).status).toBe("waiting");
    await expectUntouched(h, 1);
  });

  it("POST /runs/{id}/continue: answer", async () => {
    const h = await start();
    const { run, interrupt, checkpointId } = await parked(h);
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/continue`, {
      checkpointId, answer: { interruptId: interrupt.id, value: { content: withPart() } }
    }));
    expect((await h.client.getRun(run.id)).status).toBe("waiting");
    await expectUntouched(h, 1);
  });

  it("POST /interrupts/{id}/resolve: answer", async () => {
    const h = await start();
    const { run, interrupt } = await parked(h);
    expectRefused(await h.call("POST", `/studio/v1/interrupts/${interrupt.id}/resolve`, { decision: "answer", answer: { files: withPart() } }));
    expectRefused(await h.call("POST", `/studio/v1/interrupts/${interrupt.id}/resolve`, { decision: "answer", answer: "x", update: { note: part("provider_file_id") } }));
    const { interrupts } = await h.client.send<{ interrupts: Array<{ status: string }> }>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.id)}`);
    expect(interrupts.map((item) => item.status)).toEqual(["pending"]);
    expect((await h.client.getRun(run.id)).status).toBe("waiting");
    await expectUntouched(h, 1);
  });

  it("POST /interrupts/resolve (batch): one bad resolution resolves none", async () => {
    const h = await start();
    const { run, interrupt } = await parked(h);
    expectRefused(await h.call("POST", "/studio/v1/interrupts/resolve", {
      resolutions: [{ interruptId: interrupt.id, decision: "answer", answer: withPart() }]
    }));
    expect((await h.client.getRun(run.id)).status).toBe("waiting");
    await expectUntouched(h, 1);
  });
});

describe("fork, replay and state update refuse providerFileId and create no run", () => {
  const patches: Array<[string, (value: unknown) => unknown]> = [
    ["a list of node edits", (value) => [{ nodeId: "input", op: "replace", path: "", value }]],
    ["nodes in a patch object", (value) => ({ nodes: [{ nodeId: "input", op: "replace", path: "", value }] })],
    ["a state patch", (value) => ({ state: [{ channel: "notes", value }] })]
  ];
  it.each(patches)("POST /runs/{id}/fork: %s", async (_name, patch) => {
    const h = await start();
    const { run } = await threadWithRun(h);
    const at = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    const request = { checkpointId: at.id, patch: patch(withPart()), reason: "edit" };
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/fork`, request));
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/fork?dryRun=1`, request));
    await expectUntouched(h, 1, 1);
  });

  it("POST /runs/{id}/fork: a replay request with an extra field that carries a part", async () => {
    const h = await start();
    const { run } = await threadWithRun(h);
    const at = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    expectRefused(await h.call("POST", `/studio/v1/runs/${run.id}/fork`, { checkpointId: at.id, reason: "again", extra: { providerFileId: FILE } }));
    await expectUntouched(h, 1, 1);
  });

  it("POST /threads/{id}/state (update_state) writes nothing", async () => {
    const h = await start();
    const { thread } = await threadWithRun(h);
    for (const values of [{ content: withPart() }, { content: "x", extra: { provider_file_id: FILE } }]) {
      expectRefused(await h.call("POST", `/studio/v1/threads/${thread.id}/state`, { values, asNode: "route", reason: "write" }));
    }
    await expectUntouched(h, 1, 1);
    expect((await h.client.getThread(thread.id)).runCount).toBe(1);
  });
});

describe("chat, import, datasets and experiments refuse providerFileId", () => {
  async function chatted(h: Harness) {
    const thread = await h.client.createThread({ entryId: "helper" });
    expect((await h.client.sendChatMessage(thread.id, { message: "one" })).status).toBe("succeeded");
    const view = await h.client.chat(thread.id);
    const reply = view.transcript.find((message): message is StudioChatAgentMessage => message.role === "agent")!;
    return { thread, reply, turn: reply.turn };
  }

  it("chat send, edit and retry bodies are refused and start no reply", async () => {
    const h = await start();
    const { thread, reply, turn } = await chatted(h);
    expect(h.counter.calls).toBe(1);
    const base = `/studio/v1/threads/${thread.id}/chat`;
    expectRefused(await h.call("POST", `${base}/messages`, { message: "two", images: [{ mediaType: "image/png", data: "aGk=", providerFileId: FILE }] }));
    expectRefused(await h.call("POST", `${base}/messages`, { message: "two", extra: { provider_file_id: FILE } }));
    expectRefused(await h.call("POST", `${base}/turns/${turn}/edit`, { message: "edited", attachment: part() }));
    expectRefused(await h.call("POST", `${base}/replies/${reply.runId}/retry`, { preset: { id: "p", nested: [part()] } }));
    expect(h.counter.calls).toBe(1);
    expect((await h.client.getThread(thread.id)).runCount).toBe(1);
  });

  it("POST /threads/import with a part inside a checkpoint's state creates no thread", async () => {
    const h = await start();
    const checkpoint = (state: unknown) => ({ id: "cp-1", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z",
      completedNodeIds: ["final"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state });
    const body = (state: unknown) => ({ entryId: "flow", source: { url: "https://agents.example.com", threadId: "remote-1" },
      runs: [{ runId: "remote-run", checkpoints: [checkpoint(state)] }] });
    expectRefused(await h.call("POST", "/studio/v1/threads/import", body({ nodes: { input: { content: withPart() } } })));
    expect((await h.client.listThreads()).threads).toEqual([]);
    // The same body without the id imports.
    expect((await h.call("POST", "/studio/v1/threads/import", body({ nodes: { input: { content: "plain" } } }))).status).toBe(201);
    expect((await h.client.listThreads()).threads).toHaveLength(1);
    expect(h.counter.calls).toBe(0);
  });

  it("dataset row create and update are refused and the dataset keeps its rows", async () => {
    const h = await start();
    const added = await h.client.addDatasetRow("rows", { input: { question: "kept" }, output: "a" });
    const file = path.join(studioLocalFolder(h.devStore, "datasets")!, "rows.jsonl");
    const before = JSON.stringify(await h.client.dataset("rows"));
    expectRefused(await h.call("POST", "/studio/v1/datasets/rows/rows", { input: withPart(), output: null }));
    expectRefused(await h.call("POST", "/studio/v1/datasets/fresh/rows", { input: { history: [{ role: "user", content: withPart("provider_file_id") }] } }));
    expectRefused(await h.call("PATCH", `/studio/v1/datasets/rows/rows/${added.row.id}`, { input: withPart() }));
    expectRefused(await h.call("PATCH", `/studio/v1/datasets/rows/rows/${added.row.id}`, { output: { files: [part()] } }));
    expect(JSON.stringify(await h.client.dataset("rows"))).toBe(before);
    expect((await h.client.datasets()).datasets.map((item) => item.name)).toEqual(["rows"]);
    expect(file).toContain("rows.jsonl");
    expect(h.counter.calls).toBe(0);
  });

  it("an experiment over a dataset with a stored row that carries a part is refused and starts no row", async () => {
    const h = await start();
    const folder = studioLocalFolder(h.devStore, "datasets")!;
    mkdirSync(folder, { recursive: true });
    const rows = [{ id: "ok", input: { question: "fine" } }, { id: "bad", input: withPart() }]
      .map((row) => JSON.stringify({ ...row, output: null, source: null, createdAt: null }));
    writeFileSync(path.join(folder, "bad.jsonl"), `${rows.join("\n")}\n`);
    // The create request reads every row before it starts one: a bad row refuses the whole experiment.
    expectRefused(await h.call("POST", "/studio/v1/experiments", { dataset: "bad", entry: "flow" }));
    expect((await h.call("GET", "/studio/v1/experiments")).body.experiments).toEqual([]);
    await expectUntouched(h);
  });
});

describe("cron store create", () => {
  it("refuses a request that carries a part and stores no cron", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-file-id-cron-"));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const crons = new StudioCronStore(store.sqlite, () => Date.parse("2026-11-12T10:00:30.000Z"));
    const create = (request: Record<string, unknown>) => crons.create({
      threadId: null, entryId: "flow", schedule: parseStudioCronSchedule("* * * * *"), request: { entry: "flow", ...request } as never,
      createdBy: "sha256:ab"
    });
    for (const request of [{ input: withPart() }, { input: "x", metadata: { deep: { provider_file_id: FILE } } }]) {
      expect(() => create(request)).toThrowError(expect.objectContaining({ code: CODE, status: 400, message: MESSAGE }));
    }
    expect(crons.count()).toBe(0);
    expect(create({ input: "plain" }).id).toEqual(expect.any(String));
    expect(crons.count()).toBe(1);
  });
});

describe("no false positive: base64 data, a URL and look-alike text pass as before", () => {
  const clean = [
    { type: "text", text: "providerFileId is only text here" },
    { type: "image", mimeType: "image/png", data: "aGk=" },
    { type: "image", mimeType: "image/png", url: "https://example.com/a.png" }
  ];

  it("POST /runs and a thread run reach the model", async () => {
    const h = await start();
    const run = await h.client.run({ entry: "flow", input: clean, metadata: { providerFileIdNote: "providerFileId", other: { fileId: "x" } } });
    expect(run.status, JSON.stringify(run.steps.map((s) => s.error ?? s.status))).toBe("succeeded");
    expect(h.counter.calls).toBe(1);
    const thread = await h.client.createThread({ entryId: "flow" });
    expect((await h.client.runOnThread(thread.id, { input: { history: [{ role: "user", content: clean }] } })).status).toBe("succeeded");
    expect(h.counter.calls).toBe(2);
  });

  it("a batch of clean items starts every item", async () => {
    const h = await start();
    const response = await h.call("POST", "/studio/v1/runs/batch", { runs: [{ entry: "flow", input: clean }, { entry: "flow", input: "second" }] });
    expect(response.status, response.text).toBe(200);
    expect(response.body.runs).toHaveLength(2);
  });

  it("a wait answer made of base64 and URL parts resumes the run into the model", async () => {
    const h = await start();
    const { run, interrupt } = await parked(h);
    expect(h.counter.calls).toBe(0);
    const resolved = await h.call("POST", `/studio/v1/interrupts/${interrupt.id}/resolve`, { decision: "answer", answer: { files: clean } });
    expect(resolved.status, resolved.text).toBe(200);
    await h.client.join(run.id);
    expect((await h.client.getRun(run.id)).status).toBe("succeeded");
    expect(h.counter.calls).toBe(1);
  });
});
