// Deterministic HTTP fixtures over the real Studio routes: thread history's metadata filter and checkpoint selector.
// No model or provider call; the bridge entry is a scripted omega-bridge/1 transport, not real LangGraph execution.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient, withStudioToken, type StudioCheckpointState, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject } from "../worker/remote-project.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "edge", source: "input", target: "final" }]
};
const enc = encodeURIComponent;
let server: StudioServerHandle;
let root: string;
let client: StudioClient;
let threadId: string;
let first: StudioRunView;
let second: StudioRunView;
let foreign: StudioRunView;
let all: StudioCheckpointState[];

const historyPath = (id = threadId) => `/studio/v1/threads/${enc(id)}/history`;
const metadataQuery = (value: unknown) => `metadata=${enc(JSON.stringify(value))}`;
async function request(url: string, base = server) {
  const response = await fetch(`${base.url}${url}`, withStudioToken(base.token));
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const ids = (items: readonly { checkpoint: { id: string } }[]) => items.map((item) => item.checkpoint.id);
const itemsOf = (run: StudioRunView) => [...run.checkpoints].reverse().map((checkpoint) => ({ runId: run.id, threadId, checkpoint }));

beforeAll(async () => {
  const artifacts = fileURLToPath(new URL("../../../../.omega/thread-history-metadata/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  root = await mkdtemp(path.join(artifacts, "fixture-"));
  server = await startStudioServer({
    store: new InMemoryWorkflowRunStore(),
    project: { name: "history-metadata", root, source: "manifest", secretValues: [], entries: [
      { id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } }
    ] }
  });
  client = new StudioClient({ baseUrl: server.url, token: server.token });
  threadId = (await client.createThread({ entryId: "echo", metadata: { team: "a" } })).id;
  first = await client.runOnThread(threadId, { input: "first", metadata: { user: "ada", tier: { level: 1 }, step: "run-step", run_id: "spoofed" } });
  second = await client.runOnThread(threadId, { input: "second", metadata: { user: "grace" } });
  foreign = await client.runOnThread((await client.createThread({ entryId: "echo" })).id, { input: "foreign" });
  all = [...itemsOf(second), ...itemsOf(first)];
});
afterAll(async () => {
  await server?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("thread history item metadata", () => {
  it("gives every item source, step and run_id, merged with its run's own metadata", async () => {
    const page = (await request(historyPath())).body;
    expect(ids(page.items)).toEqual(ids(all));
    for (const item of page.items as StudioCheckpointState[]) {
      const run = item.runId === first.id ? first : second;
      const own = run === first ? { user: "ada", tier: { level: 1 } } : { user: "grace" };
      expect(item.metadata).toEqual({
        ...own, source: item.checkpoint.superstep === -1 ? "input" : "loop", step: item.checkpoint.superstep, run_id: run.id
      });
      expect(item.checkpoint).not.toHaveProperty("metadata");
    }
  });

  it("keeps step and run_id from the checkpoint when the run's metadata uses the same keys", async () => {
    const items = (await request(historyPath())).body.items as StudioCheckpointState[];
    const mine = items.filter((item) => item.runId === first.id);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((item) => item.metadata?.run_id === first.id && typeof item.metadata?.step === "number")).toBe(true);
  });

  it("leaves run checkpoint listings unchanged", async () => {
    const page = (await request(`/studio/v1/runs/${enc(first.id)}/checkpoints`)).body;
    expect(page.items.every((item: object) => !("metadata" in item))).toBe(true);
  });
});

describe("thread history metadata filter", () => {
  it("keeps only items whose metadata holds every given key with an equal value", async () => {
    const byRun = await request(`${historyPath()}?${metadataQuery({ run_id: first.id })}`);
    expect(byRun.status).toBe(200);
    expect(ids(byRun.body.items)).toEqual(ids(itemsOf(first)));
    const byStep = await request(`${historyPath()}?${metadataQuery({ step: 0 })}`);
    expect(ids(byStep.body.items)).toEqual(ids(all.filter((item) => item.checkpoint.superstep === 0)));
    expect(byStep.body.items.length).toBe(2);
    const byOwn = await request(`${historyPath()}?${metadataQuery({ user: "grace", source: "loop" })}`);
    expect(ids(byOwn.body.items)).toEqual(ids(itemsOf(second)));
    const nested = await request(`${historyPath()}?${metadataQuery({ tier: { level: 1 } })}`);
    expect(ids(nested.body.items)).toEqual(ids(itemsOf(first)));
    expect(ids((await request(`${historyPath()}?${metadataQuery({})}`)).body.items)).toEqual(ids(all));
  });

  it.each([
    [{ user: "nobody" }], [{ step: "0" }], [{ tier: { level: 1, extra: true } }], [{ team: "a" }], [{ missing: null }]
  ])("returns an empty page for a filter no item matches: %j", async (filter) => {
    expect((await request(`${historyPath()}?${metadataQuery(filter)}`)).body).toEqual({ order: "newest_first", items: [], before: null });
  });

  it("filters before paging, so before and limit page the filtered items", async () => {
    const filter = metadataQuery({ source: "loop" });
    const matching = ids(all.filter((item) => item.checkpoint.superstep !== -1));
    const pageOne = (await request(`${historyPath()}?${filter}&limit=2`)).body;
    expect(ids(pageOne.items)).toEqual(matching.slice(0, 2));
    expect(pageOne.before).toBe(matching[1]);
    const pageTwo = (await request(`${historyPath()}?${filter}&limit=2&before=${enc(pageOne.before)}`)).body;
    expect(ids(pageTwo.items)).toEqual(matching.slice(2, 4));
    const byRun = metadataQuery({ run_id: first.id });
    const firstPage = (await request(`${historyPath()}?${byRun}&limit=1`)).body;
    expect(ids(firstPage.items)).toEqual([first.checkpoints.at(-1)!.id]);
    const rest = (await request(`${historyPath()}?${byRun}&before=${enc(firstPage.before)}`)).body;
    expect(ids(rest.items)).toEqual(ids(itemsOf(first)).slice(1));
    expect(rest.before).toBeNull();
  });

  it("keeps a page stable when a newer run arrives", async () => {
    const thread = (await client.createThread({ entryId: "echo" })).id;
    const older = await client.runOnThread(thread, { input: "older", metadata: { kind: "kept" } });
    await client.runOnThread(thread, { input: "middle", metadata: { kind: "other" } });
    const filter = metadataQuery({ kind: "kept" });
    const page = (await request(`${historyPath(thread)}?${filter}&limit=1`)).body;
    await client.runOnThread(thread, { input: "newer", metadata: { kind: "kept" } });
    const next = (await request(`${historyPath(thread)}?${filter}&before=${enc(page.before)}`)).body;
    expect(ids([...page.items, ...next.items])).toEqual(ids([...older.checkpoints].reverse().map((checkpoint) => ({ checkpoint }))));
  });
});

describe("thread history checkpoint selector", () => {
  it("starts at the named checkpoint, inclusive, and continues with older ones", async () => {
    const start = all[2]!.checkpoint.id;
    const page = (await request(`${historyPath()}?checkpoint=${enc(start)}`)).body;
    expect(ids(page.items)).toEqual(ids(all).slice(2));
    const limited = (await request(`${historyPath()}?checkpoint=${enc(start)}&limit=2`)).body;
    expect(ids(limited.items)).toEqual(ids(all).slice(2, 4));
    expect(limited.before).toBe(all[3]!.checkpoint.id);
  });

  it("combines with a metadata filter", async () => {
    const start = all[1]!.checkpoint.id;
    const page = (await request(`${historyPath()}?checkpoint=${enc(start)}&${metadataQuery({ run_id: first.id })}`)).body;
    expect(ids(page.items)).toEqual(ids(itemsOf(first)));
  });

  it.each(["unknown", "foreign"])("returns checkpoint_not_found for a %s checkpoint", async (kind) => {
    const checkpoint = kind === "foreign" ? foreign.checkpoints[0]!.id : "absent";
    expect(await request(`${historyPath()}?checkpoint=${enc(checkpoint)}`)).toMatchObject({
      status: 404, body: { error: { code: "checkpoint_not_found", details: { threadId, checkpointId: checkpoint } } }
    });
  });

  it("refuses before and checkpoint together", async () => {
    const id = enc(all[0]!.checkpoint.id);
    expect(await request(`${historyPath()}?before=${id}&checkpoint=${id}`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { field: "checkpoint", parameter: "checkpoint" } } }
    });
  });

  it.each([
    ["metadata=not-json", "metadata"], ["metadata=%5B%5D", "metadata"], ["metadata=null", "metadata"],
    ["checkpoint=", "checkpoint"], ["checkpoint=a&checkpoint=b", "checkpoint"], ["checkpoint_id=a", "checkpoint_id"]
  ])("refuses %s with invalid_request naming the parameter", async (query, name) => {
    expect(await request(`${historyPath()}?${query}`)).toMatchObject({
      status: 400, body: { error: { code: "invalid_request", details: { field: name, parameter: name } } }
    });
  });
});

describe("thread history on a bridge entry", () => {
  let bridgeServer: StudioServerHandle;
  let bridgeThread: string;
  let bridgeRoot: string;
  let devStore: StudioDevStore;
  beforeAll(async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    bridgeRoot = await mkdtemp(path.join(root, "bridge-"));
    const entry: BridgeDescribedEntry = {
      id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
      requiredEnv: [], checkpointReplay: "idle-root-sdk-v1"
    };
    const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async () => Response.json({ error: "unsupported" }, { status: 404 }));
    const threads = new BridgeThreadStore(bridgeDataRoot(bridgeRoot, process.env), entry.id);
    const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: [], lastLine: () => "" });
    devStore = await StudioDevStore.open({ location: path.join(bridgeRoot, "studio.sqlite") });
    const project = remoteProject({ root: bridgeRoot, name: "Bridge history", source: "manifest", secretValues: [], tracing: "off", entries: [{
      id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id },
      body: { workflow: body.workflow, agents: [], tools: [], runnable: true }
    }] }, 1, async () => { throw new Error("no run is started in this fixture"); });
    bridgeServer = await startStudioServer({ devStore, project });
    bridgeThread = (await new StudioClient({ baseUrl: bridgeServer.url, token: bridgeServer.token }).createThread({ entryId: entry.id })).id;
  });
  afterAll(async () => {
    await bridgeServer?.close();
    devStore?.close();
    vi.unstubAllEnvs();
  });

  it("keeps plain paging; metadata filters native rows and checkpoint names a native root checkpoint (none on an empty thread)", async () => {
    expect(await request(historyPath(bridgeThread), bridgeServer)).toEqual({ status: 200, body: { order: "newest_first", items: [], before: null } });
    expect((await request(`${historyPath(bridgeThread)}?limit=5`, bridgeServer)).status).toBe(200);
    expect(await request(`${historyPath(bridgeThread)}?${metadataQuery({ source: "loop" })}`, bridgeServer)).toEqual({ status: 200, body: { order: "newest_first", items: [], before: null } });
    expect(await request(`${historyPath(bridgeThread)}?checkpoint=cp`, bridgeServer)).toMatchObject({ status: 404, body: { error: { code: "checkpoint_not_found" } } });
  });
});
