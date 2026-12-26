// importThread through the real /studio/v1 route, in process, on a file-backed dev store: a thread's history read from
// one Studio server (here a second local one standing in for the deployment) becomes a new thread on another, whose
// history then answers those checkpoints. Deterministic: the echo workflow has no model.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpointState, type StudioThread } from "@omega/studio-protocol";
import { agent, createOmega, InMemoryTraceSink, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const workflow: AgentWorkflow = { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }] };
const echo = (id = "echo", kind = "workflow"): StudioProjectEntry => ({ id, kind, label: id, source: { module: "./echo.ts", export: "workflow" },
  body: { workflow, agents: [], tools: [], fixture: { workflow } } });
/** An agent that answers with the number of the question it was asked, counted from the conversation it was given. */
function helper(): StudioProjectEntry {
  const model = functionModel({ id: "import-model", stream: true, respond: (request) => {
    const asked = request.messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    return `${asked.length}: ${asked.at(-1)}`;
  } });
  const own = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false });
  const app = createOmega({ providers: [model], agents: [own], trace: new InMemoryTraceSink() });
  return { id: "helper", kind: "agent", label: "helper", source: { module: "./helper.ts", export: "helper" }, body: loadChatAgentEntry(own, { module: { app }, where: "./helper.ts#helper" }) };
}
const broken: StudioProjectEntry = { id: "broken", kind: "workflow", label: "broken", source: { module: "./broken.ts", export: "workflow" },
  loadError: { code: "module_failed", message: "SyntaxError: Unexpected token", hint: null } };

async function studio(name: string) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, `import-${name}-`));
  const devStore = await StudioDevStore.open({ location: path.join(root, "runs.sqlite") });
  const server = await startStudioServer({ devStore, project: { name, root, source: "manifest", secretValues: [],
    entries: [echo(), echo("agent", "omega-agent"), helper(), broken] } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(root, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = (body: string, headers: Record<string, string> = {}) => fetch(server.url + "/studio/v1/threads/import", {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers }, body
  });
  return { client, devStore, post, url: server.url };
}

/** The client's importThread, reached by name so its absence fails this test, not the file. */
function importThread(client: StudioClient, request: unknown): Promise<StudioThread> {
  const method = (client as unknown as Record<string, unknown>)["importThread"];
  expect(method, "StudioClient.importThread").toBeTypeOf("function");
  return (method as (request: unknown) => Promise<StudioThread>).call(client, request);
}

async function wholeHistory(client: StudioClient, threadId: string): Promise<StudioCheckpointState[]> {
  const items: StudioCheckpointState[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await client.threadHistory(threadId, { limit: 2, ...(before === undefined ? {} : { before }) });
    items.push(...page.items);
    if (page.before === null) return items;
    before = page.before;
  }
}

/** The import body for a history read newest first: runs oldest first, each run's checkpoints oldest first. */
function importBody(url: string, threadId: string, history: readonly StudioCheckpointState[], extra: Record<string, unknown> = {}) {
  const runs = new Map<string, StudioCheckpointState["checkpoint"][]>();
  for (const item of [...history].reverse()) runs.set(item.runId, [...(runs.get(item.runId) ?? []), item.checkpoint]);
  return { entryId: "echo", name: "From the deployment", source: { url, threadId }, runs: [...runs].map(([runId, checkpoints]) => ({ runId, checkpoints })), ...extra };
}

async function errorOf(response: Response) {
  return { status: response.status, ...(await response.json() as { error: { code: string; message: string; details?: unknown } }).error };
}

describe("POST /studio/v1/threads/import", () => {
  it("creates a local thread whose history answers the imported checkpoints, run by run", async () => {
    const remote = await studio("remote");
    const source = await remote.client.createThread({ entryId: "echo", name: "Deployed" });
    await remote.client.runOnThread(source.id, { input: "first" });
    await remote.client.runOnThread(source.id, { input: "second" });
    const history = await wholeHistory(remote.client, source.id);
    expect(new Set(history.map((item) => item.runId)).size).toBe(2);

    const local = await studio("local");
    const thread = await importThread(local.client, importBody(remote.url, source.id, history));
    expect(thread).toMatchObject({ entryId: "echo", name: "From the deployment", runCount: 2 });
    expect(thread.id).not.toBe(source.id);
    expect(thread.runs.map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
    expect((await local.client.getThread(thread.id)).runCount).toBe(2);

    const imported = await wholeHistory(local.client, thread.id);
    expect(imported.map((item) => item.checkpoint)).toEqual(history.map((item) => item.checkpoint));
    expect(imported.every((item) => item.threadId === thread.id && thread.runs.some((run) => run.id === item.runId))).toBe(true);
    const record = await local.devStore.runs.get(thread.runs[0]!.id);
    expect(record?.input.sessionId).toBe(thread.id);
    expect(record?.metadata).toMatchObject({ importedFrom: { url: remote.url, threadId: source.id, runId: history.at(-1)!.runId } });
    // What each run was given and did stands in its last checkpoint: the run says it as its own.
    expect(record?.input.input).toBe("first");
    const run = await local.client.getRun(thread.runs[1]!.id);
    expect(run.steps.map((step) => [step.nodeId, step.status, step.output])).toEqual([["input", "succeeded", "second"], ["final", "succeeded", "second"]]);
  });

  it("shows the turns of an imported chat, with its branches, and the next message is answered with them in mind", async () => {
    const remote = await studio("chat-remote");
    const source = await remote.client.createThread({ entryId: "helper" });
    await remote.client.sendChatMessage(source.id, { message: "one" });
    const second = await remote.client.sendChatMessage(source.id, { message: "two" });
    await remote.client.retryChatReply(source.id, second.id);
    const there = await remote.client.chat(source.id);
    const history = await wholeHistory(remote.client, source.id);

    const local = await studio("chat-local");
    const thread = await importThread(local.client, importBody(remote.url, source.id, history, { entryId: "helper" }));
    const here = await local.client.chat(thread.id);
    const words = (chat: typeof here) => chat.transcript.map((message) => [message.role, message.text]);
    expect(words(here)).toEqual(words(there));
    expect(words(here)).toEqual([["user", "one"], ["agent", "1: one"], ["user", "two"], ["agent", "2: two"]]);
    // The second reply has two versions here as well, and every turn follows a run of this Studio.
    const versions = (chat: typeof here) => chat.navigation.map((item) => [item.choices.length, item.index]);
    expect(versions(here)).toEqual([[1, 0], [1, 0], [1, 0], [2, 1]]);
    expect(versions(here)).toEqual(versions(there));
    expect(JSON.stringify(here)).not.toContain(second.id);
    // Its last reply can be written again, and its last step replayed: the agent is the one of the file.
    const last = await local.client.getRun(thread.runs.at(-1)!.id);
    const { plan } = await local.client.previewFork(last.id, { checkpointId: last.checkpoints[0]!.id });
    expect(plan).toMatchObject({ willRun: expect.arrayContaining([expect.any(String)]) });
    const again = await local.client.retryChatReply(thread.id, last.id);
    expect(again.status).toBe("succeeded");
    expect((await local.client.chat(thread.id)).navigation.at(-1)).toMatchObject({ index: 2, choices: [{}, {}, { id: again.id }] });
    const next = await local.client.sendChatMessage(thread.id, { message: "three" });
    expect(next.status).toBe("succeeded");
    expect(words(await local.client.chat(thread.id)).slice(-2)).toEqual([["user", "three"], ["agent", "3: three"]]);
  });

  it("takes no steps that are not steps, says nothing of them to a log, and leaves an import without them as it was", async () => {
    const said = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const local = await studio("odd-steps");
    const step = { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: "2026-11-19T10:00:00.000Z",
      endedAt: "2026-11-19T10:00:01.000Z", input: null, output: "made-up-secret-7" };
    const point = (state: unknown) => ({ id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:02.000Z", completedNodeIds: ["input"],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state });
    const steps = async (state: unknown) => {
      const response = await local.post(JSON.stringify({ entryId: "echo", source: { url: "https://agents.example.com", threadId: "t" }, runs: [{ runId: "r", checkpoints: [point(state)] }] }));
      expect(response.status).toBe(201);
      return (await local.client.getRun(((await response.json()) as StudioThread).runs[0]!.id)).steps;
    };
    expect(await steps({ steps: [step] })).toHaveLength(1);
    for (const odd of [{}, { steps: "made-up-secret-7" }, { steps: [step, null] }, { steps: [step, { ...step, kind: "shell" }] },
      { steps: [{ ...step, status: "waiting" }] }, { steps: [{ ...step, startedAt: "soon" }] }, { steps: [{ ...step, superstep: -1 }] }, { steps: [{ ...step, error: { made: "up" } }] }])
      expect(await steps(odd)).toEqual([]);
    // A field that no step has does not get in.
    expect(JSON.stringify(await steps({ steps: [{ ...step, surprise: "made-up-secret-8" }] }))).not.toContain("surprise");
    expect(JSON.stringify(said.flatMap((spy) => spy.mock.calls))).not.toContain("made-up-secret");
    vi.restoreAllMocks();
  });

  it("takes a body larger than the server's usual limit, answers 201 with the thread's location and leaves a receipt", async () => {
    const local = await studio("large");
    const big = { id: "cp-big", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: ["final"],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { text: "x".repeat(400_000) } };
    const response = await local.post(JSON.stringify({ entryId: "echo", source: { url: "https://agents.example.com", threadId: "remote-1" },
      runs: [{ runId: "remote-run", checkpoints: [big] }] }));
    expect(response.status).toBe(201);
    const thread = await response.json() as StudioThread;
    expect(response.headers.get("location")).toBe(`/studio/v1/threads/${encodeURIComponent(thread.id)}`);
    expect(response.headers.get("studio-receipt-id")).toBeTruthy();
    expect(thread).toMatchObject({ name: "remote-1", runCount: 1 });
    expect((await local.client.threadState(thread.id)).state).toMatchObject({ checkpointId: "cp-big" });
  });

  it("refuses an entry this project doesn't have, in plain words, and creates nothing", async () => {
    const local = await studio("unknown");
    const response = await local.post(JSON.stringify({ ...importBody("https://agents.example.com", "t", []), entryId: "support",
      runs: [{ runId: "r", checkpoints: [{ id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
        scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] }] }));
    expect(await errorOf(response)).toMatchObject({ status: 404, code: "entry_not_found",
      message: "This project has no entry named \"support\". Open the thread in the project it was deployed from." });
    expect((await local.client.listThreads()).threads).toEqual([]);
  });

  it("refuses an entry that didn't load (409 entry_unavailable) and one that keeps its threads in its own process (409)", async () => {
    const local = await studio("kinds");
    const run = [{ runId: "r", checkpoints: [{ id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] }];
    const body = (entryId: string) => JSON.stringify({ entryId, source: { url: "https://agents.example.com", threadId: "t" }, runs: run });
    expect(await errorOf(await local.post(body("broken")))).toMatchObject({ status: 409, code: "entry_unavailable" });
    expect(await errorOf(await local.post(body("agent")))).toMatchObject({ status: 409, code: "checkpoint_not_forkable",
      message: "This agent keeps its threads in its own process, so they can't be imported." });
    expect((await local.client.listThreads()).threads).toEqual([]);
  });

  it("refuses a body over 2 MB with 413 in plain words", async () => {
    const local = await studio("too-large");
    const response = await local.post(JSON.stringify({ entryId: "echo", padding: "x".repeat(2_000_001) }));
    expect(await errorOf(response)).toMatchObject({ status: 413, code: "body_too_large",
      message: "The thread's history is larger than 2 MB, so it can't be imported." });
    const keyed = await local.post(JSON.stringify({ entryId: "echo", padding: "x".repeat(2_000_001) }), { "idempotency-key": "import-too-large-1" });
    expect(await errorOf(keyed)).toMatchObject({ status: 413, code: "body_too_large",
      message: "The thread's history is larger than 2 MB, so it can't be imported." });
  });

  it("refuses a malformed checkpoint with 400 naming it, and writes no run", async () => {
    const local = await studio("malformed");
    const good = { id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} };
    const response = await local.post(JSON.stringify({ entryId: "echo", source: { url: "https://agents.example.com", threadId: "t" },
      runs: [{ runId: "a", checkpoints: [good] }, { runId: "b", checkpoints: [good, { ...good, id: "d", superstep: "one" }] }] }));
    expect(await errorOf(response)).toMatchObject({ status: 400, code: "invalid_request", details: { field: "runs[1].checkpoints[1]" } });
    expect((await local.client.listThreads()).threads).toEqual([]);
    expect((await local.client.listRuns()).runs).toEqual([]);
  });
});
