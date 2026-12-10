// The worker answers the parent's store calls with the loaded module's own store. A list call with no status of its own
// read `call.status` through Object.prototype (worker-runtime.ts `storeCall`), so a status only Object.prototype holds
// narrowed the run list. Runs the store handler with mocked lifecycle, IPC and project loading (as masking-words.test.ts
// runs the load handler); each case runs on a clean Object.prototype first, then with `status` put there by each
// pollution, and expects the clean list call again. A list call's own status still filters.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startWorkerRuntime } from "./worker-runtime.js";
import type { BootstrapHandoff } from "../boundary/contracts.js";

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (request: unknown) => unknown>(),
  listed: [] as unknown[],
  project: undefined as unknown
}));

vi.mock("./core-origin.js", () => ({
  hardenOmegaEntryPoint: vi.fn(),
  registerWorkerCore: () => ({ core: { origin: { mode: "embedded-bundle" }, namespace: undefined }, stop: vi.fn() })
}));
vi.mock("../http/redaction.js", () => ({
  StudioSecretValues: class {
    add() {}
    values() { return []; }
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
vi.mock("../module-scope.js", () => ({ importProjectDependencyWithAuthority: async () => [] }));
vi.mock("./project-core-entry-scope.js", () => ({
  withProjectCoreEntries: async (_target: unknown, load: (entries: string[]) => Promise<unknown>) => load([])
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
    assertLive: vi.fn(), assertServing: vi.fn(), view: () => ({ state: "PROJECT_LOADING" }),
    commitLoaded: vi.fn(), failLoad: vi.fn()
  })
}));
vi.mock("./protected-entries.js", () => ({
  createProtectedWorkerEntries: () => ({ async loadWorkerProject() { return fixture.project; } })
}));

const CONTROL = "control, clean prototype";
/** The descriptor each pollution puts on Object.prototype: a JSON-sourced value, a JSON `__proto__` merge, an accessor. */
const POLLUTIONS: readonly { readonly name: string; readonly descriptor: (value: unknown) => PropertyDescriptor }[] = [
  { name: "value", descriptor: (value) => ({ configurable: true, enumerable: false, writable: true, value }) },
  { name: "JSON merge", descriptor: (value) => ({ configurable: true, enumerable: true, writable: true, value }) },
  { name: "accessor", descriptor: (value) => ({ configurable: true, enumerable: false, get: () => value, set: () => undefined }) }
];

async function withStatusOnPrototype<T>(pollution: (typeof POLLUTIONS)[number], run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "status");
  try {
    Object.defineProperty(Object.prototype, "status", pollution.descriptor("failed"));
    return await run();
  } finally {
    if (previous === undefined) delete (Object.prototype as Record<string, unknown>).status;
    else Object.defineProperty(Object.prototype, "status", previous);
  }
}

beforeEach(() => {
  fixture.handlers.clear();
  fixture.listed.length = 0;
  fixture.project = {
    description: { entries: [] },
    fixtures: new Map(),
    store: { async list(status?: unknown) { fixture.listed.push(status); return []; } }
  };
  // Do not install the worker's exit/disconnect handlers on the test runner process.
  vi.spyOn(process, "once").mockReturnValue(process);
  vi.spyOn(process, "on").mockReturnValue(process);
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(Object.hasOwn(Object.prototype, "status"), "Object.prototype.status was taken out").toBe(false);
});

/** Starts the runtime, loads the mocked project and returns the parent's store call. */
async function storeHandler(): Promise<(call: unknown) => unknown> {
  await startWorkerRuntime({ packet: {} } as BootstrapHandoff);
  await fixture.handlers.get("load")!({ target: { kind: "project", path: "/project" }, typescript: "none" });
  return fixture.handlers.get("store")!;
}

describe("the worker lists the store's runs by the list call's own status", () => {
  it("a list call with no status of its own lists every run, whatever status Object.prototype holds", async () => {
    const store = await storeHandler();
    const list = async (): Promise<string> => {
      fixture.listed.length = 0;
      await store({ method: "list" });
      if (fixture.listed.length !== 1) return `listed ${fixture.listed.length} times`;
      return fixture.listed[0] === undefined ? "every run" : `runs with status ${String(fixture.listed[0])}`;
    };
    expect(await list(), CONTROL).toBe("every run");
    for (const pollution of POLLUTIONS) expect(await withStatusOnPrototype(pollution, list), pollution.name).toBe("every run");
    // A list call's own status still filters.
    fixture.listed.length = 0;
    await store({ method: "list", status: "failed" });
    expect(fixture.listed).toEqual(["failed"]);
  });
});
