import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoaderForTest, LANGGRAPH_OPTIONAL_ENV, stopProtectedProjectBridges } from "./protected-project-loader.js";

vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    assertDrained: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "langgraph-node-env-test"
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("Expected the Node bridge to import the module"); } })
}));

afterEach(() => vi.unstubAllEnvs());

it.each([1, 2])("passes inline values and shell overrides to %i selected Node LangGraph children at import", async (count) => {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", undefined);
  vi.stubEnv("STUDIO_GRAPH_INLINE", undefined);
  vi.stubEnv("STUDIO_GRAPH_OVERRIDE", "synthetic-shell-value");
  vi.stubEnv("STUDIO_GRAPH_UNDECLARED", "synthetic-unlisted-value");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "studio-langgraph-node-env-")));
  const env = { STUDIO_GRAPH_INLINE: "synthetic-inline-value", STUDIO_GRAPH_OVERRIDE: "synthetic-placeholder" };
  const graphs = Object.fromEntries(Array.from({ length: count }, (_, i) => [`graph${i}`, `./graph${i}.mjs:graph`]));
  try {
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs, env }));
    for (const name of Object.keys(graphs)) {
      // The selected module records its import environment before the runtime looks up the export.
      // This isolates the handoff from LangGraph SDK installation and graph execution.
      await writeFile(path.join(root, `${name}.mjs`), `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(`${name}-env.json`)}, JSON.stringify({
          inline: process.env.STUDIO_GRAPH_INLINE,
          override: process.env.STUDIO_GRAPH_OVERRIDE,
          unrelated: process.env.STUDIO_GRAPH_UNDECLARED ?? null
        }));
      `);
    }
    const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
    const beforeImport = vi.fn(async (_values: readonly string[], _exact?: readonly string[]) => undefined);
    const { project } = await loader.load({} as never, discoverStudioProject(root), { beforeImport });
    expect(project.entries.map(({ id, loadError }) => [id, loadError?.code]))
      .toEqual(Object.keys(graphs).map((id) => [id, "export_not_found"]));
    const masked = expect.arrayContaining([...Object.values(env), "synthetic-shell-value"]);
    expect(beforeImport).toHaveBeenCalledWith(masked, masked);
    for (const name of Object.keys(graphs)) {
      expect(JSON.parse(await readFile(path.join(root, `${name}-env.json`), "utf8"))).toEqual({
        inline: env.STUDIO_GRAPH_INLINE, override: "synthetic-shell-value", unrelated: null
      });
    }
    expect(process.env["STUDIO_GRAPH_INLINE"]).toBeUndefined();
  } finally {
    await stopProtectedProjectBridges({} as never, {} as never);
    await rm(root, { recursive: true, force: true });
  }
});

it("hands a JavaScript graph the model keys a Python graph gets, with their addresses, and nothing else of the shell", async () => {
  const names = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "LANGSMITH_API_KEY", "LANGSMITH_TRACING", "SEARCH_API_KEY", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"];
  const seen = async (setUp: () => void, env?: Record<string, string>) => {
    vi.unstubAllEnvs();
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", undefined);
    vi.stubEnv("OMEGA_STUDIO_DEV_WORKER", "1");
    for (const name of names) vi.stubEnv(name, undefined);
    setUp();
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "studio-langgraph-node-model-key-")));
    try {
      await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.mjs:graph" }, ...(env === undefined ? {} : { env }) }));
      await writeFile(path.join(root, "graph.mjs"), `
        import { writeFileSync } from 'node:fs';
        writeFileSync("env.json", JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.filter((name) => name in process.env).map((name) => [name, process.env[name]]))));
      `);
      const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
      const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
      await loader.load({} as never, discoverStudioProject(root), { beforeImport });
      return { got: JSON.parse(await readFile(path.join(root, "env.json"), "utf8")) as Record<string, string>, masked: beforeImport.mock.calls.flatMap(([values]) => [...values]) };
    } finally {
      await stopProtectedProjectBridges({} as never, {} as never);
      await rm(root, { recursive: true, force: true });
    }
  };
  const shell = () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");
    vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.com/v1");
    vi.stubEnv("LANGSMITH_TRACING", "true");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    for (const other of ["SEARCH_API_KEY", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"]) vi.stubEnv(other, `synthetic-other-${other}`);
  };
  const plain = await seen(shell);
  expect(plain.got).toEqual({ OPENAI_API_KEY: "synthetic-openai-key", OPENAI_BASE_URL: "https://gateway.example.com/v1", LANGSMITH_TRACING: "true" });
  expect(plain.masked).toContain("synthetic-openai-key");
  expect(plain.masked, "a setting is no secret").not.toContain("true");
  // What langgraph.json names is as before: the shell's value first, else its own.
  expect((await seen(shell, { OPENAI_API_KEY: "", SEARCH_API_KEY: "" })).got).toMatchObject({ OPENAI_API_KEY: "synthetic-openai-key", SEARCH_API_KEY: "synthetic-other-SEARCH_API_KEY" });
  expect((await seen(() => undefined, { OPENAI_API_KEY: "synthetic-own-key" })).got).toEqual({ OPENAI_API_KEY: "synthetic-own-key" });
  expect((await seen(() => undefined)).got).toEqual({});
  // omega serve hands over none of the server's own by itself: langgraph.json names what a graph gets there.
  const server = () => { shell(); vi.stubEnv("OMEGA_STUDIO_DEV_WORKER", undefined); };
  expect((await seen(server)).got).toEqual({});
  expect((await seen(server, { OPENAI_API_KEY: "" })).got).toEqual({ OPENAI_API_KEY: "synthetic-openai-key" });
  // A server whose operator limits what a project gets hands over none of them by itself.
  expect((await seen(() => { shell(); vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", "SEARCH_API_KEY"); })).got).toEqual({});
}, 60_000);

it("names the same variables as the Python LangGraph adapter", async () => {
  const adapter = await readFile(new URL("../../../../sdks/python/omega_bridge/adapters/langgraph.py", import.meta.url), "utf8");
  const listed = /^OPTIONAL_ENV = \(([^)]*)\)/m.exec(adapter)![1]!;
  expect([...listed.matchAll(/"([A-Z_]+)"/g)].map(([, name]) => name)).toEqual([...LANGGRAPH_OPTIONAL_ENV]);
});
