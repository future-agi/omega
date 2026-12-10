// The "not an entry Studio knows" message for an agent that carries a model object instead of a model id.
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "./entry-loader.js";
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
    expect(error.message.startsWith('Entry "lead" is declared as a agent, but ./agent.mjs#lead is not an entry Studio knows.')).toBe(true);
    expect(error.message).toContain("createOmega({ providers: [");
    expect(error.message).toContain("model: <id>");
  });

  it("leaves the message unchanged when the export has no model object", async () => {
    const error = await load("export const lead = { id: 'lead' };\n");
    expect(error.message).toBe('Entry "lead" is declared as a agent, but ./agent.mjs#lead is not an entry Studio knows.');
  });
});
