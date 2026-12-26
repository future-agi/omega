// A root langgraph.json that omega dev and omega serve cannot run still opens as an empty project, as before, but the
// project now records why, with one fixed fix hint, so every surface can say it instead of "0 entries".
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(config: unknown, files: readonly string[] = ["agent.mjs"]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-refusal-")));
  roots.push(root);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "export const graph = {};\n");
  }
  writeFileSync(path.join(root, "langgraph.json"), typeof config === "string" ? config : JSON.stringify(config));
  return root;
}

const GRAPH = { graphs: { agent: "./agent.mjs:graph" } };
const SETTINGS_FIX = "remove it; Omega builds the image itself";

const REFUSED: ReadonlyArray<readonly [string, unknown, readonly string[], string, string]> = [
  ["an invalid env map", { ...GRAPH, env: { FOO: ["do-not-echo-this-value"] } }, ["agent.mjs"],
    "langgraph.json env must be a dotenv file name or a map of permitted names to strings.",
    "set env to a regular dotenv file inside the project or to a map of valid variable names and string values"],
  ["an unsupported node_version", { ...GRAPH, node_version: "24" }, ["agent.mjs"],
    "node_version 24 is not supported; the runtime image runs Node 22.", "set node_version to 22 or remove it"],
  ["dockerfile_lines", { ...GRAPH, dockerfile_lines: ["RUN echo do-not-echo-this-line"] }, ["agent.mjs"],
    "Unsupported LangGraph execution setting: dockerfile_lines.", SETTINGS_FIX],
  ["an api_version langgraph-cli does not take", { ...GRAPH, api_version: "do-not-echo-this-version" }, ["agent.mjs"],
    "Unsupported LangGraph execution setting: api_version.", SETTINGS_FIX],
  ["an image_distro langgraph-cli does not take", { ...GRAPH, image_distro: "do-not-echo-this-image" }, ["agent.mjs"],
    "Unsupported LangGraph execution setting: image_distro.", SETTINGS_FIX],
  ["a .cjs module", { graphs: { agent: "./agent.cjs:graph" } }, ["agent.cjs"],
    "./agent.cjs is not a file type Omega can run for LangGraph execution.", "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file"],
  ["no export", { graphs: { agent: "./agent.mjs" } }, ["agent.mjs"],
    "LangGraph execution requires an explicit public export.", "name the export: ./agent.mjs:graph"],
  ["empty dependencies", { ...GRAPH, dependencies: [] }, ["agent.mjs"],
    "Unsupported LangGraph dependencies; only [\".\"] at the project root is supported.", "use [\".\"]"]
];

describe("a langgraph.json that cannot run", () => {
  it.each(REFUSED)("is skipped and says why and how to fix it: %s", (_name, config, files, reason, fix) => {
    const source = discoverStudioProject(project(config, files));
    expect(source.declarations).toEqual([]);
    expect(source.bridges, "nothing runs: the project still opens empty, as before").toBeUndefined();
    expect(source.skippedConfigs).toEqual([{ file: "langgraph.json", reason, fix: `${fix}.` }]);
  });

  it("does not echo env values or Dockerfile lines", () => {
    for (const [, config, files] of REFUSED) {
      const source = discoverStudioProject(project(config, files));
      expect(JSON.stringify(source.skippedConfigs)).not.toMatch(/do-not-echo|\/tmp|omega-langgraph-refusal/);
    }
  });

  it("names an unknown top-level key by its name only", () => {
    const source = discoverStudioProject(project({ ...GRAPH, store: { index: { embed: "do-not-echo-this-value" } } }));
    expect(source.skippedConfigs).toEqual([expect.objectContaining({ file: "langgraph.json", reason: "Unsupported LangGraph execution setting: store." })]);
    expect(source.skippedConfigs![0]!.fix).toMatch(/^remove it/);
  });

  it("does not echo a key name that is not a plain name", () => {
    const source = discoverStudioProject(project({ ...GRAPH, "bad\u001b[31mkey": 1 }));
    expect(source.skippedConfigs).toHaveLength(1);
    expect(JSON.stringify(source.skippedConfigs)).not.toContain("\\u001b");
  });
});

describe("a Python graph that cannot run as it is written", () => {
  const good = "./agent.py:graph";
  it.each([
    ["no export", "tutor", "./agent.py", /^Graph tutor: it does not name a graph of its file\.$/, "./agent.py:graph"],
    ["an export with an underscore", "tutor", "./agent.py:_graph", /^Graph tutor: it does not name a graph of its file\.$/, "underscore"],
    ["a path out of the project", "tutor", "../agent.py:graph", /^Graph tutor: its path does not name a Python file of this project\.$/, "./agents/tutor.py:graph"],
    ["an absolute path", "tutor", "/srv/agent.py:graph", /^Graph tutor: its path does not name/, "from the folder of langgraph.json"],
    ["a step back inside the path", "tutor", "./a/../agent.py:graph", /^Graph tutor: its path does not name/, "./agents/tutor.py:graph"],
    ["a name with a space", "my tutor", good, /^Graph with an unusual name: its name is not one Omega can use\.$/, "letters, digits"],
    ["a setting beside the path", "tutor", { path: good, secret: "do-not-echo-this-value" }, /^Graph tutor: it has more than a path and a description\.$/, "keep only path and description"]
  ] as const)("is named with the reason: %s", (_name, id, spec, reason, fix) => {
    const source = discoverStudioProject(project({ graphs: { good, [id]: spec } }, ["agent.py"]));
    expect(source.bridges).toBeUndefined();
    expect(source.skippedConfigs).toHaveLength(1);
    expect(source.skippedConfigs![0]!.reason).toMatch(reason);
    expect(source.skippedConfigs![0]!.fix).toContain(fix);
    expect(JSON.stringify(source.skippedConfigs)).not.toMatch(/do-not-echo|\/tmp|\/srv/);
  });
});

describe("a langgraph.json that runs", () => {
  it.each([
    ["one built graph", GRAPH],
    ["the image keys every new LangGraph project has", { ...GRAPH, api_version: "0.2", image_distro: "wolfi" }],
    ["an inline env map", { ...GRAPH, env: { FOO: "inline-value" } }],
    ["a supported node_version", { ...GRAPH, node_version: "22" }],
    ["dependencies of the project root", { ...GRAPH, dependencies: ["."] }],
    ["a graph given as an object", { graphs: { agent: { path: "./agent.mjs:graph" } } }]
  ])("records nothing: %s", (_name, config) => {
    const source = discoverStudioProject(project(config));
    expect(source.bridges).toHaveLength(1);
    expect(source.skippedConfigs).toBeUndefined();
  });

  it("records nothing for a project with no langgraph.json", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-refusal-")));
    roots.push(root);
    expect(discoverStudioProject(root).skippedConfigs).toBeUndefined();
  });
});
