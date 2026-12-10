// Real worker description, JSON transport, parent reconstruction and HTTP routes; only bootstrap/loader/process are seams.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioModels } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { runStudioAttempt } from "../runs/executor.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioDevControl } from "./dev-control.js";
import { createProtectedWorkerEntries } from "./protected-entries.js";
import { remoteProject } from "./remote-project.js";

const seam = vi.hoisted(() => ({ project: undefined as unknown }));
vi.mock("../boundary/private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../boundary/private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: "2" }), commitLoaded: (_ticket: unknown, candidate: unknown) => candidate }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action() })
}));
vi.mock("../boundary/protected-project-loader.js", () => ({
  createProtectedProjectLoader: () => ({ load: async () => ({ project: seam.project, modules: new Map(), failures: new Map() }) })
}));
vi.mock("../project/manifest.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../project/manifest.js")>(),
  discoverStudioProject: () => ({ name: "models", root: "/model-fixture", source: "manifest", declarations: [], bridges: [] })
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function project(alternative = "worker:alternative", agentModel = "worker:default") {
  const providers = ["worker:default", alternative].map((id) => functionModel({ id, respond: () => id }));
  const app = core.createOmega({ providers, trace: new core.InMemoryTraceSink() });
  const agent = core.agent({ id: "solo", name: "Solo", model: agentModel, instructions: "Answer.", memory: false });
  const workflow = core.defineWorkflow({ id: "solo", name: "Solo", steps: [core.inputStep("input"), core.agentStep("answer", agent),
    core.outputStep("output", { inputFrom: "nodes.answer.content" })], edges: [core.workflowEdge("input", "answer"), core.workflowEdge("answer", "output")] });
  const body = loadWorkflowEntry(workflow, { module: { app }, where: "./solo.ts#solo" });
  const source: StudioProject = { name: "models", root: "/model-fixture", source: "manifest", secretValues: [], entries: [
    { id: "solo", kind: "workflow", label: "Solo", source: { module: "./solo.ts", export: "solo" }, body }
  ] };
  return { source, app, providers };
}

async function transported(source: StudioProject, generation: number) {
  seam.project = source;
  const loaded = await createProtectedWorkerEntries({} as never, async () => undefined)
    .loadWorkerProject({} as never, { kind: "project", path: source.root }, undefined as never);
  const wire = JSON.parse(JSON.stringify(loaded.description)) as typeof loaded.description;
  const parent = remoteProject(wire, generation, async (bound, attempt) => {
    expect(bound).toBe(generation);
    const { onEvent, ...context } = attempt.options;
    return runStudioAttempt(loaded.fixtures.get(attempt.entryId)!, {
      input: { ...context, input: attempt.input }, onEvent: onEvent ?? (() => undefined)
    }, attempt.from);
  });
  expect(parent.entries[0]?.body?.fixture?.app).not.toHaveProperty("runtime");
  expect(parent.entries[0]?.body?.fixture?.app).not.toHaveProperty("providers");
  return parent;
}

async function serve(agentModel = "worker:default") {
  const native = project("worker:alternative", agentModel);
  let current = await transported(native.source, 1);
  let projectListener: ((value: StudioProject) => void) | undefined;
  const dev: StudioDevControl = {
    get project() { return current; },
    info: () => ({ generation: 1, state: "ready" } as ReturnType<StudioDevControl["info"]>), tracing: () => "off",
    recentEvents: () => [], subscribe: () => () => undefined, onSecretValues: () => () => undefined,
    onRunStarted: () => () => undefined, onProject: (listener) => { projectListener = listener; return () => { projectListener = undefined; }; }
  };
  const store = await StudioDevStore.open({ location: ":memory:" });
  const server = await startStudioServer({ dev, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { ...native, store, api: new StudioClient({ baseUrl: server.url, token: server.token }),
    reload: async (source: StudioProject) => { current = await transported(source, 2); projectListener!(current); } };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error: unknown = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("worker configured models", { timeout: 30_000 }, () => {
  it("S3 P1 lists the loaded worker models for explicit and default entries, then replaces them on reload", async () => {
    const { api, app, reload } = await serve();
    const expected = { models: core.configuredModels(app.runtime.providers) };
    for (const suffix of ["", "?entryId=solo"]) {
      await expect(api.send("GET", `/studio/v1/models${suffix}`)).resolves.toEqual(expected);
    }
    const next = project("worker:reloaded");
    await reload(next.source);
    for (const suffix of ["", "?entryId=solo"]) {
      const body = await api.send<StudioModels>("GET", `/studio/v1/models${suffix}`);
      expect(body).toEqual({ models: core.configuredModels(next.app.runtime.providers) });
      expect(body.models.map((model) => model.id)).not.toContain("worker:alternative");
    }
  });

  it("S4a P1 accepts a worker-registered alternative and rejects an unknown model without creating a run", async () => {
    const { api, providers } = await serve();
    const thread = await api.createThread({ entryId: "solo" });
    const chosen = { input: "hello", model: "worker:alternative" };
    await expect(api.runOnThread(thread.id, chosen)).resolves.toMatchObject({ status: "succeeded", output: "worker:alternative",
      model: { requested: "worker:alternative", effective: "worker:alternative", source: "run" } });
    expect(providers[1]!.calls).toBe(1);
    const error = await refusal(api.runOnThread(thread.id, { ...chosen, model: "missing:model", afterSeconds: 3600 }));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect((await api.getThread(thread.id)).runCount).toBe(1);
  });

  for (const availability of ["unknown", "unavailable"] as const) {
    for (const presetKind of ["named", "default"] as const) {
      it(`S4a P1 ${availability} ${presetKind} preset is refused before queueing or interrupting`, async () => {
        const configured = core.configuredModels;
        if (availability === "unavailable") vi.spyOn(core, "configuredModels").mockImplementation((registry) => configured(registry).map((model) =>
          model.id === "worker:alternative" ? { ...model, available: false, reason: "no_credentials" as const } : model));
        const { api } = await serve();
        const thread = await api.createThread({ entryId: "solo" });
        const waiting = await api.runOnThread(thread.id, { input: "first", afterSeconds: 3600 }, { background: true });
        const model = availability === "unknown" ? "missing:model" : "worker:alternative";
        const preset = await api.createPreset("solo", { name: "Invalid selection", config: { model }, default: presetKind === "default" });
        for (const multitaskStrategy of ["enqueue", "interrupt"] as const) {
          const error = await refusal(api.runOnThread(thread.id, { input: "second", afterSeconds: 3600, multitaskStrategy,
            ...(presetKind === "named" ? { preset: { id: preset.id } } : {}) }, { background: true }));
          expect([error.status, error.code, error.details]).toEqual([availability === "unknown" ? 400 : 422, `model_${availability}`,
            expect.objectContaining({ field: "model", model, ...(availability === "unavailable" ? { reason: "no_credentials" } : {}) })]);
          expect((await api.getRun(waiting.id)).status).toBe("queued");
          expect((await api.getThread(thread.id)).runCount).toBe(1);
        }
      });
    }
  }

  it("S4a P1 validates the effective agent default before admission too", async () => {
    const { api } = await serve("missing:agent");
    const error = await refusal(api.run({ entry: "solo", input: "hello", afterSeconds: 3600 }, { background: true }));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect((await api.listRuns()).runs).toHaveLength(0);
  });

  it("S4a P2 fork preset null previews the changed model node and executes the default", async () => {
    const { api, providers } = await serve();
    const selected = { entry: "solo", input: "hello", model: "worker:alternative" };
    const parent = await api.run(selected);
    expect(parent).toMatchObject({ status: "succeeded", model: { effective: "worker:alternative" } });
    const checkpoint = [...parent.checkpoints].reverse().find((item) => item.nextNodeIds.includes("answer"));
    expect(checkpoint).toBeDefined();
    const request = { checkpointId: checkpoint!.id, preset: null };
    const preview = await api.previewFork(parent.id, request);
    expect(preview.plan.settings?.changedNodeIds).toEqual(["answer"]);
    expect(providers[0]!.calls).toBe(0);
    expect(providers[1]!.calls).toBe(1);
    const { run } = await api.fork(parent.id, request);
    expect(run).toMatchObject({ status: "succeeded", output: "worker:default", model: { effective: "worker:default", source: "agent" } });
    expect(providers[0]!.calls).toBe(1);
    expect((await api.getRun(parent.id)).model?.effective).toBe("worker:alternative");
  });
});
