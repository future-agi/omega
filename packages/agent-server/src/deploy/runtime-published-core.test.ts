// A core-only project (`omega init` from a release: its one dependency is the published core name) deployed on a
// runtime staged from an Omega checkout. The deploy installs nothing for it (install-plan.ts), so its tools.ts imports
// of the published name resolve through the runtime's node_modules, as in the image: the bundle lands in
// /srv/omega/app and the runtime's packages sit in /srv/omega/node_modules. Here a temporary directory stands in for
// /srv/omega, its @omega/core is the checkout's built core, and the project loads in `omega serve`'s protected worker
// and in the public Studio loader.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject, loadStudioProject, startStudioServer, StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol";
import { bundleProject } from "./bundle.js";
import { planInstall, PUBLISHED_CORE_PACKAGES } from "./deps/install-plan.js";
import { readPackageManifest } from "./deps/package-manifest.js";
import { checkDeployProject } from "./project-check.js";
import { linkOmegaPackages } from "./runtime-image.js";
import { startAgentServer } from "../serve/agent-server.js";
import { mintServeToken } from "../serve/token.js";

const CORE_DIR = realpathSync(fileURLToPath(new URL("../../../core", import.meta.url)));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
// The test runner rewrites `import()` in source it transforms; require of an ES module uses Node's own resolution.
const nodeRequire = createRequire(import.meta.url);
const importModule = async (url: string) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>;

/** A staged checkout runtime (`pnpm deploy --legacy` shape) whose store's @omega/core is the checkout's core. */
async function stagedRuntime(): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-published-core-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, "omega");
  const scoped = path.join(runtime, "node_modules", ".pnpm", "@omega+core@file+packages+core", "node_modules", "@omega");
  mkdirSync(scoped, { recursive: true });
  symlinkSync(CORE_DIR, path.join(scoped, "core"), "dir");
  writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1" }));
  return runtime;
}

const AGENT = { id: "probe", name: "Probe", model: "echo", instructions: "Answer briefly.", tools: ["search_docs"] };
const WORKFLOW = {
  id: "probe-workflow", name: "Probe workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "lookup", kind: "tool", config: { tool: "search_docs" } },
    { id: "final", kind: "output", config: { inputFrom: "lookup" } }
  ],
  edges: [
    { id: "input-lookup", source: "input", target: "lookup", kind: "next" },
    { id: "lookup-final", source: "lookup", target: "final", kind: "next" }
  ]
};
/** tools.ts as `omega init` writes it from a release: `tool` and `jsonObjectSchema` from the published core name. */
const toolsSource = (core: string) => `import { jsonObjectSchema, tool, type JsonObject } from ${JSON.stringify(core)};
import * as runtimeCore from "@omega/core";

const input = jsonObjectSchema({}, { additionalProperties: true, description: "Probe input." });

export const scaffoldTools = [
  tool({
    name: "search_docs",
    description: "Search reviewed documentation.",
    inputSchema: input,
    annotations: { readOnly: true },
    async execute(args: JsonObject) {
      return { tool: "search_docs", found: ["refunds.md"], core: ${JSON.stringify(core)}, sameCore: tool === runtimeCore.tool, args };
    }
  })
];
`;

/** The core-only project, bundled as a deploy bundles it, and unpacked where the image unpacks it. */
async function deployedProject(runtime: string, core: string): Promise<string> {
  const source = path.join(path.dirname(runtime), "project");
  mkdirSync(source);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "core-only", private: true, type: "module", dependencies: { [core]: "^1.0.0" } }),
    "omega.agent.json": JSON.stringify(AGENT),
    "omega.workflow.json": JSON.stringify(WORKFLOW),
    "tools.ts": toolsSource(core)
  };
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(source, name), text);
  const checked = checkDeployProject(source);
  expect(checked).toMatchObject({ source: "init", thirdPartyDependencies: [core], stages: [] });
  expect(planInstall(source, readPackageManifest(source).manifest)).toBeUndefined();
  const bundle = bundleProject(source);
  expect(bundle.files.map((file) => file.path)).toContain("tools.ts");
  const app = path.join(runtime, "app");
  mkdirSync(app);
  const archive = path.join(path.dirname(runtime), "project.tar.gz");
  writeFileSync(archive, bundle.archive);
  execFileSync("tar", ["-xzf", archive, "-C", app]);
  return app;
}

/** The workflow through `omega serve`'s agent server: its protected Studio worker imports the project. */
async function serveTool(app: string) {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: app, port: 0, token, storePath: path.join(path.dirname(app), "serve.sqlite"), studio: false
  });
  cleanups.push(() => handle.close());
  return new StudioClient({ baseUrl: handle.url, token }).run({ entry: "workflow", input: "where is my refund?" });
}

async function runTool(app: string) {
  const { project } = await loadStudioProject(discoverStudioProject(app), { importModule });
  const devStore = await StudioDevStore.open({ location: path.join(path.dirname(app), "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  return client.run({ entry: "workflow", input: "where is my refund?" });
}

describe("a core-only project importing the published core name, on a runtime staged from a checkout", () => {
  it.each([...PUBLISHED_CORE_PACKAGES].sort())("deploys with nothing installed and its tool runs on the runtime's core (%s)", async (core) => {
    const runtime = await stagedRuntime();
    linkOmegaPackages(runtime);
    const app = await deployedProject(runtime, core);
    for (const run of [await serveTool(app), await runTool(app)]) {
      expect(run.status).toBe("succeeded");
      const lookup = run.steps.find((step) => step.nodeId === "lookup");
      expect(lookup?.status).toBe("succeeded");
      expect(lookup?.output).toMatchObject({ name: "search_docs", ok: true, content: { tool: "search_docs", found: ["refunds.md"], core, sameCore: true } });
    }
  });

  it("links each published name relatively to @omega/core, so a copied runtime resolves inside itself", async () => {
    const runtime = await stagedRuntime();
    expect(linkOmegaPackages(runtime)).toEqual(["@omega/core", ...[...PUBLISHED_CORE_PACKAGES].sort()]);
    for (const name of PUBLISHED_CORE_PACKAGES) {
      const link = path.join(runtime, "node_modules", ...name.split("/"));
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(path.join("..", "@omega", "core"));
      expect(realpathSync(link)).toBe(CORE_DIR);
    }
    expect(linkOmegaPackages(runtime)).toEqual([]);
  });

  it("leaves a published name the staged runtime already holds, and links none without @omega/core", async () => {
    const runtime = await stagedRuntime();
    const own = path.join(runtime, "node_modules", "@future-agi", "omega-core");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "@future-agi/omega-core", version: "1.0.0" }));
    expect(linkOmegaPackages(runtime)).toEqual(["@omega/core", "@futureagi/omega-core"]);
    expect(lstatSync(own).isDirectory()).toBe(true);

    const bare = path.join(path.dirname(runtime), "bare");
    mkdirSync(path.join(bare, "node_modules", ".pnpm"), { recursive: true });
    expect(linkOmegaPackages(bare)).toEqual([]);
    expect(() => lstatSync(path.join(bare, "node_modules", "@futureagi"))).toThrow();
  });
});
