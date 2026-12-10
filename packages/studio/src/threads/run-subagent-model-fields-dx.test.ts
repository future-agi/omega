import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, createOmega, defineTeam } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient, type StudioEntryRunRequest } from "@omega/studio-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const provider = scriptedModel({ id: "test-model", turns: ["This fixture should not send a model request."] });
const model = provider.id;
const cleanups: Array<() => Promise<void>> = [];
let api: StudioClient;

beforeAll(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-subagent-model-fields-dx-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "fixture.mjs"), "export {};\n");
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
    { id: "lead", kind: "agent", module: "./fixture.mjs", export: "lead" },
    { id: "duo", kind: "team", module: "./fixture.mjs", export: "duo" }
  ] }));
  const lead = agent({ id: "lead", name: "Lead", model, instructions: "Answer.", memory: false });
  const helper = agent({ id: "helper", name: "Helper", model, instructions: "Answer.", memory: false });
  const duo = defineTeam({ id: "duo", name: "Duo", agents: [lead, helper] });
  const app = createOmega({ providers: [provider], agents: [lead, helper], autoTracing: false });
  const { project } = await loadStudioProject(discoverStudioProject(dir), { importModule: async () => ({ lead, duo, app }) });
  for (const entry of project.entries) expect(entry.loadError).toBeUndefined();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => server.close());
  api = new StudioClient({ baseUrl: server.url, token: server.token });
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

describe("HTTP subagent model request refusals", () => {
  it.each([
    { label: "fixed without an id", entry: "lead", fields: { subagentModelPolicy: { mode: "fixed" } } },
    { label: "inherit with an id", entry: "lead", fields: { subagentModelPolicy: { mode: "inherit" }, subagentModelId: model } },
    { label: "an id with whitespace", entry: "lead", fields: { subagentModelId: "bad id" } },
    { label: "allowed-list without an id on a team", entry: "duo", fields: { subagentModelPolicy: { mode: "allowed-list", modelIds: [model] } } }
  ] as const)("returns 400 on subagentModelId for $label", async ({ entry, fields }) => {
    await expect(api.run({ entry, input: "hello", ...fields } as StudioEntryRunRequest))
      .rejects.toMatchObject({ status: 400, code: "subagent_model_invalid", details: { field: "subagentModelId" } });
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(provider.calls).toBe(0);
  });

  it("keeps the malformed subagent code and field inside a batch", async () => {
    await expect(api.runBatch([{ entry: "lead", input: "hello", subagentModelId: "bad id" }]))
      .rejects.toMatchObject({ status: 400, code: "subagent_model_invalid", details: {
        field: "subagentModelId", path: "$.runs[0].subagentModelId"
      } });
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(provider.calls).toBe(0);
  });

  it("counts extra allowed-list entries in the HTTP error message", async () => {
    const modelIds = Array.from({ length: 8 }, (_, index) => `m${index + 1}`);
    await expect(api.run({ entry: "lead", input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds }, subagentModelId: model }))
      .rejects.toMatchObject({ status: 422, code: "subagent_model_not_allowed", details: { field: "subagentModelId", model, allowedModelIds: modelIds },
        message: `Subagent model "${model}" is not in the allowed list: m1, m2, m3, m4, m5 and 3 more.` });
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(provider.calls).toBe(0);
  });

  it("returns 422 explaining that an omitted subagentModelId checks the parent's model", async () => {
    const modelIds = ["m1", "m2"];
    const denied = api.run({ entry: "lead", input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds } });
    await expect(denied).rejects.toMatchObject({
      status: 422, code: "subagent_model_not_allowed", details: { field: "subagentModelId", model, allowedModelIds: modelIds }
    });
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(provider.calls).toBe(0);
    await expect(denied).rejects.toMatchObject({
      message: `No subagentModelId was sent, so the parent's model "${model}" was checked and is not in subagentModelPolicy.modelIds (m1, m2). Send a listed subagentModelId or add the parent's model to the list.`
    });
  });
});
