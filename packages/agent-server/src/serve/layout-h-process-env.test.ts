// One Layout H decision, both sources: ids only in process.env give the same refusal in all five checks as ids only in options.env.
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
const { layoutHDecision } = await import("./layout-h.js");

const operation = { method: "GET", path: "/studio/v1/info" };
const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
const dirs: string[] = [];
beforeEach(() => {
  delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID;
  spies.importUserModule.mockReset(); spies.importUserModule.mockResolvedValue({});
  spies.workerStart.mockReset(); spies.workerStart.mockRejectedValue(new Error("WORKER_START_REACHED"));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of [["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const ids = { OMEGA_BRIDGE_CHILD_UID: String(process.getuid!() + 1), OMEGA_BRIDGE_CHILD_GID: String(process.getgid!() + 1) };
async function project(manifest: unknown, files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-both-"));
  dirs.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), text); }
  return root;
}
const failure = (promise: Promise<unknown>) => promise.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));

/** Runs the five checks with the ids in `source` and returns each outcome (message, or what was reached). */
async function fiveChecks(source: "process.env" | "options.env"): Promise<Record<string, string>> {
  const given: NodeJS.ProcessEnv = source === "options.env" ? { ...ids } : {};
  if (source === "process.env") Object.assign(process.env, ids);
  const start = (root: string) => startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite"), ...(source === "options.env" ? { env: given } : {}) });
  const outcome: Record<string, string> = {};
  outcome.worker = await failure(start(await project({ entries: [{ id: "wf", kind: "workflow", module: "./wf.js", export: "workflow" }] }, { "wf.js": "export const workflow = {};\n" })));
  outcome.jsAuth = await failure(start(await project({ entries: [], auth: { path: "./auth.mjs:auth" } }, { "auth.mjs": "export const auth = { authenticate() {} };\n" })));
  outcome.pythonAuth = await failure(start(await project({ entries: [], auth: { path: "./auth.py:auth" } }, { "auth.py": "auth = None\n" })));
  const customRoot = await project({ entries: [], http: { routes: [{ method: "GET", path: "/custom/a", module: "./r.mjs", export: "handler", authorize: operation }] } }, { "r.mjs": "export const handler = () => new Response('x');\n" });
  // The server hands createCustomMount and readMemoryStoreConfig its one decision; a direct caller gets the decision from process.env.
  outcome.custom = await failure(createCustomMount(customRoot, path.join(customRoot, "state"), { layoutH: layoutHDecision(given.OMEGA_BRIDGE_CHILD_UID === undefined ? process.env : given) }));
  const embedderRoot = await project({ entries: [] }, { "embedder.mjs": "export const embedder = {};\n" });
  outcome.embedder = await failure(readMemoryStoreConfig(embedderRoot, undefined, { OMEGA_STORE_EMBEDDER: "./embedder.mjs#embedder", ...(source === "options.env" ? ids : {}) }));
  return outcome;
}

describe("OPTIONS-ENV-AND-PROCESS-ENV-AGREE", () => {
  it("child ids only in process.env refuse all five checks exactly like ids only in options.env", async () => {
    const viaOptions = await fiveChecks("options.env");
    delete process.env.OMEGA_BRIDGE_CHILD_UID; delete process.env.OMEGA_BRIDGE_CHILD_GID;
    spies.importUserModule.mockClear();
    const viaProcess = await fiveChecks("process.env");
    expect(viaProcess).toEqual(viaOptions);
    for (const message of Object.values(viaProcess)) expect(message).toContain("not supported on shared hosting yet");
    expect(Object.keys(viaProcess).sort()).toEqual(["custom", "embedder", "jsAuth", "pythonAuth", "worker"]);
    expect(spies.importUserModule).not.toHaveBeenCalled();
    expect(spies.workerStart).not.toHaveBeenCalled();
  });
  it("the decision is the same function of either source", () => {
    expect(layoutHDecision({ ...ids })).toBe(true);
    Object.assign(process.env, ids);
    expect(layoutHDecision({})).toBe(true);
    expect(layoutHDecision()).toBe(true);
  });
});
