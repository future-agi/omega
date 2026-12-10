// "Rerun from this step" with other settings (fork-settings.ts through POST /runs/{id}/fork): a workflow with two agent
// nodes on function models (scripted, deterministic) that record what each was sent. The dry run names the agent node
// whose settings change and makes no model call; the rerun reuses the step before it (zero calls there, read from what
// the models were sent), runs the changed step with the new instructions and model, and is a version of the turn
// (relation replay, on the parent's thread). A rerun with null runs as written; one that does not name a setting keeps
// the run's own; a setting that no longer fits is refused before anything starts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const systemOf = (request: ModelRequest) => String(request.messages.find((message) => message.role === "system")?.content ?? "");

async function start() {
  const seen: Array<readonly [string, string, string]> = [];
  const contexts: unknown[] = [];
  const make = (id: string) => functionModel({ id, respond: (request) => {
    seen.push([request.agent.id, id, systemOf(request)]);
    contexts.push((request as { metadata?: { context?: unknown } }).metadata?.context);
    return `${request.agent.id} via ${id}`;
  } });
  const drafter = agent({ id: "drafter", name: "Drafter", model: "quick-scripted", instructions: "Draft.", memory: false });
  const checker = agent({ id: "checker", name: "Checker", model: "quick-scripted", instructions: "Check.", memory: false });
  const pair = defineWorkflow({
    id: "pair", name: "Pair",
    steps: [inputStep("input"), agentStep("draft", drafter), agentStep("check", checker), outputStep("output", { inputFrom: "nodes.check.content" })],
    edges: [workflowEdge("input", "draft"), workflowEdge("draft", "check"), workflowEdge("check", "output")]
  });
  const app = createOmega({ providers: [make("quick-scripted"), make("careful-scripted")], trace: new InMemoryTraceSink() });
  const dir = await mkdtemp(path.join(tmpdir(), "studio-fork-settings-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const project: StudioProject = {
    name: "fork-settings", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "pair", kind: "workflow", label: "Pair", source: { module: "./pair.ts", export: "pair" },
      presetDeclarations: { contextSchema: { type: "object", properties: { tone: { type: "string" } }, additionalProperties: false } },
      body: loadWorkflowEntry(pair, { module: { app }, where: "./pair.ts#pair" })
    }]
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), seen, store, contexts };
}

/** The checkpoint a step runs from: the last one whose next nodes include it ("Rerun from this step"). */
function before(run: StudioRunView, nodeId: string): string {
  const found = [...run.checkpoints].reverse().find((item) => item.nextNodeIds.includes(nodeId));
  if (found === undefined) throw new Error(`no checkpoint before ${nodeId}`);
  return found.id;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("Rerun from this step with other settings (function models, scripted, deterministic)", () => {
  it("previews which agent node changes with no model call, then reruns only from that step with the new settings", async () => {
    const { api, seen } = await start();
    const thread = await api.createThread({ entryId: "pair", name: "topic" });
    const parent = await api.runOnThread(thread.id, { input: "topic" });
    expect(parent.status).toBe("succeeded");
    expect(seen).toEqual([["drafter", "quick-scripted", "Draft."], ["checker", "quick-scripted", "Check."]]);
    const setting = await api.createPreset("pair", { name: "Careful check", config: { nodes: { check: { instructions: "Check twice.", model: "careful-scripted" } } } });

    const { plan } = await api.previewFork(parent.id, { checkpointId: before(parent, "check"), preset: { id: setting.id } });
    expect(plan.kind).toBe("replay");
    expect(plan.inheritedNodeIds).toContain("draft");
    expect(plan.willRun).toEqual(expect.arrayContaining(["check", "output"]));
    expect(plan.settings).toEqual({ preset: { id: setting.id, name: "Careful check", version: 1 }, was: null, changedNodeIds: ["check"] });
    expect(seen).toHaveLength(2); // the dry run called no model

    const { run } = await api.fork(parent.id, { checkpointId: before(parent, "check"), preset: { id: setting.id }, reason: "check twice" });
    expect(run.status).toBe("succeeded");
    expect(run.output).toBe("checker via careful-scripted");
    // Only the changed step called a model: Draft's step was reused (no call), Check ran with its new settings.
    expect(seen.slice(2)).toEqual([["checker", "careful-scripted", "Check twice."]]);
    expect(run.threadId).toBe(thread.id);
    expect(run.lineage).toMatchObject({ relation: "replay", parentRunId: parent.id, inheritedNodeIds: expect.arrayContaining(["draft"]) });
    expect(run.preset).toEqual({ id: setting.id, name: "Careful check", version: 1 });
    // The run it came from is untouched.
    expect((await api.getRun(parent.id)).output).toBe("checker via quick-scripted");

    // Back to as written from the same step: the plan says what changes back, and the run uses the source's settings.
    const back = await api.previewFork(run.id, { checkpointId: before(run, "check"), preset: null });
    expect(back.plan.settings).toEqual({ preset: null, was: { id: setting.id, name: "Careful check", version: 1 }, changedNodeIds: ["check"] });
    const asWritten = (await api.fork(run.id, { checkpointId: before(run, "check"), preset: null })).run;
    expect(asWritten.output).toBe("checker via quick-scripted");
    expect(asWritten.preset ?? null).toBeNull();
    expect(seen.slice(3)).toEqual([["checker", "quick-scripted", "Check."]]);
  });

  it("keeps the run's own setting when the request names none, and refuses a setting that no longer fits before starting", async () => {
    const { api, seen } = await start();
    const setting = await api.createPreset("pair", { name: "Terse", config: { nodes: { draft: { instructions: "Draft tersely." } } } });
    const parent = await api.run({ entry: "pair", input: "topic", preset: { id: setting.id } });
    const kept = await api.previewFork(parent.id, { checkpointId: before(parent, "check") });
    expect(kept.plan.settings).toBeUndefined();
    // Draft does not run again from here, so the setting that changes only Draft changes nothing that runs.
    const draftOnly = await api.previewFork(parent.id, { checkpointId: before(parent, "check"), preset: null });
    expect(draftOnly.plan.settings?.changedNodeIds).toEqual([]);
    const count = seen.length;
    const missing = await refusal(api.fork(parent.id, { checkpointId: before(parent, "check"), preset: { id: "no-such-setting" } }));
    expect([missing.status, missing.code]).toEqual([404, "preset_not_found"]);
    const bad = await refusal(api.previewFork(parent.id, { checkpointId: before(parent, "check"), preset: { id: setting.id, version: 9 } }));
    expect(bad.code).toBe("preset_not_found");
    expect(seen).toHaveLength(count);
  });

  it("drops a context the run's old setting gave it when it reruns with another setting; a request's own context stays", async () => {
    const { api, store } = await start();
    const contextOf = async (runId: string) => (store.index.get(runId)?.input ?? (await store.runs.get(runId))?.input)?.metadata?.context;
    const toned = await api.createPreset("pair", { name: "Toned", config: { context: { tone: "warm" }, nodes: { check: { instructions: "Check warmly." } } } });
    const plain = await api.createPreset("pair", { name: "Plain", config: { nodes: { check: { instructions: "Check plainly." } } } });
    const parent = await api.run({ entry: "pair", input: "topic", preset: { id: toned.id } });
    expect(await contextOf(parent.id)).toEqual({ tone: "warm" });
    const { run } = await api.fork(parent.id, { checkpointId: before(parent, "check"), preset: { id: plain.id } });
    expect(run.status).toBe("succeeded");
    expect(await contextOf(run.id)).toBeUndefined();
    // A run whose own request set the context keeps it under another setting.
    const own = await api.run({ entry: "pair", input: "topic", preset: { id: plain.id }, metadata: { context: { tone: "dry" } } });
    expect(await contextOf(own.id)).toEqual({ tone: "dry" });
    const rerun = (await api.fork(own.id, { checkpointId: before(own, "check"), preset: null })).run;
    expect(await contextOf(rerun.id)).toEqual({ tone: "dry" });
  });
});

describe("a fork names a checkpoint of its own run only (fork-plan P3 pin)", () => {
  it("FORK-P3-FOREIGN-CHECKPOINT: run A forked at run B's real checkpoint is refused 422 checkpoint_not_found; nothing starts and nothing of B is said", async () => {
    const { api, seen } = await start();
    const a = await api.runOnThread((await api.createThread({ entryId: "pair", name: "a" })).id, { input: "alpha" });
    const b = await api.runOnThread((await api.createThread({ entryId: "pair", name: "b" })).id, { input: "bravo-private" });
    const foreign = before(b, "check");
    expect(a.checkpoints.some((item) => item.id === foreign)).toBe(false);
    const runs = JSON.stringify(await api.listRuns());
    const calls = seen.length;
    for (const attempt of [api.previewFork(a.id, { checkpointId: foreign }), api.fork(a.id, { checkpointId: foreign })]) {
      const refused = await refusal(attempt);
      expect([refused.status, refused.code]).toEqual([422, "checkpoint_not_found"]);
      // Only the caller's own id may come back: no trace of B's run, thread, input or state.
      const said = JSON.stringify({ message: refused.message, details: refused.details ?? null });
      for (const other of [b.id, String(b.threadId), "bravo-private", ...b.checkpoints.map((item) => item.id).filter((id) => id !== foreign)]) {
        expect(said).not.toContain(other);
      }
    }
    expect(JSON.stringify(await api.listRuns())).toBe(runs);
    expect(seen).toHaveLength(calls);
  });
});
