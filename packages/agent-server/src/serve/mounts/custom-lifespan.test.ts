// Cloud-only: real server/worker and uvicorn fixtures; spies observe, never replace, worker execution.
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "../agent-server.js";
import * as front from "../front-server.js";
import { mintServeToken } from "../token.js";
import { createCustomMount } from "./custom.js";

const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
const operation = { method: "GET", path: "/studio/v1/info" };
const route = { method: "GET", path: "/custom/state", module: "./routes.mjs", export: "handler", authorize: operation };
const lifespan = { module: "./routes.mjs", export: "life" };
const asgi = { prefix: "/python/", asgi: "app:app", authorize: operation };
const fixture = fileURLToPath(new URL("../../../../studio-adapter-bridge/fixtures/asgi/app.py", import.meta.url));
const normal = `export const life = {
  async startup() { events.push('startup'); await new Promise(resolve => setTimeout(resolve, 20)); marker = 'ready'; },
  async shutdown() { events.push('shutdown'); }
};`;
// Keep RED compilable: the seam is internal to the mount, not an AgentServer or manifest option.
const mountWithDeadline = createCustomMount as (root: string, dataRoot?: string, options?: { lifespanTimeoutMs?: number }) => ReturnType<typeof createCustomMount>;

afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await close(); }
  finally {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true })));
  }
});
async function project(http: unknown = { routes: [route], lifespan }, hooks = normal) {
  // Vite admits generated workspace modules, unlike modules created under /tmp.
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-lifespan-"));
  dirs.push(root);
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http }));
  await writeFile(path.join(root, "routes.mjs"), `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
export const events = [];
let marker = 'cold';
export function handler() { return Response.json({ marker, events }); }
export const state = () => marker;
${hooks}
`);
  return root;
}
async function addAsgi(root: string) {
  const venv = process.env.ASGI_TEST_VENV;
  expect(Boolean(venv), "NOT_RUN: ASGI_TEST_VENV must name the prepared cloud venv").toBe(true);
  if (!venv) throw new Error("NOT_RUN: missing ASGI_TEST_VENV");
  expect(existsSync(path.join(venv, "bin/python"))).toBe(true);
  await copyFile(fixture, path.join(root, "app.py"));
  await symlink(venv, path.join(root, ".venv"), "dir");
}
async function serve(root: string, port = 0) {
  const token = mintServeToken();
  const server = await startAgentServer({ projectPath: root, host: "127.0.0.1", port, token,
    storePath: path.join(root, "state/runs.sqlite") });
  closers.push(() => server.close());
  return { server, get: () => fetch(server.url + "/custom/state", { headers: { authorization: `Bearer ${token}` } }) };
}
async function events(root: string) { return (await importUserModule("./routes.mjs", root)).events as string[]; }
function expectGone(pid: number) {
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let code: string | undefined;
  try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
  expect(code, "the actual child process is reaped").toBe("ESRCH");
}
function observeWorkers() {
  const started: { worker: StudioWorkerHost; pid: number }[] = [];
  const realStart = StudioWorkerHost.start;
  vi.spyOn(StudioWorkerHost, "start").mockImplementation(async options => {
    const worker = await realStart.call(StudioWorkerHost, options);
    started.push({ worker, pid: worker.info().pid! });
    closers.push(() => worker.close());
    return worker;
  });
  return started;
}

describe("custom HTTP lifespan", () => {
  it("awaits startup once before answering and shuts down once across concurrent/repeated server closes", async () => {
    const root = await project();
    // Deterministic ordering: record the hook's state at the moment the public front is started. A mount that does not
    // await startup reaches startFrontServer in the same turn, before the hook's timer can complete it.
    const hooks = await importUserModule("./routes.mjs", root) as { state: () => string };
    const realStart = front.startFrontServer;
    let atListen: string | undefined;
    vi.spyOn(front, "startFrontServer").mockImplementation(options => { atListen = hooks.state(); return realStart(options); });
    const { server, get } = await serve(root);
    expect(atListen, "startup completed before the public front started").toBe("ready");
    for (let i = 0; i < 2; i++) {
      const response = await get();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ marker: "ready", events: ["startup"] });
    }
    await Promise.all([server.close(), server.close()]);
    await server.close();
    expect(await events(root)).toEqual(["startup", "shutdown"]);
  });

  it("leaves projects with no lifespan unchanged", async () => {
    const root = await project({ routes: [route] });
    const { server, get } = await serve(root);
    expect(await (await get()).json()).toEqual({ marker: "cold", events: [] });
    await server.close();
    expect(await events(root)).toEqual([]);
  });

  it.each(["startup", "shutdown", "neither", "inherited"])("accepts optional own hooks: %s", async kind => {
    const hooks = kind === "neither" ? "{}" : kind === "inherited"
      ? "Object.create({ startup() { throw Error('PRIVATE_SENTINEL'); }, shutdown() { throw Error('PRIVATE_SENTINEL'); } })"
      : `{ async ${kind}() { events.push('${kind}'); } }`;
    const root = await project({ lifespan }, `export const life = ${hooks};`);
    const mount = await createCustomMount(root);
    closers.push(() => mount.close());
    expect(await events(root)).toEqual(kind === "startup" ? ["startup"] : []);
    await Promise.all([mount.close(), mount.close()]);
    await mount.close();
    expect(await events(root)).toEqual(["startup", "shutdown"].includes(kind) ? [kind] : []);
  });

  it.each(["missing", "undefined", "null", "[]", "123", "() => undefined", "{ startup: 123 }", "{ shutdown: false }", "{ extra: true }"])(
    "rejects missing/invalid lifespan exports before serving: %s", async value => {
      const root = await project(undefined, value === "missing" ? "" : `export const life = ${value};`);
      await expect(serve(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
      expect(await events(root)).toEqual([]);
    });

  it.each([null, [], {}, { ...lifespan, extra: true }, { module: "./routes.mjs" }, { export: "life" },
    { ...lifespan, module: "../routes.mjs" }, { ...lifespan, module: "/routes.mjs" }, { ...lifespan, export: "life()" }])(
    "validates the lifespan declaration %j", async declaration => {
      const root = await project({ lifespan: declaration });
      await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
      expect(await events(root)).toEqual([]);
    });

  it.each(["route", "mount", "middleware"])("validates every %s export before startup", async kind => {
    const invalid = { module: "./routes.mjs", export: "missing" };
    const http = { lifespan, ...(kind === "route" ? { routes: [{ ...route, ...invalid }] }
      : kind === "mount" ? { mounts: [{ prefix: "/app/", authorize: operation, ...invalid }] } : { middleware: [invalid] }) };
    const root = await project(http);
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(await events(root)).toEqual([]);
  });

  it("refuses escaping lifespan symlinks before evaluating any declared module", async () => {
    const outside = await project({}, "writeFileSync(root + '/evaluated', 'yes'); export const life = {};");
    const root = await project({ routes: [route], lifespan: { module: "./outside.mjs", export: "life" } },
      "writeFileSync(root + '/evaluated', 'yes');");
    await symlink(path.join(outside, "routes.mjs"), path.join(root, "outside.mjs"));
    await expect(serve(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    for (const dir of [root, outside]) expect(existsSync(path.join(dir, "evaluated"))).toBe(false);
  });

  it.each(["throw", "never settles"])("fails real server startup generically when startup %s and reaps worker/ASGI", async failure => {
    const root = await project({ routes: [route], mounts: [asgi], lifespan }, `export const life = {
      async startup() { events.push('startup'); ${failure === "throw" ? "throw Error('PRIVATE_STARTUP_SENTINEL');" : "await new Promise(() => {});"} },
      async shutdown() { events.push('shutdown'); }
    };`);
    await addAsgi(root);
    const workers = observeWorkers();
    await expect(serve(root)).rejects.toThrow(/^Custom HTTP lifespan failed to start$/);
    expect(await events(root)).toEqual(["startup"]);
    expect(workers).toHaveLength(1);
    for (const { worker, pid } of workers) {
      expect(worker.info().state).toBe("stopped");
      expectGone(pid);
    }
    expectGone(Number(readFileSync(path.join(root, "fixture-pid"), "utf8")));
    expect(readFileSync(path.join(root, "fixture-stopped"), "utf8")).toBe("stopped");
  }, 30_000);

  it("bounds startup through the internal own deadline option", async () => {
    const root = await project(undefined, "export const life = { async startup() { events.push('startup'); await new Promise(() => {}); } };");
    await expect(mountWithDeadline(root, undefined, { lifespanTimeoutMs: 25 })).rejects.toThrow(/^Custom HTTP lifespan failed to start$/);
    expect(await events(root)).toEqual(["startup"]);
  }, 2_000);

  it("ignores inherited timeout and lifespan options", async () => {
    const root = await project({ routes: [route] });
    Object.defineProperty(Object.prototype, "lifespan", { value: lifespan, configurable: true });
    try {
      const mount = await mountWithDeadline(root, undefined, Object.create({ lifespanTimeoutMs: 0 }));
      closers.push(() => mount.close());
      await mount.close();
      expect(await events(root)).toEqual([]);
    } finally { Reflect.deleteProperty(Object.prototype, "lifespan"); }
  });

  it("runs shutdown before ASGI teardown without changing uvicorn's own lifespan", async () => {
    const root = await project({ routes: [route], mounts: [asgi], lifespan }, `export const life = {
      async startup() { events.push('startup'); },
      async shutdown() {
        process.kill(Number(readFileSync(root + '/fixture-pid', 'utf8')), 0);
        if (existsSync(root + '/fixture-stopped')) throw Error('ASGI stopped too soon');
        events.push('shutdown');
      }
    };`);
    await addAsgi(root);
    const { server } = await serve(root);
    await Promise.all([server.close(), server.close()]);
    expect(await events(root)).toEqual(["startup", "shutdown"]);
    expectGone(Number(readFileSync(path.join(root, "fixture-pid"), "utf8")));
    expect(readFileSync(path.join(root, "fixture-stopped"), "utf8")).toBe("stopped");
  }, 30_000);

  it.each(["throw", "never settles"])("bounds/sanitizes shutdown when it %s and still reaps ASGI once", async failure => {
    const root = await project({ mounts: [asgi], lifespan }, `export const life = {
      async shutdown() { events.push('shutdown'); ${failure === "throw" ? "throw Error('PRIVATE_SHUTDOWN_SENTINEL');" : "await new Promise(() => {});"} }
    };`);
    await addAsgi(root);
    const mount = await mountWithDeadline(root, undefined, { lifespanTimeoutMs: 25 });
    closers.push(() => mount.close());
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await Promise.all([mount.close(), mount.close()]);
    await mount.close();
    expect(stderr.mock.calls.map(call => String(call[0]))).toEqual(["Custom HTTP lifespan failed to stop\n"]);
    expect(await events(root)).toEqual(["shutdown"]);
    expectGone(Number(readFileSync(path.join(root, "fixture-pid"), "utf8")));
    expect(readFileSync(path.join(root, "fixture-stopped"), "utf8")).toBe("stopped");
  }, 20_000);

  it("shuts down a started lifespan if the public front cannot listen", async () => {
    const root = await project();
    const occupied = createServer();
    await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>(resolve => occupied.close(() => resolve())));
    await expect(serve(root, (occupied.address() as AddressInfo).port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(await events(root)).toEqual(["startup", "shutdown"]);
  });
});
