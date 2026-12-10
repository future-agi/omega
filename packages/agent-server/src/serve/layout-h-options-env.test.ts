// Layout H is decided once, from the environment the server's bridges get (options.env, else process.env). A caller who passes the
// child ids only in options.env is refused exactly like one who sets them in process.env; process.env carries no ids here.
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
const { readMemoryStoreConfig } = await import("./memory-store-config.js");
const { refuseJsWorkerUnderLayoutH } = await import("./layout-h.js");

const MESSAGES = {
  worker: "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.",
  custom: "Custom JS routes and middleware are not supported on shared hosting yet. This deployment runs Python projects only.",
  auth: "JS auth is not supported on shared hosting yet. This deployment runs Python projects only.",
  pythonAuth: "Custom auth is not supported on shared hosting yet.",
  embedder: "A JS embedder is not supported on shared hosting yet. This deployment runs Python projects only."
};
const operation = { method: "GET", path: "/studio/v1/info" };
const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
const dirs: string[] = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID;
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
const otherIds = () => ({ OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!() + 1) });
const ownIds = () => ({ OMEGA_BRIDGE_CHILD_UID: String(process.getuid!()), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!()) });
const logged = () => stderr.mock.calls.map(call => String(call[0])).join("");
async function project(manifest: unknown, files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-env-"));
  dirs.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  return root;
}
const failure = (promise: Promise<unknown>) => promise.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));
const start = (root: string, env: NodeJS.ProcessEnv) => startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite"), env });

describe("child ids given only in options.env", () => {
  it("OPTIONS-ENV-LAYOUT-H JS auth is refused before any import", async () => {
    const root = await project({ entries: [], auth: { path: "./auth.mjs:auth" } }, { "auth.mjs": "export const auth = { authenticate() {} };\n" });
    spies.importUserModule.mockResolvedValue({ auth: { authenticate: () => undefined } });
    expect(await failure(start(root, { ...otherIds() }))).toBe(MESSAGES.auth);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(spies.workerStart).not.toHaveBeenCalled();
    expect(logged()).toContain("project JS auth");
  });
  it("OPTIONS-ENV-LAYOUT-H Python auth whose hand-off cannot be made is refused with the setup-failure message, nothing is spawned", async () => {
    const root = await project({ entries: [], auth: { path: "./auth.py:auth" } }, { "auth.py": "auth = None\n" });
    expect(await failure(start(root, { ...otherIds() }))).toBe(MESSAGES.pythonAuth);
    expect(spies.workerStart).not.toHaveBeenCalled();
    expect(logged()).toContain("python auth worker");
  });
  it("guard: the code worker is refused for a module entry", async () => {
    const root = await project({ entries: [{ id: "wf", kind: "workflow", module: "./wf.js", export: "workflow" }] }, { "wf.js": "export const workflow = {};\n" });
    expect(await failure(start(root, { ...otherIds() }))).toBe(MESSAGES.worker);
    expect(spies.workerStart).not.toHaveBeenCalled();
    expect(spies.importUserModule).not.toHaveBeenCalled();
  });
  it("OPTIONS-ENV-LAYOUT-H custom JS routes are refused when the server's decision says Layout H", async () => {
    const root = await project({ entries: [], http: { routes: [{ method: "GET", path: "/custom/a", module: "./r.mjs", export: "handler", authorize: operation }] } },
      { "r.mjs": "export const handler = () => new Response('x');\n" });
    spies.importUserModule.mockResolvedValue({ handler: () => new Response("x") });
    expect(await failure(createCustomMount(root, path.join(root, "state"), { layoutH: true }))).toBe(MESSAGES.custom);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(logged()).toContain("custom JS mounts");
  });
  it("guard: a JS embedder is refused (the decision reads the same environment)", async () => {
    const root = await project({ entries: [] }, { "embedder.mjs": "export const embedder = {};\n" });
    expect(await failure(readMemoryStoreConfig(root, undefined, { OMEGA_STORE_EMBEDDER: "./embedder.mjs#embedder", ...otherIds() }))).toBe(MESSAGES.embedder);
    expect(spies.importUserModule).not.toHaveBeenCalled();
  });
  it("guard: the host's own ids in options.env are not Layout H", async () => {
    const root = await project({ entries: [], auth: { path: "./auth.mjs:auth" } }, { "auth.mjs": "export const auth = { authenticate() {} };\n" });
    spies.importUserModule.mockResolvedValue({ auth: { authenticate: () => undefined } });
    expect(await failure(start(root, { ...ownIds() }))).toBe("WORKER_START_REACHED");
    expect(spies.importUserModule).toHaveBeenCalledTimes(1);
  });
  it("HALF-SET-IDS-REFUSED a half-set pair refuses the start before any import", async () => {
    const root = await project({ entries: [], auth: { path: "./auth.mjs:auth" } }, { "auth.mjs": "export const auth = { authenticate() {} };\n" });
    spies.importUserModule.mockResolvedValue({ auth: { authenticate: () => undefined } });
    const message = await failure(start(root, { OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1) }));
    expect(message).toMatch(/OMEGA_BRIDGE_CHILD_UID/);
    expect(message).not.toBe("WORKER_START_REACHED");
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(spies.workerStart).not.toHaveBeenCalled();
  });
});

describe("the worker pre-check fails closed", () => {
  it("DISCOVERY-THROWS-FAILS-CLOSED: under Layout H a project Studio cannot read is refused with the fixed message", async () => {
    stderr.mockClear();
    expect(() => refuseJsWorkerUnderLayoutH(path.join(process.cwd(), "omega-layout-h-no-such-project"), true)).toThrow(MESSAGES.worker);
    expect(logged()).toContain("studio code worker");
  });
  it("guard: outside Layout H a project Studio cannot read is left to the worker, as before", () => {
    expect(() => refuseJsWorkerUnderLayoutH(path.join(process.cwd(), "omega-layout-h-no-such-project"), false)).not.toThrow();
  });
});
