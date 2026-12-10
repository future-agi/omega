// Layout H: project code that would run as the host (a JS/TS code worker, JS custom mounts, JS auth, a JS embedder) is refused
// before it is imported or spawned. importUserModule and the worker start are spies: they must not be called.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ importUserModule: vi.fn(), workerStart: vi.fn() }));
vi.mock("@omega/studio", async importOriginal => {
  const original = await importOriginal<typeof import("@omega/studio")>();
  return { ...original, importUserModule: spies.importUserModule,
    StudioWorkerHost: { ...original.StudioWorkerHost, start: spies.workerStart } };
});
const { startAgentServer } = await import("./agent-server.js");
const { createCustomMount } = await import("./mounts/custom.js");
const { loadProjectAuth } = await import("./auth/project-auth.js");
const { readMemoryStoreConfig } = await import("./memory-store-config.js");

const MESSAGES = {
  worker: "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.",
  custom: "Custom JS routes and middleware are not supported on shared hosting yet. This deployment runs Python projects only.",
  auth: "JS auth is not supported on shared hosting yet. This deployment runs Python projects only.",
  embedder: "A JS embedder is not supported on shared hosting yet. This deployment runs Python projects only."
};
const operation = { method: "GET", path: "/studio/v1/info" };
const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
const dirs: string[] = [];
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  spies.importUserModule.mockReset();
  spies.importUserModule.mockResolvedValue({});
  spies.workerStart.mockReset();
  spies.workerStart.mockRejectedValue(new Error("WORKER_START_REACHED"));
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  stderr.mockRestore();
  for (const [name, value] of [["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const layoutH = () => {
  process.env.OMEGA_BRIDGE_CHILD_UID = String(process.getuid!() + 1);
  process.env.OMEGA_BRIDGE_CHILD_GID = String(process.getgid!() + 1);
};
const sameAsHost = () => {
  process.env.OMEGA_BRIDGE_CHILD_UID = String(process.getuid!());
  process.env.OMEGA_BRIDGE_CHILD_GID = String(process.getgid!());
};
const unset = () => { delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID; };
const modes = { "Layout H": layoutH, unset, "the host's own ids": sameAsHost } as const;
const logged = () => stderr.mock.calls.map(call => String(call[0])).join("");
async function project(manifest: unknown, files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-code-"));
  dirs.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  return root;
}
const failure = (promise: Promise<unknown>) => promise.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));

describe("1. the studio code worker for JS and TS project code", () => {
  const jsProject = () => project({ entries: [{ id: "wf", kind: "workflow", module: "./wf.js", export: "workflow" }] }, { "wf.js": "export const workflow = {};\n" });
  it("is refused under Layout H before the worker starts, naming the class in the log", async () => {
    layoutH();
    const root = await jsProject();
    expect(await failure(startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite") }))).toBe(MESSAGES.worker);
    expect(spies.workerStart).not.toHaveBeenCalled();
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(logged()).toContain("studio code worker");
    expect(logged()).not.toContain("wf.js");
  });
  for (const name of ["unset", "the host's own ids"] as const) {
    it(`reaches the worker start as before with ${name}`, async () => {
      modes[name]();
      const root = await jsProject();
      expect(await failure(startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite") }))).toBe("WORKER_START_REACHED");
      expect(spies.workerStart).toHaveBeenCalledTimes(1);
    });
  }
  it("still starts the worker under Layout H for a project with no module or JSON entries", async () => {
    layoutH();
    const root = await project({ entries: [] });
    expect(await failure(startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite") }))).toBe("WORKER_START_REACHED");
  });
});

describe("2. custom JS routes, middleware and lifespan", () => {
  const custom = () => project({ entries: [], http: { routes: [{ method: "GET", path: "/custom/a", module: "./r.mjs", export: "handler", authorize: operation }] } },
    { "r.mjs": "export const handler = () => new Response('x');\n" });
  it("is refused under Layout H before any import, naming the class in the log", async () => {
    layoutH();
    const root = await custom();
    expect(await failure(createCustomMount(root, path.join(root, "state")))).toBe(MESSAGES.custom);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(logged()).toContain("custom JS mounts");
  });
  for (const name of ["unset", "the host's own ids"] as const) {
    it(`imports the module as before with ${name}`, async () => {
      modes[name]();
      const root = await custom();
      spies.importUserModule.mockResolvedValue({ handler: () => new Response("x") });
      const mount = await createCustomMount(root, path.join(root, "state"));
      await mount.close();
      expect(spies.importUserModule).toHaveBeenCalledTimes(1);
    });
  }
});

describe("3. JS auth", () => {
  const withAuth = () => project({ entries: [], auth: { path: "./auth.mjs:auth" } }, { "auth.mjs": "export const auth = { authenticate() {} };\n" });
  it("is refused under Layout H before any import, naming the class in the log", async () => {
    layoutH();
    expect(await failure(loadProjectAuth(await withAuth()))).toBe(MESSAGES.auth);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(logged()).toContain("project JS auth");
  });
  for (const name of ["unset", "the host's own ids"] as const) {
    it(`imports the module as before with ${name}`, async () => {
      modes[name]();
      spies.importUserModule.mockResolvedValue({ auth: { authenticate: () => undefined } });
      await loadProjectAuth(await withAuth());
      expect(spies.importUserModule).toHaveBeenCalledTimes(1);
    });
  }
  it("refuses a Python auth worker that cannot be handed off with the plain setup-failure message, and starts no worker", async () => {
    layoutH();
    const root = await project({ entries: [], auth: { path: "./auth.py:auth" } }, { "auth.py": "auth = None\n" });
    expect(await failure(loadProjectAuth(root))).toBe("Custom auth is not supported on shared hosting yet.");
  });
});

describe("4. a JS embedder", () => {
  const reference = { OMEGA_STORE_EMBEDDER: "./embedder.mjs#embedder" };
  it("is refused under Layout H before any import, naming the class in the log", async () => {
    layoutH();
    const root = await project({ entries: [] }, { "embedder.mjs": "export const embedder = {};\n" });
    expect(await failure(readMemoryStoreConfig(root, undefined, reference))).toBe(MESSAGES.embedder);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(logged()).toContain("memory store embedder");
  });
  for (const name of ["unset", "the host's own ids"] as const) {
    it(`imports the module as before with ${name}`, async () => {
      modes[name]();
      const root = await project({ entries: [] }, { "embedder.mjs": "export const embedder = {};\n" });
      spies.importUserModule.mockResolvedValue({ embedder: { embed: async () => [] } });
      expect((await readMemoryStoreConfig(root, undefined, reference))?.embedder).toBeDefined();
      expect(spies.importUserModule).toHaveBeenCalledTimes(1);
    });
  }
});
