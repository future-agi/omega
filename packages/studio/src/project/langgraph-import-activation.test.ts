// Metadata/eligibility only. No SDK or bridge process is mocked into an execution claim.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
const sentinel = "synthetic-row13-setting-value";
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(config: Record<string, unknown> = {}, configPath = "langgraph.json", modulePath = "agent.mjs") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-import-metadata-")));
  roots.push(root);
  const configFile = path.join(root, configPath);
  const moduleFile = path.join(root, modulePath);
  mkdirSync(path.dirname(configFile), { recursive: true });
  mkdirSync(path.dirname(moduleFile), { recursive: true });
  writeFileSync(moduleFile, `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./executed', import.meta.url), 'unexpected');
throw new Error('metadata must not import');\n`);
  writeFileSync(configFile, JSON.stringify({ graphs: { publicAlias: "./agent.mjs:selected" }, ...config }));
  const manifest = { entries: [], foreignSources: [{ format: "langgraph", path: `./${configPath}` }] };
  const manifestFile = path.join(root, "omega.studio.json");
  writeFileSync(manifestFile, JSON.stringify(manifest));
  return { root, configFile, moduleFile, manifestFile, manifest };
}
function refusal(root: string): string {
  let error: unknown;
  try { discoverStudioProject(root); } catch (caught) { error = caught; }
  expect(error, "execution eligibility must report a reason, not silently return an empty project").toBeInstanceOf(Error);
  return (error as Error).message;
}
function untouched(fixture: ReturnType<typeof project>) {
  expect(existsSync(path.join(path.dirname(fixture.moduleFile), "executed"))).toBe(false);
  expect(JSON.parse(readFileSync(fixture.manifestFile, "utf8"))).toEqual(fixture.manifest);
}

describe("langgraph.json http on the Node path", () => {
  it("accepts an http section with cors, configurable_headers and a disable toggle", () => {
    const f = project({ http: { cors: { allow_origins: ["https://app.example"] }, configurable_headers: { includes: ["x-user-*"] }, disable_threads: true } });
    expect(() => discoverStudioProject(f.root)).not.toThrow();
    untouched(f);
  });
  it.each(["mount_prefix", "middleware_order", "enable_custom_route_auth", "logging_headers"])("refuses http.%s by name", (key) => {
    const f = project({ http: { [key]: sentinel } });
    const message = refusal(f.root);
    expect(message).toContain(`http.${key}`);
    expect(message).toContain("not supported by omega serve yet");
    expect(message).not.toContain(sentinel);
  });
  it("refuses a Node http.app by name without echoing its value", () => {
    const message = refusal(project({ http: { app: sentinel } }).root);
    expect(message).toContain("http");
    expect(message).not.toContain(sentinel);
  });
  it("refuses an unknown http key by name without echoing its value", () => {
    const message = refusal(project({ http: { surprise: sentinel } }).root);
    expect(message).toContain("http.surprise");
    expect(message).not.toContain(sentinel);
  });
});

describe("imported single LangGraph selection metadata", () => {
  it("R13-M01 imported manifest selects a trusted installed Node bridge without importing", () => {
    const f = project();
    const before = readFileSync(f.manifestFile, "utf8");
    writeFileSync(path.join(f.root, "omega.agent.json"), "{}");
    const shadow = path.join(f.root, "node_modules/@omega/studio-adapter-bridge/dist/node_runtime");
    mkdirSync(shadow, { recursive: true });
    writeFileSync(path.join(shadow, "runtime.mjs"), "throw Error('project runtime must not load');");
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("metadata network forbidden"));
    const source = discoverStudioProject(f.root);
    expect(source).toMatchObject({ root: f.root, source: "manifest", declarations: [] });
    expect(source.bridges).toHaveLength(1);
    const bridge = source.bridges![0]!;
    expect(bridge.argv).toHaveLength(6);
    expect(bridge.argv[0]).toBe("node");
    expect(bridge.argv[1]).toMatch(/[/\\]studio-adapter-bridge[/\\]dist[/\\]node_runtime[/\\]runtime\.mjs$/);
    expect(path.isAbsolute(bridge.argv[1]!)).toBe(true);
    expect(realpathSync(bridge.argv[1]!)).toBe(bridge.argv[1]);
    expect(path.relative(f.root, bridge.argv[1]!)).toMatch(/^\.\./);
    expect(bridge.argv.slice(2)).toEqual(["--langgraph", "publicAlias", "./agent.mjs", "selected"]);
    expect(bridge).toMatchObject({ cwd: f.root, env: [] });
    expect(source).toHaveProperty("langgraphSelection", {
      config: "./langgraph.json", module: "./agent.mjs", export: "selected", id: "publicAlias"
    });
    expect(readFileSync(f.manifestFile, "utf8")).toBe(before);
    expect(network).not.toHaveBeenCalled();
    untouched(f);
  });

  it("R13-M02 nested config rebases its selected module to the manifest root", () => {
    const f = project({}, "graphs/langgraph.json", "graphs/agent.mjs");
    const source = discoverStudioProject(f.manifestFile);
    expect(source.bridges).toHaveLength(1);
    expect(source.bridges![0]!.argv.slice(2)).toEqual(["--langgraph", "publicAlias", "./graphs/agent.mjs", "selected"]);
    expect(source).toHaveProperty("langgraphSelection", {
      config: "./graphs/langgraph.json", module: "./graphs/agent.mjs", export: "selected", id: "publicAlias"
    });
    untouched(f);
  });

  it("R13-M03 root dependencies dot and schema retain explicit JS selection", () => {
    const f = project({ graphs: { publicAlias: "./agent.js:selected" }, dependencies: ["."], $schema: "https://example.invalid/langgraph.schema.json" }, "langgraph.json", "agent.js");
    expect(discoverStudioProject(f.root).bridges?.[0]?.argv.slice(2)).toEqual(["--langgraph", "publicAlias", "./agent.js", "selected"]);
    untouched(f);
  });

  it.each([
    ["dotenv path", { env: "runtime.env" }, { SYNTHETIC_LANGGRAPH_SETTING: sentinel }],
    ["inline env", { env: { SYNTHETIC_LANGGRAPH_SETTING: sentinel } }, { SYNTHETIC_LANGGRAPH_SETTING: sentinel }],
    ["Node 20", { node_version: "20" }, undefined],
    ["Node 22", { node_version: "22" }, undefined]
  ] as const)("accepts root execution settings without importing the module: %s", (_name, config, env) => {
    const f = project(config);
    if ("env" in config && config.env === "runtime.env") writeFileSync(path.join(f.root, config.env), `SYNTHETIC_LANGGRAPH_SETTING=${sentinel}\n`);
    const source = discoverStudioProject(f.root);
    expect(source.bridges).toMatchObject([{ id: "publicAlias", env: Object.keys(env ?? {}) }]);
    expect(source.langgraphEnv).toEqual(env);
    expect(JSON.stringify(source.bridges)).not.toContain(sentinel);
    untouched(f);
  });

  const settings: Array<[string, string, unknown]> = [
    ["R13-M08", "api_version", sentinel],
    ["R13-M09", "image_distro", sentinel],
    ["R13-M10", "auth", { path: sentinel }],
    ["R13-M11", "store", { value: sentinel }],
    ["R13-M12", "http", { mount_prefix: sentinel }],
    ["R13-M12b", "http", { app: sentinel }],
    ["R13-M13", "webhooks", { url: sentinel }],
    ["R13-M14", "ttl", { value: sentinel }],
    ["R13-M15", "checkpointer", { value: sentinel }]
  ];
  for (const [id, key, value] of settings) {
    it(`${id} refuses execution setting ${key} before import without values`, () => {
      const f = project({ [key]: value });
      const message = refusal(f.root);
      expect(message).toContain(key);
      expect(message).toMatch(/unsupported|not support|does not apply|not applied|cannot execute|not executable/i);
      expect(message).not.toContain(sentinel);
      expect(message).not.toMatch(/EISDIR|illegal operation on a directory/i);
      untouched(f);
    });
  }

  it("R13-M16 opens every configured graph as its own entry instead of selecting the first", () => {
    const f = project({ graphs: { publicAlias: "./agent.mjs:selected", other: "./agent.mjs:default" } });
    const source = discoverStudioProject(f.root);
    expect((source.bridges ?? []).map((bridge) => bridge.id)).toEqual(["publicAlias", "other"]);
    untouched(f);
  });
  it("R13-M17 refuses implicit default export for execution", () => {
    const f = project({ graphs: { publicAlias: "./agent.mjs" } });
    expect(refusal(f.root)).toMatch(/explicit|export/i);
    untouched(f);
  });
  it("R13-M18 refuses nested dependencies dot rather than inventing an install root", () => {
    const f = project({ dependencies: ["."] }, "graphs/langgraph.json", "graphs/agent.mjs");
    expect(refusal(f.root)).toMatch(/dependencies|root/i);
    untouched(f);
  });
  it("R13-M19 refuses a CommonJS module as imported execution eligibility", () => {
    const f = project({ graphs: { publicAlias: "./agent.cjs:selected" } }, "langgraph.json", "agent.cjs");
    expect(refusal(f.root)).toMatch(/file type Omega can run/i);
    untouched(f);
  });
  it("R13-M20 refuses multiple foreign pointers instead of partially activating", () => {
    const f = project();
    writeFileSync(path.join(f.root, "second.json"), readFileSync(f.configFile));
    writeFileSync(f.manifestFile, JSON.stringify({ entries: [], foreignSources: [
      ...f.manifest.foreignSources, { format: "langgraph", path: "./second.json" }
    ] }));
    expect(refusal(f.root)).toMatch(/one|single|multiple/i);
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });

  it("R13-CM01 metadata reader still accepts env and node settings without execution", () => {
    const f = project({ env: { SYNTHETIC_ROW13: sentinel }, node_version: "20", image_distro: sentinel });
    const read = readForeignSources(f.configFile);
    expect(read.graphs).toMatchObject([{ id: "publicAlias", language: "node", module: "./agent.mjs", export: "selected" }]);
    expect(JSON.stringify(read)).not.toContain(sentinel);
    untouched(f);
  });
  it("R13-CM02 explicit native entries take precedence over foreign execution", () => {
    const f = project({ env: { SYNTHETIC_ROW13: sentinel } });
    writeFileSync(f.manifestFile, JSON.stringify({ ...f.manifest, entries: [{ id: "native", kind: "workflow", module: "./agent.mjs", export: "workflow" }] }));
    const source = discoverStudioProject(f.root);
    expect(source.declarations).toMatchObject([{ id: "native", type: "module" }]);
    expect(source.bridges ?? []).toEqual([]);
  });
  it("R13-CM03 explicit bridge takes precedence over foreign execution", () => {
    const f = project({ env: { SYNTHETIC_ROW13: sentinel } });
    writeFileSync(f.manifestFile, JSON.stringify({ ...f.manifest, bridge: { command: ["node", "explicit.mjs"] } }));
    expect(discoverStudioProject(f.root).bridges).toMatchObject([{ argv: ["node", "explicit.mjs"], module: "./omega.studio.json#bridge" }]);
  });
  it("R13-CM04 an unrelated explicit empty manifest stays empty", () => {
    const f = project();
    writeFileSync(f.manifestFile, JSON.stringify({ entries: [] }));
    expect(discoverStudioProject(f.root).bridges ?? []).toEqual([]);
  });
  it("R13-CM05 direct Python config selects its graph through Python discovery without importing", () => {
    const f = project({ graphs: { publicAlias: "./agent.py:graph" } }, "langgraph.json", "agent.py");
    rmSync(f.manifestFile);
    expect(readForeignSources(f.configFile).graphs).toMatchObject([{ language: "python" }]);
    const source = discoverStudioProject(f.root);
    expect(source.bridges).toMatchObject([{ id: "publicAlias", module: "omega:python-discovery" }]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./agent.py", export: "graph", id: "publicAlias" });
    expect(existsSync(path.join(f.root, "executed"))).toBe(false);
  });
});
