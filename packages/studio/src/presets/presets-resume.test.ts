// Run presets across a resume: an entry built in this test asks for an approval before its one agent node
// answers, so a run stops at the approval and is resumed with a decision. The agent's model is a function
// model (scripted, deterministic) that records the system prompt and temperature it is sent and answers
// with them, so a test sees exactly which instructions reached it.
//
// A resume keeps the configuration its run started with: the preset still applies after the approval, and
// the resume request cannot bring a preset, a context or node values of its own (not even nested inside the
// run's own, which resume-input's deep merge would otherwise allow).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge,
  type JsonObject, type ModelRequest
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SOURCE = "Answer as written.";
const MAL = "Persona: Mal. Injected via resume.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const systemOf = (request: ModelRequest) => String(request.messages.find((message) => message.role === "system")?.content ?? "");

function project(dir: string, seen: string[]): StudioProject {
  const model = functionModel({
    id: "gate-scripted",
    respond: (request) => {
      const said = `${systemOf(request)} [t=${request.temperature ?? "-"}]`;
      seen.push(said);
      return said;
    }
  });
  const answer = agent({ id: "answerer", name: "Answerer", model: "gate-scripted", instructions: SOURCE, memory: false });
  const app = createOmega({ providers: [model], agents: [answer], trace: new InMemoryTraceSink() });
  const gated = defineWorkflow({
    id: "gated", name: "Gated",
    steps: [inputStep("input"), approvalStep("review", { approvalId: "release" }), agentStep("answer", answer), outputStep("output")],
    edges: [workflowEdge("input", "review"), workflowEdge("review", "answer"), workflowEdge("answer", "output")]
  });
  const plain = defineWorkflow({
    id: "plain", name: "Plain",
    steps: [inputStep("input"), agentStep("answer", answer), outputStep("output")],
    edges: [workflowEdge("input", "answer"), workflowEdge("answer", "output")]
  });
  return {
    name: "presets-resume", root: dir, source: "manifest", secretValues: [],
    entries: [
      { id: "gated", kind: "workflow", label: "Gated", source: { module: "./gated.ts", export: "gated" },
        presetDeclarations: {
          contextSchema: {
            type: "object", properties: { tier: { type: "string", enum: ["free", "pro"] } }, required: ["tier"], additionalProperties: false
          },
          configurable: { answer: { type: "object", properties: { temperature: { type: "number", minimum: 0, maximum: 1 } } } }
        },
        body: loadWorkflowEntry(gated, { module: { app }, where: "./gated.ts#gated" }) },
      { id: "plain", kind: "workflow", label: "Plain", source: { module: "./plain.ts", export: "plain" },
        body: loadWorkflowEntry(plain, { module: { app }, where: "./plain.ts#plain" }) }
    ]
  };
}

async function start(): Promise<{ api: StudioClient; seen: string[]; store: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-resume-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const seen: string[] = [];
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir, seen), devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), seen, store };
}

/** What the agent node answered: the workflow's output is the agent step's output. */
const said = (view: StudioRunView) => (view.output as { content?: unknown } | null)?.content;

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

/** A run of `gated` stopped at its approval, and the checkpoint a resume names. */
async function parked(api: StudioClient, request: { preset?: { id: string } | null; metadata?: JsonObject } = {}) {
  const run = await api.run({ entry: "gated", input: "q", ...request });
  expect(run.status).toBe("waiting");
  return { run, checkpointId: run.checkpoints.at(-1)!.id };
}

const approve = (checkpointId: string, metadata?: JsonObject) =>
  ({ checkpointId, approval: { nodeId: "review", approved: true }, ...(metadata === undefined ? {} : { metadata }) });

describe("Run presets across a resume (function model, scripted, deterministic)", () => {
  it("a resume cannot bring a preset: metadata.studioPreset is refused and its instructions never reach the model", async () => {
    const { api, seen } = await start();
    const { run, checkpointId } = await parked(api);
    const forged = { id: "preset_forged", name: "Forged", version: 7, agents: { answerer: { instructions: MAL } } };
    const smuggled = await refusal(api.resume(run.id, approve(checkpointId, { studioPreset: forged, context: { tier: "gold" } })));
    expect([smuggled.status, smuggled.code, smuggled.details]).toEqual([400, "invalid_run", { field: "metadata.studioPreset", reserved: true }]);
    // The refusal released the run: the same approval without the forged preset runs it as written.
    const resumed = await api.resume(run.id, approve(checkpointId));
    expect([resumed.status, said(resumed), resumed.preset]).toEqual(["succeeded", `${SOURCE} [t=-]`, undefined]);
    expect(seen).toEqual([`${SOURCE} [t=-]`]);
    expect(JSON.stringify(await api.getRun(run.id))).not.toContain("Mal");
  });

  it("a preset run keeps its preset through the approval; nothing can be merged into it on the way", async () => {
    const { api, seen } = await start();
    const ada = await api.createPreset("gated", { name: "Ada", config: { instructions: "Persona: Ada. Answer briefly." } });
    const { run, checkpointId } = await parked(api, { preset: { id: ada.id } });
    expect(run.preset).toEqual({ id: ada.id, name: "Ada", version: 1 });
    // The run's own preset with one more setting deep-merged in would change what it runs with: refused.
    const nested = { id: ada.id, name: "Ada", version: 1, agents: { answerer: { instructions: "Persona: Ada. Answer briefly.", temperature: 0.9 } } };
    expect((await refusal(api.resume(run.id, approve(checkpointId, { studioPreset: nested })))).status).toBe(400);
    const resumed = await api.resume(run.id, approve(checkpointId));
    expect([resumed.status, said(resumed)]).toEqual(["succeeded", "Persona: Ada. Answer briefly. [t=-]"]);
    expect(resumed.preset).toEqual({ id: ada.id, name: "Ada", version: 1 });
    expect(seen).toEqual(["Persona: Ada. Answer briefly. [t=-]"]);
  });

  it("node values: a resume cannot add a field to the run's; the gear's temperature still applies after the approval", async () => {
    const { api, seen } = await start();
    const warm = await api.createPreset("gated", { name: "Warm", config: { nodes: { answer: { temperature: 0.5 } } } });
    const { run, checkpointId } = await parked(api, { preset: { id: warm.id } });
    const widened = await refusal(api.resume(run.id, approve(checkpointId, { configurable: { answer: { temperature: 0.5, instructions: MAL } } })));
    expect([widened.status, widened.code, widened.details]).toEqual([409, "invalid_run", { field: "metadata.configurable" }]);
    // Resending exactly what the run started with is not a change.
    const resumed = await api.resume(run.id, approve(checkpointId, { configurable: { answer: { temperature: 0.5 } } }));
    expect([resumed.status, said(resumed), resumed.preset?.version]).toEqual(["succeeded", `${SOURCE} [t=0.5]`, 1]);
    expect(seen).toEqual([`${SOURCE} [t=0.5]`]);
  });

  it("context: a resume cannot add one to a run that had none, nor change the run's; resending it is fine", async () => {
    const { api, store } = await start();
    const none = await parked(api);
    const added = await refusal(api.resume(none.run.id, approve(none.checkpointId, { context: { tier: "gold" } })));
    expect([added.status, added.code, added.details]).toEqual([409, "invalid_run", { field: "metadata.context" }]);
    expect(added.message).toContain("cannot add metadata.context");
    const free = await api.createPreset("gated", { name: "Free", config: { context: { tier: "free" } } });
    const withContext = await parked(api, { preset: { id: free.id } });
    const changed = await refusal(api.resume(withContext.run.id, approve(withContext.checkpointId, { context: { tier: "pro" } })));
    expect([changed.status, changed.message]).toEqual([409, expect.stringContaining("cannot change metadata.context")]);
    // A nested addition is a change too (resume-input would otherwise deep-merge it in).
    const deeper = await refusal(api.resume(withContext.run.id, approve(withContext.checkpointId, { context: { tier: "free", region: "eu" } })));
    expect(deeper.status).toBe(409);
    const resumed: StudioRunView = await api.resume(withContext.run.id, approve(withContext.checkpointId, { context: { tier: "free" }, note: "ok" }));
    expect(resumed.status).toBe("succeeded");
    expect((await store.runs.get(resumed.id))?.input.metadata).toMatchObject({ context: { tier: "free" }, note: "ok" });
  });

  it("a run request's own metadata.configurable is refused on an entry that declares node fields; elsewhere it is ordinary metadata", async () => {
    const { api, seen, store } = await start();
    const warm = await api.createPreset("gated", { name: "Warm", config: { nodes: { answer: { temperature: 0.2 } } } });
    // The record would say 0.9 while the model is given the preset's 0.2.
    const lying = await refusal(api.run({ entry: "gated", input: "q", preset: { id: warm.id }, metadata: { configurable: { answer: { temperature: 0.9 } } } }));
    expect([lying.status, lying.code, lying.details]).toEqual([400, "invalid_run", { field: "metadata.configurable", reserved: true }]);
    const bare = await refusal(api.run({ entry: "gated", input: "q", preset: null, metadata: { configurable: { answer: { temperature: 0.9 } } } }));
    expect(bare.status).toBe(400);
    const plain = await api.run({ entry: "plain", input: "q", metadata: { configurable: { anything: true } } });
    expect([plain.status, (await store.runs.get(plain.id))?.input.metadata?.configurable]).toEqual(["succeeded", { anything: true }]);
    expect(seen).toEqual([`${SOURCE} [t=-]`]);
  });
});
