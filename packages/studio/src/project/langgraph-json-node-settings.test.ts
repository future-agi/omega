import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const GRAPH = { graphs: { agent: "./src/agent.ts:graph" } };

function project(config: unknown, files: Readonly<Record<string, string>> = { "src/agent.ts": "export const graph: object = {};\n" }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-node-settings-")));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify(config));
  return root;
}

function viaManifest(root: string) {
  const manifest = path.join(root, "omega.studio.json");
  writeFileSync(manifest, JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return discoverStudioProject(manifest);
}

describe("LangGraph.js project settings", () => {
  it("stages inline env values and declares only names on each bridge", () => {
    const env = { GRAPH_TEST_VALUE: "synthetic-inline-value", GRAPH_SECOND_VALUE: "synthetic-second-value" };
    const root = project({ graphs: { a: GRAPH.graphs.agent, b: GRAPH.graphs.agent }, env });
    for (const source of [discoverStudioProject(root), viaManifest(root)]) {
      expect(source.skippedConfigs).toBeUndefined();
      expect(source.langgraphEnv).toEqual(env);
      expect(source.bridges).toMatchObject([{ id: "a", env: Object.keys(env) }, { id: "b", env: Object.keys(env) }]);
      expect(JSON.stringify(source.bridges)).not.toContain(env.GRAPH_TEST_VALUE);
    }
  });

  it("stages a dotenv file with the same parser as the Python bridge", () => {
    const root = project({ ...GRAPH, env: ".env" });
    writeFileSync(path.join(root, ".env"), "export GRAPH_TEST_VALUE='synthetic-dotenv-value'\nGRAPH_SECOND_VALUE=${GRAPH_TEST_VALUE}-second\n");
    const source = discoverStudioProject(root);
    expect(source.langgraphEnv).toEqual({ GRAPH_TEST_VALUE: "synthetic-dotenv-value", GRAPH_SECOND_VALUE: "synthetic-dotenv-value-second" });
    expect(source.bridges).toMatchObject([{ id: "agent", env: ["GRAPH_TEST_VALUE", "GRAPH_SECOND_VALUE"] }]);
    expect(JSON.stringify(source.bridges)).not.toContain("synthetic-dotenv-value");
  });

  it("refuses a loader variable with the Python bridge diagnostic and a fix", () => {
    const env = { NODE_OPTIONS: "synthetic-rejected-value" };
    const node = project({ ...GRAPH, env });
    const python = project({ graphs: { agent: "./graph.py:graph" }, env });
    const message = "LangGraph inline env refuses NODE_OPTIONS; code-loading runtime variables are not supported by the automatic Python bridge.";
    const refusal = new Error(`langgraph.json was not loaded: ${message} Fix: remove the rejected variable from langgraph.json env.`);
    expect(() => discoverStudioProject(python)).toThrow(message);
    expect(() => discoverStudioProject(node)).toThrow(refusal);
    expect(() => viaManifest(node)).toThrow(refusal);
  });

  it("refuses a malformed inline env map with an actionable diagnostic", () => {
    const source = discoverStudioProject(project({ ...GRAPH, env: { "INVALID-NAME": "synthetic-rejected-value" } }));
    expect(source.bridges).toBeUndefined();
    expect(source.skippedConfigs).toEqual([{
      file: "langgraph.json",
      reason: "langgraph.json env must be a dotenv file name or a map of permitted names to strings.",
      fix: "set env to a regular dotenv file inside the project or to a map of valid variable names and string values."
    }]);
  });

  it("refuses a missing dotenv file with the Python bridge diagnostic and a fix", () => {
    const node = project({ ...GRAPH, env: ".env" });
    const python = project({ graphs: { agent: "./graph.py:graph" }, env: ".env" }, { "graph.py": "graph = {}\n" });
    const message = "langgraph.json env file .env does not exist.";
    expect(() => discoverStudioProject(python)).toThrow(message);
    expect(() => discoverStudioProject(node)).toThrow(`${message} Fix: point env at a valid dotenv file inside the project, or replace env with a map of valid names to strings.`);
  });

  it.each(["20", 20, "22", 22] as const)("accepts node_version %j as runtime metadata", (node_version) => {
    const source = discoverStudioProject(project({ ...GRAPH, node_version }));
    expect(source.skippedConfigs).toBeUndefined();
    expect(source.bridges).toMatchObject([{ id: "agent", env: [] }]);
  });

  it("refuses node_version 24 with the runtime version and a fix", () => {
    const root = project({ ...GRAPH, node_version: "24" });
    expect(discoverStudioProject(root).skippedConfigs).toEqual([{
      file: "langgraph.json",
      reason: "node_version 24 is not supported; the runtime image runs Node 22.",
      fix: "set node_version to 22 or remove it."
    }]);
    expect(() => viaManifest(root)).toThrow("node_version 24 is not supported; the runtime image runs Node 22. Fix: set node_version to 22 or remove it.");
  });

  it.each(["image_distro", "api_version"])("leaves a valid %s aside, since Omega builds no image from it", (key) => {
    const source = discoverStudioProject(project({ ...GRAPH, [key]: key === "image_distro" ? "wolfi" : "0.4" }));
    expect(source.skippedConfigs).toBeUndefined();
    expect(source.bridges).toMatchObject([{ id: "agent", env: [] }]);
  });

  it("refuses an image_distro langgraph-cli does not take, with the image build hint", () => {
    const source = discoverStudioProject(project({ ...GRAPH, image_distro: "alpine" }));
    expect(source.bridges).toBeUndefined();
    expect(source.skippedConfigs).toEqual([{
      file: "langgraph.json",
      reason: "Unsupported LangGraph execution setting: image_distro.",
      fix: "remove it; Omega builds the image itself."
    }]);
  });

  it("limits dotenv settings to the root config recognized by bundling", () => {
    const root = project(GRAPH, {
      "src/agent.ts": "export const graph: object = {};\n",
      "custom.json": JSON.stringify({ ...GRAPH, env: "private-vars" }),
      "private-vars": "GRAPH_TEST_VALUE=synthetic-private-value\n",
      "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./custom.json" }] })
    });
    expect(() => discoverStudioProject(root)).toThrow("Unsupported LangGraph execution setting: env.");
  });

  it("lets control-plane settings pass without reading a missing dotenv file", () => {
    const root = project({ ...GRAPH, env: ".env", node_version: "20", image_distro: "wolfi" });
    const source = discoverStudioProject(root, { acceptedLangGraphSettings: ["env", "node_version", "image_distro"] });
    expect(source.skippedConfigs).toBeUndefined();
    expect(source.langgraphEnv).toBeUndefined();
    expect(source.bridges).toMatchObject([{ id: "agent", env: [] }]);
  });

  it("selects the vendored LangGraph.js starter as it is", () => {
    const fixture = fileURLToPath(new URL("../../../bridge-runtime-node/fixtures/langgraph-js/new-langgraphjs-project/", import.meta.url));
    const config = JSON.parse(readFileSync(path.join(fixture, "langgraph.json"), "utf8"));
    expect(config.image_distro).toBe("wolfi");
    const root = project(config, { ".env": "GRAPH_TEST_VALUE=synthetic-starter-value\n" });
    cpSync(path.join(fixture, "src"), path.join(root, "src"), { recursive: true });
    cpSync(path.join(fixture, "package.json"), path.join(root, "package.json"));
    const source = discoverStudioProject(root);
    expect(source.skippedConfigs).toBeUndefined();
    expect(source.langgraphSelection).toMatchObject({ id: "agent", module: "./src/agent/graph.ts" });
    expect(source.bridges).toMatchObject([{ id: "agent", env: ["GRAPH_TEST_VALUE"] }]);
  });
});
