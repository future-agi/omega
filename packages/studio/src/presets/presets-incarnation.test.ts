// A preset created again under a deleted id is another preset: each preset has its own incarnation id, a run records
// it, and "Run again", a resume and a continue refuse (409 preset_replaced) when the preset now behind the id is
// not the one the run used. Function model (scripted, deterministic) that answers with the instructions it was sent.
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
import { setupPresetSchema } from "./store.js";


const SOURCE = "Answer as written.";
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


const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deletes the preset and creates the same id again with other instructions: another preset behind the same id. */
async function replace(api: StudioClient, entry: string, id: string, instructions: string): Promise<void> {
  await sleep(5);
  await api.deletePreset(id);
  await sleep(5);
  await api.createPreset(entry, { id, name: "Second", config: { instructions } });
}

describe("A preset created again under a deleted id is not the preset a run used (function model, scripted, deterministic)", () => {
  it("every preset has an incarnation id that survives versions and differs for a re-created id", async () => {
    const { api } = await start();
    const first = await api.createPreset("plain", { id: "mine", name: "First", config: { instructions: "One." } });
    expect(first.incarnation).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    const next = await api.createPresetVersion("mine", { config: { instructions: "Two." }, name: "Renamed" });
    expect(next.incarnation).toBe(first.incarnation);
    await replace(api, "plain", "mine", "Three.");
    const again = await api.preset("mine");
    expect(again.incarnation).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(again.incarnation).not.toBe(first.incarnation);
  });

  it("Run again on a run of the replaced preset is 409 preset_replaced and the new configuration does not run", async () => {
    const { api, seen } = await start();
    await api.createPreset("plain", { id: "mine", name: "First", config: { instructions: "One." } });
    const run = await api.run({ entry: "plain", input: "q", preset: { id: "mine" } });
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual(["One. [t=-]"]);
    await replace(api, "plain", "mine", "Two, from someone else.");
    const refused = await refusal(api.rerun(run.id));
    expect([refused.status, refused.code]).toEqual([409, "preset_replaced"]);
    expect(refused.message).not.toContain("Second");
    expect(refused.message).not.toContain("someone else");
    expect(seen).toEqual(["One. [t=-]"]);
  });

  it("a run started on the new incarnation runs again fine", async () => {
    const { api, seen } = await start();
    await api.createPreset("plain", { id: "mine", name: "First", config: { instructions: "One." } });
    await replace(api, "plain", "mine", "Two.");
    const run = await api.run({ entry: "plain", input: "q", preset: { id: "mine" } });
    const again = await api.rerun(run.id);
    expect([again.status, said(again)]).toEqual(["succeeded", "Two. [t=-]"]);
    expect(seen).toEqual(["Two. [t=-]", "Two. [t=-]"]);
  });

  it("a resume of a run parked under the replaced preset is 409 preset_replaced and the run stays waiting", async () => {
    const { api, seen } = await start();
    const ada = await api.createPreset("gated", { id: "ada", name: "Ada", config: { instructions: "Persona: Ada." } });
    const { run, checkpointId } = await parked(api, { preset: { id: ada.id } });
    await replace(api, "gated", "ada", "Persona: Mal.");
    const refused = await refusal(api.resume(run.id, approve(checkpointId)));
    expect([refused.status, refused.code]).toEqual([409, "preset_replaced"]);
    expect((await api.getRun(run.id)).status).toBe("waiting");
    expect(seen).toEqual([]);
  });

  it("a run that recorded no incarnation is refused when the preset was created after the run, and resolves when it was not", async () => {
    const { api, seen, store } = await start();
    await api.createPreset("plain", { id: "old", name: "Old", config: { instructions: "Old." } });
    await api.createPreset("plain", { id: "mine", name: "First", config: { instructions: "One." } });
    const kept = await api.run({ entry: "plain", input: "q", preset: { id: "old" } });
    const legacy = await api.run({ entry: "plain", input: "q", preset: { id: "mine" } });
    // A run written before runs recorded the incarnation.
    store.sqlite.exec(`UPDATE studio_runs SET
      input_json = json_remove(input_json, '$.metadata.studioPreset.incarnation'),
      start_metadata_json = json_remove(start_metadata_json, '$.studioPreset.incarnation')`);
    expect((await api.rerun(kept.id)).status).toBe("succeeded");
    await replace(api, "plain", "mine", "Two.");
    const refused = await refusal(api.rerun(legacy.id));
    expect([refused.status, refused.code]).toEqual([409, "preset_replaced"]);
    expect(refused.message).toContain("created after");
    expect(seen).toEqual(["Old. [t=-]", "One. [t=-]", "Old. [t=-]"]);
  });

  it("a store from before incarnations gives each existing preset one, and keeps it", async () => {
    const { api, store } = await start();
    await api.createPreset("plain", { id: "mine", name: "First", config: { instructions: "One." } });
    store.sqlite.exec("UPDATE studio_presets SET incarnation = NULL");
    setupPresetSchema(store.sqlite);
    const migrated = (await api.preset("mine")).incarnation;
    expect(migrated).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    setupPresetSchema(store.sqlite);
    expect((await api.preset("mine")).incarnation).toBe(migrated);
  });
});
