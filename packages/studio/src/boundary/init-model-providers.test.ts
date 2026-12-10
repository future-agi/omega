// Exercise both production loaders, real entry kinds and run executor. Only the native provider factory and
// the protected loader's bootstrap plumbing are stand-ins; no worker bootstrap, vendor key or network is needed.
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PROJECT_CAPABILITIES_PROTOCOL, type ModelProvider, type OmegaRuntime } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { studioModelProvider } from "../keys/one-key.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { runStudioAttempt } from "../runs/executor.js";
import { createProtectedProjectLoader } from "./protected-project-loader.js";

const seam = vi.hoisted(() => ({
  importModule: vi.fn(async () => { throw new Error("Declared capabilities must not import companion code"); })
}));

vi.mock("../keys/one-key.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../keys/one-key.js")>(),
  studioModelProvider: vi.fn()
}));

// Keep this test about the worker's actual JSON selection/provider wiring, not bootstrap authority. The public
// loader's refusal helper stays real. No production capability, lifecycle or importer injection is added.
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "init-provider-test"
  }),
  protectedImportsFor: () => ({
    callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: seam.importModule
  })
}));

const MODEL = "openai:gpt-4o-mini";
const roots: string[] = [];
const generate = vi.fn<ModelProvider["generate"]>(async () => ({ content: "Hello from the configured provider" }));
const network = vi.fn(async () => { throw new Error("Network is forbidden in this regression"); });

beforeEach(() => {
  seam.importModule.mockClear();
  generate.mockClear();
  network.mockClear();
  vi.stubGlobal("fetch", network);
  vi.stubEnv("OMEGA_FI_TRACING", "off");
  vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
  vi.mocked(studioModelProvider).mockReset();
  vi.mocked(studioModelProvider).mockImplementation((model): ModelProvider => ({
    id: model, supports: ["text"], billing: "free", generate
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const capabilities = {
  protocol: PROJECT_CAPABILITIES_PROTOCOL,
  tools: [{ name: "search_docs", description: "Search documentation.", result: { scaffoldStatus: "stubbed" } }],
  skills: [{ name: "triage", version: "0.0.0", description: "Triage", instructions: "Plan first." }]
};

function agent(model: string) {
  return { id: "init-agent", name: "Init Agent", instructions: "Answer briefly.", model, tools: ["search_docs"], skills: ["triage"] };
}

function workflow(model: string) {
  return {
    id: "init-workflow", name: "Init Workflow", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "agent", kind: "agent", config: { agent: agent(model) } },
      { id: "final", kind: "output", config: { inputFrom: "agent" } }
    ],
    edges: [
      { id: "input-agent", source: "input", target: "agent", kind: "next" },
      { id: "agent-final", source: "agent", target: "final", kind: "next" }
    ]
  };
}

async function projectFiles(files: Record<string, unknown>): Promise<string> {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "studio-init-models-")));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

async function initProject(model: string): Promise<string> {
  return projectFiles({
    "omega.agent.json": agent(model), "omega.workflow.json": workflow(model), "omega.capabilities.json": capabilities,
    "tools.ts": "throw new Error('must keep declared stubs');", "skills.ts": "throw new Error('must keep declared skills');"
  });
}

for (const loader of ["public", "protected"] as const) {
  async function load(root: string) {
    const source = discoverStudioProject(root);
    return loader === "public"
      ? loadStudioProject(source, { env: {}, importModule: seam.importModule })
      : createProtectedProjectLoader({} as never).load({} as never, source, { beforeImport: async () => undefined });
  }

  describe(`${loader} loader: omega init native models`, () => {
    it.each(["workflow", "agent"])("runs the generated %s with its native provider and declared stubs", async (entryId) => {
      const { project } = await load(await initProject(MODEL));
      const entry = project.entries.find((item) => item.id === entryId)!;
      expect(entry.loadError).toBeUndefined();
      const fixture = entry.body!.fixture!;
      const result = await runStudioAttempt(fixture, { input: { input: "hello", sessionId: "init-native" }, onEvent: () => undefined });
      // RED at the base: both the workflow and agent chat fail before reaching the provider.
      expect(JSON.stringify(result)).not.toContain("No provider is registered");
      expect(result.status).toBe("succeeded");
      expect(generate).toHaveBeenCalled();
      expect(generate.mock.calls[0]![0].agent.model).toBe(MODEL);
      expect(vi.mocked(studioModelProvider).mock.calls.map(([model]) => model)).toEqual([MODEL, MODEL]);
      const runtime = (fixture.runnerOptions?.runtime ?? (fixture.app as unknown as { runtime: OmegaRuntime }).runtime)!;
      expect(runtime.providers.has(MODEL)).toBe(true);
      const stub = runtime.tools.get("search_docs")!;
      expect(stub.annotations?.metadata).toMatchObject({ projectCapabilityStub: true, preview: true, declaredIn: "./omega.capabilities.json" });
      expect(await stub.execute({ q: "hello" }, {} as never)).toMatchObject({
        status: "stubbed", evidence: { declaredIn: "./omega.capabilities.json", replaceBeforeProduction: true }
      });
      expect(runtime.skills.get("triage")).toBeDefined();
      expect(seam.importModule).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    });

    it("keeps echo-only agent chat and workflow execution without constructing a native provider", async () => {
      const { project } = await load(await initProject("echo"));
      for (const entry of project.entries) {
        expect(entry.loadError).toBeUndefined();
        const fixture = entry.body!.fixture!;
        const runtime = (fixture.runnerOptions?.runtime ?? (fixture.app as unknown as { runtime: OmegaRuntime }).runtime)!;
        expect(runtime.providers.has("echo")).toBe(true);
        expect(runtime.providers.has(MODEL)).toBe(false);
        const result = await runStudioAttempt(fixture, { input: { input: "hello", sessionId: "init-echo" }, onEvent: () => undefined });
        expect(result.status).toBe("succeeded");
      }
      expect(studioModelProvider).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    });

    it("retains the default echo registry when no model is declared", async () => {
      const root = await projectFiles({
        "omega.capabilities.json": capabilities,
        "omega.workflow.json": {
          id: "no-model", name: "No model", entryNodeIds: ["input"], outputNodeId: "final",
          nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
          edges: [{ id: "input-final", source: "input", target: "final", kind: "next" }]
        }
      });
      const { project } = await load(root);
      const entry = project.entries[0]!;
      expect(entry.loadError).toBeUndefined();
      const fixture = entry.body!.fixture!;
      const runtime = fixture.runnerOptions!.runtime!;
      expect(runtime.providers.has("echo")).toBe(true);
      expect(runtime.providers.has(MODEL)).toBe(false);
      expect((await runStudioAttempt(fixture, { input: { input: "hello" }, onEvent: () => undefined })).status).toBe("succeeded");
      expect(studioModelProvider).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    });
  });
}
