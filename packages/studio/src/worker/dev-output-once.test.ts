// What omega dev's terminal shows from its worker. Every save starts a new worker, and each used to print the full
// "Studio runs your project code ..." notice and the internal project-core masking note again, burying the
// "Reloaded ..." line. The notice now prints once per omega dev start (the host's first worker, generation 1), still
// before any project module is imported, and the masking note is only under NODE_DEBUG=omega-studio.
// The load handler runs with a mocked lifecycle, loader and core resolution; protected-entries.ts is the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapHandoff } from "../boundary/contracts.js";
import { STUDIO_BOUNDARY_DISCLOSURE } from "./entries.js";
import { startWorkerRuntime } from "./worker-runtime.js";

type CoreNamespace = Readonly<Record<string, unknown>>;
const fixture = vi.hoisted(() => {
  const state = {
    generation: "1",
    events: [] as string[],
    debug: [] as (readonly [string, string])[],
    cores: [] as readonly (readonly CoreNamespace[])[],
    skippedEntries: new Set<number>(),
    handlers: new Map<string, (request: unknown) => unknown>(),
    lifecycle: {} as Record<string, unknown>
  };
  // One lifecycle, as in the worker: worker-runtime builds it and protected-entries reads it through the seam.
  state.lifecycle = {
    startPending() {}, startReturned() {}, publishReady() {},
    reserveLoad: () => ({}), activate() {}, beginProjectLoad() {},
    afterAwait: async (_ticket: unknown, _states: unknown, result: Promise<unknown>) => result,
    dispatch: (_ticket: unknown, action: () => unknown) => action(),
    assertLive() {},
    view: () => ({ state: "PROJECT_LOADING", generationId: state.generation }),
    commitLoaded: (_ticket: unknown, candidate: unknown) => candidate,
    failLoad() {}
  };
  return state;
});

vi.mock("node:util", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:util")>(),
  // Records what would print under NODE_DEBUG; prints nothing, as the real one does without it.
  debuglog: (section: string) => (message: string) => { fixture.debug.push([section, message]); }
}));
// The worker runtime now loads @omega/studio-protocol values, which read more of core than the tracing resolver.
vi.mock("@omega/core", async (importOriginal) => ({ ...await importOriginal<typeof import("@omega/core")>(), resolveFutureAgiTracingConfig: () => undefined }));
vi.mock("./core-origin.js", () => ({
  hardenOmegaEntryPoint: vi.fn(),
  // The CLI bundle's worker: core built in, no retained namespace (registered once already).
  registerWorkerCore: () => ({ core: { origin: { mode: "embedded-bundle" }, namespace: undefined }, stop: vi.fn() })
}));
vi.mock("../http/redaction.js", () => ({
  StudioSecretValues: class {
    private readonly known = new Set<string>();
    add(values: readonly string[]) { for (const value of values) this.known.add(value); }
    values() { return [...this.known]; }
  }
}));
vi.mock("../call-try/try-model.js", () => ({ studioTryModel: vi.fn() }));
vi.mock("./exec.js", () => ({ abortWorkerAttempt: vi.fn(), executeWorkerAttempt: vi.fn() }));
vi.mock("./remote-store.js", () => ({ studioRecordDigest: vi.fn() }));
vi.mock("./ipc.js", () => ({
  StudioIpc: class {
    handle(name: string, handler: (request: unknown) => unknown) { fixture.handlers.set(name, handler); }
    onNotice() {}
    notify() {}
    async call() { return null; }
  }
}));
vi.mock("../module-scope.js", () => ({
  resolveProjectDependency: vi.fn(),
  importProjectDependencyWithAuthority: async (
    _capability: unknown, entry: string, _startup: unknown, _workerCore: unknown,
    status: { skippedProjectCore: boolean }
  ) => {
    status.skippedProjectCore = fixture.skippedEntries.has(Number(entry));
    return fixture.cores[Number(entry)];
  }
}));
vi.mock("./project-core-entry-scope.js", () => ({
  withProjectCoreEntries: async (_target: unknown, load: (entries: string[]) => Promise<unknown>) =>
    load(fixture.cores.map((_, index) => String(index)))
}));
vi.mock("../boundary/private-runtime-bridge.js", () => ({
  openBootstrapSeam: () => ({}),
  lifecycleFor: () => fixture.lifecycle,
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action() })
}));
vi.mock("../boundary/protected-imports.js", () => ({ createProtectedImports: vi.fn() }));
vi.mock("../boundary/guarded-channel.js", () => ({
  createGuardedChannel: () => ({ publication: { beforeSuccess: vi.fn(), rejectPending: vi.fn() } })
}));
vi.mock("../boundary/lifecycle.js", () => ({ createLifecycle: () => fixture.lifecycle }));
vi.mock("../project/manifest.js", () => ({
  discoverStudioProject: (root: string) => ({ source: "project", root, declarations: [] }),
  workflowModuleSource: vi.fn()
}));
vi.mock("../boundary/protected-project-loader.js", () => ({
  createProtectedProjectLoader: () => ({
    async load(_ticket: unknown, source: { readonly root: string }, hooks: { beforeImport(values: readonly string[]): Promise<void> }) {
      fixture.events.push("load");
      await hooks.beforeImport(["synthetic-dev-output-control"]);
      fixture.events.push("import");
      return {
        project: { name: "My Agent", root: source.root, source: "project", secretValues: [], entries: [] },
        modules: new Map(), failures: new Map()
      };
    }
  })
}));

const MASKING_NOTE = "Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.";
const OLD_CORE_WARNING = "Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.\n";

let stderr: string;
beforeEach(() => {
  fixture.generation = "1";
  fixture.events = [];
  fixture.debug = [];
  fixture.cores = [];
  fixture.skippedEntries.clear();
  fixture.handlers.clear();
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    fixture.events.push(`stderr:${String(chunk)}`);
    return true;
  });
  // Do not install the worker's exit/disconnect handlers on the test runner process.
  vi.spyOn(process, "once").mockReturnValue(process);
  vi.spyOn(process, "on").mockReturnValue(process);
});
afterEach(() => { vi.restoreAllMocks(); });

/** One worker of the host: its bootstrap, then the parent's load request. */
async function worker(generation: string): Promise<void> {
  fixture.generation = generation;
  fixture.handlers.clear();
  await startWorkerRuntime({ packet: {} } as BootstrapHandoff);
  const load = fixture.handlers.get("load");
  expect(load).toBeDefined();
  await load!({ target: { kind: "project", path: "/project" }, typescript: "none" });
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("omega dev's worker output", () => {
  it("the disclosure prints once per omega dev start", async () => {
    // omega dev starts (generation 1), then three saves restart the worker.
    for (const generation of ["1", "2", "3", "4"]) await worker(generation);
    expect(occurrences(stderr, STUDIO_BOUNDARY_DISCLOSURE)).toBe(1);
    expect(stderr).toBe(`${STUDIO_BOUNDARY_DISCLOSURE}\n`);
    // Still written by the first worker before it loads or imports any project module.
    expect(fixture.events.slice(0, 3)).toEqual([`stderr:${STUDIO_BOUNDARY_DISCLOSURE}\n`, "load", "import"]);
    expect(fixture.events.filter((event) => event === "import")).toHaveLength(4);
  });

  it("a second omega dev start prints it again", async () => {
    await worker("1");
    await worker("2");
    // A new omega dev process: its host counts generations from 1 again.
    await worker("1");
    expect(occurrences(stderr, STUDIO_BOUNDARY_DISCLOSURE)).toBe(2);
  });

  it("no masking note in the default output", async () => {
    // An omega init project under the CLI: the bundle's core and the project's own installed core, two copies.
    const register = vi.fn(() => { fixture.events.push("register"); });
    fixture.cores = [[{ registerKnownSecretValuesSource: register }]];
    for (const generation of ["1", "2"]) await worker(generation);
    expect(stderr).not.toContain("project-core masking");
    expect(stderr).toBe(`${STUDIO_BOUNDARY_DISCLOSURE}\n`);
    // The project's copy is still registered before any entry is imported, on every worker.
    expect(register).toHaveBeenCalledTimes(2);
    expect(fixture.events.filter((event) => !event.startsWith("stderr:"))).toEqual(["load", "register", "import", "load", "register", "import"]);
    // The note is still there for whoever debugs masking: NODE_DEBUG=omega-studio prints it.
    expect(fixture.debug).toEqual([["omega-studio", MASKING_NOTE], ["omega-studio", MASKING_NOTE]]);
  });

  it("keeps the warning that asks the user to upgrade an old project core", async () => {
    fixture.cores = [[]];
    fixture.skippedEntries.add(0);
    await worker("2");
    expect(stderr).toBe(OLD_CORE_WARNING);
    expect(fixture.debug).toEqual([]);
  });
});
