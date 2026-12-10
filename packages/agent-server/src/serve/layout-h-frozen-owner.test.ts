// Layout H: one host configuration and one owner per start. The start takes the child ids from options.env (else process.env), refuses a start
// whose two sources name different ids, copies that one configuration into the worker's environment, and hands the same frozen object to
// custom mounts. The worker start is replaced by a recorder, so the environment it is given is the evidence.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ workerStart: vi.fn(), asgiStart: vi.fn() }));
vi.mock("@omega/studio", async importOriginal => {
  const original = await importOriginal<typeof import("@omega/studio")>();
  return { ...original, StudioWorkerHost: { ...original.StudioWorkerHost, start: spies.workerStart } };
});
vi.mock("@omega/studio-adapter-bridge", async importOriginal => {
  const original = await importOriginal<typeof import("@omega/studio-adapter-bridge")>();
  return { ...original, startAsgiApplication: async (options: Record<string, unknown>) => {
    spies.asgiStart(options);
    return { fetch: async () => new Response("x"), close: async () => undefined, lastLine: () => "" };
  } };
});
const { startAgentServer } = await import("./agent-server.js");
const { createCustomMount } = await import("./mounts/custom.js");

const UID = "OMEGA_BRIDGE_CHILD_UID", GID = "OMEGA_BRIDGE_CHILD_GID", FLAG = "OMEGA_LAYOUT_H_CHILD_IDENTITY";
const saved = { uid: process.env[UID], gid: process.env[GID] };
const dirs: string[] = [];
beforeEach(() => {
  delete process.env[UID]; delete process.env[GID];
  spies.workerStart.mockReset(); spies.workerStart.mockRejectedValue(new Error("WORKER_START_REACHED"));
  spies.asgiStart.mockReset();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of [[UID, saved.uid], [GID, saved.gid]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const idsOf = (offset: number) => ({ [UID]: String(process.getuid!() + offset), [GID]: String(process.getgid!() + offset) });
async function project(): Promise<string> {
  const root = await mkdtemp(path.join(process.cwd(), "omega-layout-h-owner-"));
  dirs.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
  return root;
}
const start = async (env?: NodeJS.ProcessEnv) => {
  const root = await project();
  return startAgentServer({ projectPath: root, port: 0, token: "t".repeat(40), storePath: path.join(root, "s.sqlite"), ...(env === undefined ? {} : { env }) })
    .then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));
};
const workerEnv = (): NodeJS.ProcessEnv => spies.workerStart.mock.calls[0]![0].env as NodeJS.ProcessEnv;

describe("DISAGREEING-ID-SOURCES-REFUSED", () => {
  it("process.env and options.env naming different child ids refuse the start before the worker starts", async () => {
    Object.assign(process.env, idsOf(1));
    const outcome = await start({ ...process.env, ...idsOf(2) });
    expect(outcome).toContain("differ");
    expect(spies.workerStart).not.toHaveBeenCalled();
  });
  it("guard: the same ids in both sources start the worker", async () => {
    Object.assign(process.env, idsOf(1));
    expect(await start({ ...process.env, ...idsOf(1) })).toBe("WORKER_START_REACHED");
    expect(workerEnv()[UID]).toBe(idsOf(1)[UID]);
  });
});

describe("IDS-ONLY-IN-PROCESS-ENV-HAND-OFF", () => {
  it("ids only in process.env, with options.env given without them: the worker's environment carries the owner and the decision", async () => {
    Object.assign(process.env, idsOf(1));
    const given: NodeJS.ProcessEnv = { ...process.env }; delete given[UID]; delete given[GID];
    expect(await start(given)).toBe("WORKER_START_REACHED");
    expect(workerEnv()[FLAG]).toBe("1");
    expect(workerEnv()[UID]).toBe(idsOf(1)[UID]);
    expect(workerEnv()[GID]).toBe(idsOf(1)[GID]);
  });
  it("guard: unset ids, and ids equal to the host's own, behave as before", async () => {
    expect(await start({ ...process.env })).toBe("WORKER_START_REACHED");
    expect(workerEnv()[FLAG]).toBeUndefined();
    expect(workerEnv()[UID]).toBeUndefined();
    spies.workerStart.mockClear();
    expect(await start({ ...process.env, ...idsOf(0) })).toBe("WORKER_START_REACHED");
    expect(workerEnv()[FLAG]).toBeUndefined();
  });
});

describe("ASGI-SAME-OWNER", () => {
  it("an ASGI mount's app start receives exactly the frozen host configuration object, with no per-key mix of process.env", async () => {
    Object.assign(process.env, idsOf(3));
    const root = await project();
    await writeFile(path.join(root, "app.py"), "app = None\n");
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: { mounts: [{ prefix: "/python/", asgi: "app:app", authorize: { method: "GET", path: "/studio/v1/info" } }] } }));
    const frozen = Object.freeze({ ...idsOf(1) });
    const mount = await createCustomMount(root, undefined, { hostConfiguration: frozen } as never);
    try {
      expect(spies.asgiStart).toHaveBeenCalledTimes(1);
      expect(spies.asgiStart.mock.calls[0]![0].hostConfiguration).toBe(frozen);
    } finally { await mount.close(); }
  });
});

describe("guard: PROXY-SERVE-FROZEN-CONFIGURATION", () => {
  it("the start environment's proxy settings are part of the frozen host configuration the worker is given", async () => {
    const given: NodeJS.ProcessEnv = { ...process.env };
    delete given.HTTPS_PROXY; delete given.NO_PROXY;
    expect(await start({ ...given, HTTPS_PROXY: "http://start-proxy:3128", NO_PROXY: "localhost" })).toBe("WORKER_START_REACHED");
    expect(workerEnv().HTTPS_PROXY).toBe("http://start-proxy:3128");
    expect(workerEnv().NO_PROXY).toBe("localhost");
  });
  it("guard: with no proxy setting in the start environment the worker is given none", async () => {
    const given: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"]) delete given[name];
    expect(await start(given)).toBe("WORKER_START_REACHED");
    expect(workerEnv().HTTPS_PROXY).toBeUndefined();
  });
});
