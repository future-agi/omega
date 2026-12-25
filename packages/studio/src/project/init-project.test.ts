// An `omega init` project served without omega.studio.json (the JSON fallback): its JSON entries load with the
// project's tools and skills (init-project.ts), so a workflow step runs the project's own tool and an agent step whose
// spec names tools and a skill is no longer blocked by its contract, and the agent entry can chat. The tools and
// skills modules are plain .mjs files shaped as `omega init` writes them (arrays of tools and of skill manifests); the
// agent's model is the built-in `echo` (deterministic, keyless).
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";

const cleanups: Array<() => Promise<void>> = [];
// The test runner rewrites `import()` in source it transforms, so the modules load with Node's own loader (require of
// ES modules), as project.test.ts does; the e2e covers the default `import()` in the worker.
const nodeRequire = createRequire(import.meta.url);
const importModule = async (url: string) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>;
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const AGENT = {
  id: "probe", name: "Probe", model: "echo", instructions: "Answer briefly.", tools: ["search_docs", "create_ticket"],
  skills: ["approval-aware-execution"]
};
const WORKFLOW = {
  id: "probe-workflow", name: "Probe workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "lookup", kind: "tool", config: { tool: "search_docs" } },
    { id: "agent", kind: "agent", config: { agent: AGENT } },
    { id: "final", kind: "output", config: { inputFrom: "agent" } }
  ],
  edges: [
    { id: "input-lookup", source: "input", target: "lookup", kind: "next" },
    { id: "lookup-agent", source: "lookup", target: "agent", kind: "next" },
    { id: "agent-final", source: "agent", target: "final", kind: "next" }
  ]
};
const TOOLS = `export const scaffoldTools = [
  { name: "search_docs", description: "Search reviewed documentation.", inputSchema: { type: "object", additionalProperties: true },
    annotations: { readOnly: true }, async execute(input) { return { tool: "search_docs", found: ["refunds.md"], input }; } },
  { name: "create_ticket", description: "Create a ticket.", inputSchema: { type: "object", additionalProperties: true },
    annotations: { readOnly: false }, async execute() { return { tool: "create_ticket", ticket: "T-1" }; } }
];
`;
const SKILLS = `export const scaffoldSkills = [
  { name: "approval-aware-execution", version: "0.0.0-omega-init", description: "Generated skill.", instructions: "Plan before acting." }
];
`;

async function initProject(files: Readonly<Record<string, string>>): Promise<string> {
  // The real path: the loader names files relative to the project, and macOS's tmpdir is a symlink.
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-init-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content, "utf8");
  return dir;
}

async function serve(dir: string) {
  const { project } = await loadStudioProject(discoverStudioProject(dir), { importModule });
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { project, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

describe("an omega init project without omega.studio.json (JSON fallback; echo model, deterministic)", () => {
  it("its workflow runs the project's own tool and its agent step is not blocked; the agent entry can chat", async () => {
    const dir = await initProject({
      "omega.workflow.json": JSON.stringify(WORKFLOW), "omega.agent.json": JSON.stringify(AGENT), "tools.mjs": TOOLS, "skills.mjs": SKILLS
    });
    const { client } = await serve(dir);
    const entries = (await client.entries()).entries;
    expect(entries.map((entry) => [entry.id, entry.status, entry.runnable])).toEqual([["workflow", "ready", true], ["agent", "ready", true]]);
    const run = await client.run({ entry: "workflow", input: "where is my refund?" });
    expect(run.status).toBe("succeeded");
    const lookup = run.steps.find((step) => step.nodeId === "lookup");
    expect(lookup?.status).toBe("succeeded");
    expect(lookup?.output).toMatchObject({ name: "search_docs", ok: true, content: { tool: "search_docs", found: ["refunds.md"] } });
    expect(run.steps.find((step) => step.nodeId === "agent")?.status).toBe("succeeded");
    const info = await client.info();
    expect(info.capabilities).toContain("chat");
  });

  it("before: without tools and skills modules the agent step is blocked by its contract, as Studio showed it (the screenshot's error)", async () => {
    const dir = await initProject({ "omega.workflow.json": JSON.stringify(WORKFLOW) });
    const { client } = await serve(dir);
    const run = await client.run({ entry: "workflow", input: "where is my refund?" });
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run.steps.find((step) => step.nodeId === "lookup"))).toContain("search_docs");
  });

  it("a tools module that fails to load is each JSON entry's load error, naming the module", async () => {
    const dir = await initProject({ "omega.workflow.json": JSON.stringify(WORKFLOW), "tools.mjs": "throw new Error('tools broke');\n" });
    const { project } = await serve(dir);
    const entry = project.entries.find((item) => item.id === "workflow");
    expect(entry?.body).toBeUndefined();
    expect(entry?.loadError?.message).toMatch(/^Entry "workflow": importing \.\/tools\.mjs failed: Error/);
    expect(entry?.loadError?.hint).toContain("run `node ./tools.mjs`");
  });
});
