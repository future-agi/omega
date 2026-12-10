// Diagnostic unit controls: run the load handler with mocked lifecycle and core resolution.
// The built-worker project-core fixtures remain the resolution and registration-order controls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startWorkerRuntime } from "./worker-runtime.js";
import type { BootstrapHandoff } from "../boundary/contracts.js";

type CoreNamespace = Readonly<Record<string, unknown>>;
const fixture = vi.hoisted(() => ({
  workerCore: { registerKnownSecretValuesSource: vi.fn() },
  embedded: false,
  cores: [] as readonly (readonly CoreNamespace[])[],
  skippedEntries: new Set<number>(),
  handlers: new Map<string, (request: unknown) => unknown>(),
  project: { description: { entries: [] }, fixtures: new Map() }
}));

vi.mock("./core-origin.js", () => ({
  hardenOmegaEntryPoint: vi.fn(),
  registerWorkerCore: () => ({
    core: fixture.embedded
      ? { origin: { mode: "embedded-bundle" }, namespace: undefined }
      : { origin: { mode: "native-esm", url: "file:///worker/core.js" }, namespace: fixture.workerCore },
    stop: vi.fn()
  })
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
vi.mock("../boundary/private-runtime-bridge.js", () => ({ openBootstrapSeam: () => ({}) }));
vi.mock("../boundary/protected-imports.js", () => ({ createProtectedImports: vi.fn() }));
vi.mock("../boundary/guarded-channel.js", () => ({
  createGuardedChannel: () => ({ publication: { beforeSuccess: vi.fn() } })
}));
vi.mock("../boundary/lifecycle.js", () => ({
  createLifecycle: () => ({
    startPending: vi.fn(), startReturned: vi.fn(), publishReady: vi.fn(),
    reserveLoad: () => ({}), activate: vi.fn(), beginProjectLoad: vi.fn(),
    afterAwait: async (_ticket: unknown, _states: unknown, result: Promise<unknown>) => result,
    dispatch: (_ticket: unknown, action: () => unknown) => action(),
    assertLive: vi.fn(), view: () => ({ state: "PROJECT_LOADING" }),
    commitLoaded: vi.fn(), failLoad: vi.fn()
  })
}));
vi.mock("./protected-entries.js", () => ({
  createProtectedWorkerEntries: (_capability: unknown, announce: (values: readonly string[]) => Promise<void>) => ({
    async loadWorkerProject() {
      await announce(["synthetic-masking-control"]);
      return fixture.project;
    }
  })
}));

// The copy note prints only under NODE_DEBUG=omega-studio (omega dev's default output leaves it out). Route that
// debug channel into the captured stderr, under its section name, so these controls still see when it fires.
vi.mock("node:util", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:util")>(),
  debuglog: (section: string) => (message: string) => { process.stderr.write(`${section}: ${message}\n`); }
}));

const WARNING = "Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.\n";
const DISCLOSURE = "omega-studio: Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.\n";
let stderr: string;
beforeEach(() => {
  fixture.embedded = false;
  fixture.cores = [];
  fixture.skippedEntries.clear();
  fixture.handlers.clear();
  fixture.workerCore.registerKnownSecretValuesSource.mockClear();
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  // Do not install the worker's exit/disconnect handlers on the test runner process.
  vi.spyOn(process, "once").mockReturnValue(process);
  vi.spyOn(process, "on").mockReturnValue(process);
});
afterEach(() => { vi.restoreAllMocks(); });

async function load() {
  await startWorkerRuntime({ packet: {} } as BootstrapHandoff);
  const handler = fixture.handlers.get("load");
  expect(handler).toBeDefined();
  return handler!({ target: { kind: "project", path: "/project" }, typescript: "none" });
}

describe("worker masking diagnostics", () => {
  it("prints neither warning nor disclosure when entries resolve the registered worker namespace", async () => {
    fixture.cores = [[fixture.workerCore], [fixture.workerCore]];
    await load();
    expect(stderr).toBe("");
    expect(fixture.workerCore.registerKnownSecretValuesSource).not.toHaveBeenCalled();
  });

  it.each([false, true])("prints no masking lines with no own core (embedded worker: %s)", async (embedded) => {
    fixture.embedded = embedded;
    fixture.cores = [[], []];
    await load();
    expect(stderr).toBe("");
  });

  it.each([false, true])("warns for a skipped legacy core (embedded worker: %s)", async (embedded) => {
    fixture.embedded = embedded;
    fixture.cores = [[]];
    fixture.skippedEntries.add(0);
    await load();
    expect(stderr).toBe(WARNING);
  });

  it("warns for a skipped legacy copy even when the entry also reuses the worker core", async () => {
    fixture.cores = [[fixture.workerCore], []];
    fixture.skippedEntries.add(0);
    await load();
    expect(stderr).toBe(WARNING);
    expect(fixture.workerCore.registerKnownSecretValuesSource).not.toHaveBeenCalled();
  });

  it("warns for a core without the registration API without claiming two registered copies", async () => {
    fixture.cores = [[{ oldCore: true }]];
    await load();
    expect(stderr).toBe(WARNING);
  });

  it("discloses two registered copies and registers a shared project copy only once", async () => {
    const register = vi.fn();
    const projectCore = { registerKnownSecretValuesSource: register };
    fixture.cores = [[], [projectCore], [fixture.workerCore, projectCore], []];
    await load();
    expect(stderr).toBe(DISCLOSURE);
    expect(register).toHaveBeenCalledTimes(1);
    const source = register.mock.calls[0]![0] as () => readonly string[];
    expect(source()).toEqual(["synthetic-masking-control"]);
    expect(fixture.workerCore.registerKnownSecretValuesSource).not.toHaveBeenCalled();
  });

  it("keeps the legacy warning alongside the disclosure when another entry registers a second copy", async () => {
    const register = vi.fn();
    fixture.cores = [[], [{ registerKnownSecretValuesSource: register }], []];
    fixture.skippedEntries.add(0);
    await load();
    expect(stderr).toBe(WARNING + DISCLOSURE);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("does not count a single embedded worker core as multiple copies", async () => {
    fixture.embedded = true;
    fixture.cores = [[]];
    await load();
    expect(stderr).toBe("");
  });

  it("counts the registered embedded core even though it has no retained namespace", async () => {
    fixture.embedded = true;
    const register = vi.fn();
    fixture.cores = [[{ registerKnownSecretValuesSource: register }]];
    await load();
    expect(stderr).toBe(DISCLOSURE);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("keeps registration failures fatal instead of claiming masking coverage", async () => {
    fixture.cores = [[{ registerKnownSecretValuesSource() { throw new Error("registration failed"); } }]];
    await expect(load()).rejects.toThrow("Studio could not register project-core masking.");
    expect(stderr).toBe("");
  });
});
