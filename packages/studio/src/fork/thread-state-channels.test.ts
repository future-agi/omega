// Real local HTTP routes and a file-backed dev store; deterministic, no model/provider calls.
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, workflowEdge, InMemoryTraceSink, type AgentWorkflow } from "@omega/core";
import { StudioClient, parseStudioForkRequest, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(withEmptyChannel = false) {
  const base = path.resolve(import.meta.dirname, "../../../../.omega/fork-state");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "studio-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const definition = defineWorkflow({ id: "channels", name: "Channels", steps: [inputStep("start"), outputStep("out", { inputFrom: "state" })], edges: [workflowEdge("start", "out")] });
  const workflow: AgentWorkflow = { ...definition.workflow, state: { channels: { count: { reducer: "sum", default: 10 }, items: { reducer: "append", default: ["seed"] }, ...(withEmptyChannel ? { "": { reducer: "sum" as const, default: 0 } } : {}) } } };
  const app = createOmega({ trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "channels", kind: "workflow", label: "Channels", source: { module: "./channels.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: { ...definition, workflow } as never } }
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "state-channels", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

const write = (client: StudioClient, threadId: string, values: unknown) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, { values });

describe("Studio declared-channel state edits", () => {
  it("maps declared values to reductions, pauses, and Continue reads reduced state", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "channels" });
    const parent = await client.runOnThread(thread.id, { input: { original: true } });
    expect(parent.status).toBe("succeeded");
    const written = await write(client, thread.id, { count: 3, items: ["new"] });
    expect(written.run.status).toBe("paused");
    expect(written.plan).toMatchObject({ kind: "fork", editedNodeIds: [], frontier: ["out"] });
    expect(written.run.checkpoints.at(-1)?.state.state).toEqual({ count: 13, items: ["seed", "new"] });
    const continued = await client.continueRun(written.run.id);
    expect(continued.status).toBe("succeeded");
    expect(continued.steps.at(-1)?.output).toEqual({ count: 13, items: ["seed", "new"] });
    expect((await client.getRun(parent.id)).checkpoints).toEqual(parent.checkpoints);
  }, 20_000);

  it("keeps non-channel JSON-pointer mapping in a mixed update", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "channels" });
    await client.runOnThread(thread.id, { input: { original: true } });
    const written = await write(client, thread.id, { count: 2, "a/b~c": { preserved: true } });
    expect(written.plan.editedNodeIds).toEqual(["start"]);
    expect(written.run.checkpoints.at(-1)?.state.nodes).toEqual({ start: { original: true, "a/b~c": { preserved: true } } });
    expect(written.run.checkpoints.at(-1)?.state.state).toMatchObject({ count: 12 });
  }, 20_000);

  it("parses the additive patch object while preserving legacy arrays", () => {
    const patch = { nodes: [{ nodeId: "start", op: "add", path: "/x", value: 1 }], state: [{ channel: "count", update: 2 }] };
    expect(parseStudioForkRequest({ checkpointId: "at", patch })).toEqual({ checkpointId: "at", patch });
    expect(parseStudioForkRequest({ checkpointId: "at", patch: patch.nodes }).patch).toEqual(patch.nodes);
  });

  it("returns a prototype-free request containing only validated own fields", () => {
    const input = { checkpointId: "at" };
    const parsed = parseStudioForkRequest(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(parsed.patch).toBeUndefined();
    expect(parsed.acknowledgeDrift).toBeUndefined();
  });

  it("supports an empty channel name when declared by the workflow", async () => {
    const patch = { state: [{ channel: "", update: 1 }] };
    expect(parseStudioForkRequest({ checkpointId: "at", patch }).patch).toEqual(patch);
    const client = await start(true);
    const thread = await client.createThread({ entryId: "channels" });
    await client.runOnThread(thread.id, { input: {} });
    const written = await write(client, thread.id, { "": 1 });
    expect(written.run.checkpoints.at(-1)?.state.state).toMatchObject({ "": 1 });
    const continued = await client.continueRun(written.run.id);
    expect(continued.steps.at(-1)?.output).toMatchObject({ "": 1 });
  }, 20_000);

  it.each([
    { state: [{ channel: "count" }] },
    { state: [{ channel: "count", update: 1, extra: true }] }, { state: "bad" }, { extra: [] }
  ])("rejects malformed extended patch %j", (patch) => {
    expect(() => parseStudioForkRequest({ checkpointId: "at", patch })).toThrow();
  });

  it("ignores a polluted absent state patch field", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "state");
    Object.defineProperty(Object.prototype, "state", { configurable: true, value: "not a patch" });
    try {
      expect(parseStudioForkRequest({ checkpointId: "at", patch: {} }).patch).toEqual({});
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "state", descriptor);
      else Reflect.deleteProperty(Object.prototype, "state");
    }
  });
});
