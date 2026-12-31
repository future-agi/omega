// Project registries precede Core's default factory. These controls make no model or catalogue request.
import { createProviderFromModel, ProviderRegistry } from "@omega/core";
import type { StudioProject, StudioWorkflowFixture } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioDevArgs } from "./dev-command.js";
import type { StudioDevHandle } from "./dev-start.js";
import { credentialNames, modelsLine, projectModels, projectModelSpecs } from "./dev-models.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

// Keep the terminal wiring real, but replace I/O boundaries. Never spy on builtin ESM namespaces.
vi.mock("@omega/studio", () => ({ discoverStudioProject: vi.fn(() => ({ declarations: [] })) }));
vi.mock("./dev-human-print.js", () => ({ studioDevHumanLines: (input: { models: string }) => [input.models] }));
vi.mock("./dev-keys-input.js", () => ({ listenForDevKeys: () => undefined }));
vi.mock("./dev-open.js", () => ({ studioOpener: () => ({ close: () => undefined }) }));
vi.mock("./dev-print.js", () => ({ platformLinkLine: () => undefined, printStudioDevStart: vi.fn(), retentionLine: () => undefined }));

const SPEC = "openai:gpt-5-mini";
// Constructed, non-real fixture values only; no environment file or real credential is read.
const GATEWAY_VALUE = ["sk", "agentcc", "registered-label-not-real-0001"].join("-");
const DIRECT_VALUE = ["unit", "test", "direct", "only"].join("-");
const ENV = { AGENTCC_API_KEY: GATEWAY_VALUE, AGENTCC_BASE_URL: "http://127.0.0.1:9/v1" };
const PROJECT_LINE = "Models: gpt-5-mini (project provider; route and credentials are project-defined)";
const WORKFLOW: StudioWorkflowFixture["workflow"] = {
  id: "labels", name: "Labels",
  nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "next", source: "input", target: "output", kind: "next" }],
  entryNodeIds: ["input"], outputNodeId: "output"
};

function directRegistry(spec = SPEC): ProviderRegistry {
  return new ProviderRegistry().register(createProviderFromModel(spec, {
    apiKey: DIRECT_VALUE, env: {}, retry: false,
    fetch: async () => { throw new Error("No model request is allowed in a label test"); }
  }));
}

function projectFor(app?: object, spec = SPEC, runtime?: object): Pick<StudioProject, "entries"> {
  const fixture: StudioWorkflowFixture = {
    workflow: WORKFLOW,
    ...(app === undefined ? {} : { app: {
      runWorkflow: async () => { throw new Error("No workflow is run in a label test"); },
      resumeWorkflow: async () => { throw new Error("No workflow is resumed in a label test"); },
      ...app
    } }),
    ...(runtime === undefined ? {} : { runnerOptions: { runtime: runtime as NonNullable<NonNullable<StudioWorkflowFixture["runnerOptions"]>["runtime"]> } })
  };
  return { entries: [{
    id: "labels", kind: "workflow", label: "Labels", source: { module: "./labels.mjs", export: "workflow" },
    body: { agents: [{ id: "agent", name: "Agent", model: spec, instructions: "Do not run." }], tools: [], workflow: WORKFLOW, fixture }
  }] };
}

function rendered(project: Pick<StudioProject, "entries">, env: Readonly<Record<string, string | undefined>> = ENV): string {
  return modelsLine(projectModels([SPEC], credentialNames(env), env, project), false);
}

function expectProjectProvider(project: Pick<StudioProject, "entries">): void {
  const models = projectModels([SPEC], credentialNames(ENV), ENV, project);
  expect(models).toEqual([{
    spec: SPEC, model: "gpt-5-mini", vendor: "project provider", ready: null, variables: [],
    routeDetail: "route and credentials are project-defined"
  }]);
  const line = modelsLine(models, false);
  expect(line).toBe(PROJECT_LINE);
  expect(line).not.toContain("Future AGI");
  expect(line).not.toContain("OPENAI_API_KEY");
  expect(line).not.toContain(GATEWAY_VALUE);
  expect(line).not.toContain(DIRECT_VALUE);
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("omega dev registered-provider labels", () => {
  it("labels a registered direct app provider rather than the gateway when AGENTCC_API_KEY is set", () => {
    expectProjectProvider(projectFor({ providers: directRegistry() }));
  });

  it("finds an app runtime provider after an empty app registry", () => {
    expectProjectProvider(projectFor({ providers: new ProviderRegistry(), runtime: { providers: directRegistry() } }));
  });

  it("stops at the app registry without reading a lower-priority runtime registry or provider values", () => {
    const registry = directRegistry();
    const get = vi.fn(() => { throw new Error("Provider values must not be read"); });
    const lower = vi.fn(() => { throw new Error("Lower-priority registry must not be read"); });
    const project = projectFor({ providers: { has: registry.has.bind(registry), get }, runtime: { get providers() { return lower(); } } });
    expectProjectProvider(project);
    expect(get).not.toHaveBeenCalled();
    expect(lower).not.toHaveBeenCalled();
  });

  it("finds a bare workflow runner runtime provider when no app exists", () => {
    expectProjectProvider(projectFor(undefined, SPEC, { providers: directRegistry() }));
  });

  it("does not consult bare-runner providers when an app controls execution", () => {
    const project = projectFor({ providers: new ProviderRegistry() }, SPEC, { providers: directRegistry() });
    expect(rendered(project)).toContain("Future AGI gateway; Future AGI credits; AGENTCC_API_KEY");
  });

  it("keeps gateway fallback when matching visible registries have no provider", () => {
    const project = projectFor({ providers: new ProviderRegistry(), runtime: { providers: new ProviderRegistry() } });
    const models = projectModels([SPEC], credentialNames(ENV), ENV, project);
    expect(models).toEqual(projectModels([SPEC], credentialNames(ENV), ENV));
    expect(models[0]).toMatchObject({ vendor: "Future AGI gateway", ready: null, variables: ["AGENTCC_API_KEY"] });
    expect(modelsLine(models, false)).toContain("catalogue admission checked when run");
  });

  it("keeps vendor hints when no registered provider exists and the vendor key is set", () => {
    const env = { ...ENV, OPENAI_API_KEY: DIRECT_VALUE };
    expect(rendered(projectFor({ providers: new ProviderRegistry() }), env)).toBe("Models: gpt-5-mini (OpenAI)");
  });

  it("ignores registries in entries that do not name the requested spec", () => {
    const matching = projectFor();
    const unrelated = projectFor({ providers: directRegistry() }, "ollama:llama3");
    const project = { entries: [...unrelated.entries, ...matching.entries] };
    expect(projectModels([SPEC], credentialNames(ENV), ENV, project)).toEqual(projectModels([SPEC], credentialNames(ENV), ENV));
    expect(rendered(project)).toContain("Future AGI gateway");
  });

  it("checks every matching entry before describing a deduplicated spec as a fallback", () => {
    const fallback = projectFor();
    const registered = projectFor({ providers: directRegistry() });
    for (const entries of [[...fallback.entries, ...registered.entries], [...registered.entries, ...fallback.entries]]) {
      expect(projectModelSpecs({ entries })).toEqual([SPEC]);
      expectProjectProvider({ entries });
    }
  });

  it("finds providers for standalone and inline agent declarations", () => {
    const original = projectFor({ providers: directRegistry() }).entries[0]!;
    const body = original.body!;
    for (const named of [
      { agent: body.agents[0]!, workflow: WORKFLOW },
      { workflow: { ...WORKFLOW, nodes: [{ id: "inline", kind: "agent" as const, config: { agent: { model: SPEC } } }] } }
    ]) {
      const project = { entries: [{ ...original, body: { ...body, agents: [], ...named } }] };
      expect(projectModelSpecs(project)).toEqual([SPEC]);
      expectProjectProvider(project);
    }
  });

  it("keeps opaque worker apps unknown rather than guessing their gateway billing", () => {
    const tryModelCall = vi.fn();
    const project = projectFor({ tryModelCall });
    const models = projectModels([SPEC], credentialNames(ENV), ENV, project);
    expect(models[0]).toMatchObject({ vendor: "project-defined route", ready: null, variables: [] });
    expect(modelsLine(models, false)).toBe("Models: gpt-5-mini (project-defined route; provider, credentials and billing not established here)");
    expect(tryModelCall).not.toHaveBeenCalled();
  });

  it("keeps failed or incomplete registry inspection unknown and hides error values", () => {
    const marker = "registry-error-fixture-only";
    for (const providers of [
      { has: () => { throw new Error(marker); }, get: () => undefined },
      { has: () => true }
    ]) {
      const project = projectFor({ providers });
      const models = projectModels([SPEC], credentialNames(ENV), ENV, project);
      expect(models[0]).toMatchObject({ vendor: "project-defined route", ready: null, variables: [] });
      expect(modelsLine(models, false)).not.toContain("Future AGI");
      expect(modelsLine(models, false)).not.toContain(marker);
    }
  });

  it("does not apply a fallback gateway refusal to a registered project provider", () => {
    const env = { ...ENV, AGENTCC_BASE_URL: "http://not-loopback.invalid/v1" };
    expect(rendered(projectFor({ providers: directRegistry() }), env)).toBe(PROJECT_LINE);
    expect(modelsLine(projectModels([SPEC], credentialNames(env), env), false)).toContain("route unavailable");
  });

  it("preserves names-only output and skips provider inspection when env is absent", () => {
    const has = vi.fn(() => { throw new Error("Names-only must not inspect providers"); });
    const project = projectFor({ providers: { has, get: () => undefined } });
    const names = credentialNames(ENV);
    const models = projectModels([SPEC], names, undefined, project);
    expect(models).toEqual(projectModels([SPEC], names));
    expect(modelsLine(models, false)).toBe("Models: none found for gpt-5-mini (OpenAI); set OPENAI_API_KEY to run the agents that use it");
    expect(has).not.toHaveBeenCalled();
  });

  it("preserves the old effective-env gateway output when project context is absent", () => {
    const models = projectModels([SPEC], credentialNames(ENV), ENV);
    expect(modelsLine(models, false)).toBe("Models: openai/gpt-5-mini (Future AGI gateway; Future AGI credits; AGENTCC_API_KEY; http://127.0.0.1:9/v1/chat/completions; catalogue admission checked when run)");
    expect(modelsLine(models, false)).not.toContain(GATEWAY_VALUE);
  });

  it("passes the loaded project through the terminal models-line wiring", async () => {
    vi.stubEnv("AGENTCC_API_KEY", GATEWAY_VALUE);
    vi.stubEnv("AGENTCC_BASE_URL", ENV.AGENTCC_BASE_URL);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9/studio/v1/entries") return new Response(JSON.stringify({ entries: [] }));
      if (url === "http://127.0.0.1:9/studio/v1/info") return new Response(JSON.stringify({ capabilities: [] }));
      throw new Error("Unexpected request in terminal label test");
    });
    vi.stubGlobal("fetch", fetch);
    const project = { ...projectFor({ providers: directRegistry() }), name: "Labels", root: "/omega-label-test-does-not-exist", source: "workflow", secretValues: [] };
    const handle = {
      server: { project, url: "http://127.0.0.1:9", pageUrl: "http://127.0.0.1:9", token: "fixture-only" },
      root: project.root, key: { origin: "kept" }, wait: Promise.resolve(), close: async () => undefined
    } as unknown as StudioDevHandle;
    const args = { workflowPath: "/omega-label-test-does-not-exist/workflow.mjs", open: false } as StudioDevArgs;
    const lines: string[] = [];
    await runStudioDevInTerminal(handle, args, (line) => lines.push(line));
    expect(lines).toEqual([PROJECT_LINE]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
