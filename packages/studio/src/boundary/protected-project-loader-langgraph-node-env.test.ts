import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoaderForTest, stopProtectedProjectBridges } from "./protected-project-loader.js";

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

it("asks for the value alone when langgraph.json has the name already", async () => {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", undefined);
  vi.stubEnv("SEARCH_API_KEY", undefined);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "studio-langgraph-node-listed-")));
  try {
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.mjs:graph" }, env: { SEARCH_API_KEY: "" } }));
    await writeFile(path.join(root, "graph.mjs"), "if (!process.env.SEARCH_API_KEY) throw new Error('SEARCH_API_KEY is missing');\n");
    const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
    const { project } = await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
    expect(project.entries.map(({ loadError }) => loadError?.hint)).toEqual(["graph.mjs line 1 needs SEARCH_API_KEY: set it in the shell where you start omega, and start omega again."]);
  } finally {
    await stopProtectedProjectBridges({} as never, {} as never);
    await rm(root, { recursive: true, force: true });
  }
});

it("names the place in langgraph.json for a key that a JavaScript graph lacks, a model's key too", async () => {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", undefined);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "studio-langgraph-node-key-")));
  try {
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.mjs:graph" } }));
    await writeFile(path.join(root, "graph.mjs"), "if (!process.env.OPENAI_API_KEY) throw new Error('The OPENAI_API_KEY environment variable is missing');\n");
    const place = 'add "OPENAI_API_KEY": "" to "env" in langgraph.json, or the line OPENAI_API_KEY= to the file that "env" names';
    for (const [value, hint] of [
      [undefined, `graph.mjs line 1 needs OPENAI_API_KEY: set it in the shell where you start omega, ${place}, and start omega again.`],
      ["synthetic model key", `graph.mjs line 1 needs OPENAI_API_KEY: it is set in your shell, but a JavaScript graph gets only the names that langgraph.json gives it; ${place}, and save.`]
    ] as const) {
      vi.stubEnv("OPENAI_API_KEY", value);
      const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
      const { project } = await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
      expect(project.entries.map(({ id, loadError }) => [id, loadError])).toEqual([["agent", { code: "module_failed", message: "Error (graph.mjs:1)", hint }]]);
      expect(JSON.stringify(project.entries)).not.toContain("synthetic model key");
    }
  } finally {
    await stopProtectedProjectBridges({} as never, {} as never);
    await rm(root, { recursive: true, force: true });
  }
});
