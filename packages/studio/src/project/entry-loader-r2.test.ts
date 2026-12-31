// The "not an entry Studio knows" message for an agent that carries a model object instead of a model id.
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { agent, chatCompletionsModel, createOmega } from "@omega/core";
import { loadStudioProject } from "./entry-loader.js";
import { modelObjectHint } from "./entry-model-hint.js";
import { discoverStudioProject } from "./manifest.js";

const dirs: string[] = [];
const nodeRequire = createRequire(import.meta.url);
const importModule = async (url: string) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>;
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function load(source: string) {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-r2-")));
  dirs.push(dir);
  await writeFile(path.join(dir, "agent.mjs"), source, "utf8");
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ name: "demo", entries: [
    { id: "lead", kind: "agent", module: "./agent.mjs", export: "lead" }
  ] }), "utf8");
  const { project } = await loadStudioProject(discoverStudioProject(dir), { importModule });
  return project.entries[0]!.loadError!;
}

describe("the not-an-entry message", () => {
  it("the not-an-entry message names the provider registration", async () => {
    const error = await load(
      "export const lead = { id: 'lead', name: 'Lead', instructions: 'Lead.', tools: [], " +
      "model: { id: 'proxy', complete() {} } };\n"
    );
    expect(error.code).toBe("kind_mismatch");
    expect(error.message.startsWith('Entry "lead" is declared as an agent, but ./agent.mjs#lead is not an entry Studio knows.')).toBe(true);
    expect(error.message).toContain("createOmega({ providers: [");
    expect(error.message).toContain("model: <id>");
  });

  it("gives the same advice for what agent() returns", async () => {
    const error = await load("export const lead = { spec: { id: 'lead', name: 'Lead', instructions: 'Lead.', model: { id: 'proxy', generate() {} } }, tools: [] };\n");
    expect(error.code).toBe("kind_mismatch");
    expect(error.message).toContain("An agent refers to its model by id, not by a model object.");
    const provider = chatCompletionsModel({ id: "proxy", model: "proxy", baseUrl: "http://127.0.0.1:1/v1" });
    expect(modelObjectHint(agent({ name: "Lead", instructions: "Lead.", model: provider as never }))).toContain("createOmega({ providers: [");
    expect(modelObjectHint(agent({ name: "Lead", instructions: "Lead.", model: "proxy" }))).toBe("");
  });

  it("shows an example that works as it is copied", () => {
    const hint = modelObjectHint({ model: {} });
    const code = /for example (createOmega\(\{.*?\}\)\] \}\))/.exec(hint)![1]!;
    const app = new Function("createOmega", "chatCompletionsModel", "baseUrl", `return ${code};`)(createOmega, chatCompletionsModel, "http://127.0.0.1:1/v1") as ReturnType<typeof createOmega>;
    expect(app.providers.has(/set the agent's model: <id>, for example model: "([^"]+)"/.exec(hint)![1]!)).toBe(true);
  });

  it("says which kind to write when the export is of another one", async () => {
    const error = await load(
      "export const lead = { id: 'lead', name: 'Lead', entryNodeIds: ['a'], outputNodeId: 'b', nodes: [{ id: 'a', kind: 'input' }, { id: 'b', kind: 'output' }], edges: [{ id: 'e', source: 'a', target: 'b' }] };\n");
    expect(error).toEqual({ code: "kind_mismatch", message: 'Entry "lead" is declared as an agent, but ./agent.mjs#lead is a workflow.', hint: 'Write "kind": "workflow" for this entry in omega.studio.json.' });
  });

  it("leaves the message unchanged when the export has no model object", async () => {
    const error = await load("export const lead = { id: 'lead' };\n");
    expect(error.message).toBe('Entry "lead" is declared as an agent, but ./agent.mjs#lead is not an entry Studio knows.');
  });
});
