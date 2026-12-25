// Synthetic modules; real public startup, importer, worker, HTTP and cron dispatch.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-project-auth-deployment-token-000000000";
const ERROR = "Invalid project auth configuration";
const USER = { kind: "user", id: "fixture", attributes: { team: "synthetic" } };
const VALID = `export const auth = { authenticate: () => (${JSON.stringify(USER)}) };`;
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function project(source: string | undefined = VALID, declaration: unknown = { path: "./auth.mjs:auth" }) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "project-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  // Reuse the existing native workflow, not a substitute worker implementation.
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(declaration === undefined ? {} : { auth: declaration })
  }));
  if (source !== undefined) await writeFile(path.join(dir, "auth.mjs"), source);
  return dir;
}
function options(dir: string, extra: Partial<AgentServerOptions> = {}): AgentServerOptions {
  return { projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra };
}
async function serve(dir: string, extra: Partial<AgentServerOptions> = {}) {
  const server = await startAgentServer(options(dir, extra));
  cleanups.push(() => server.close());
  return server;
}
async function rejectedBeforeWorker(dir: string, extra: Partial<AgentServerOptions> = {}) {
  // Instrument only the forbidden downstream resource. The auth loader is never mocked.
  const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before auth"));
  await expect(startAgentServer(options(dir, extra))).rejects.toThrow(new RegExp(`^${ERROR}$`));
  expect(worker).not.toHaveBeenCalled();
}

describe("native project auth startup", () => {
  it("absent declaration preserves default bearer admission", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [] }));
    const server = await serve(dir);
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(401);
    expect((await fetch(server.url + "/studio/v1/runs", { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
  }, 60_000);

  it("absent declaration preserves explicit programmatic hooks", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [] }));
    const authenticate = vi.fn(() => ({ kind: "user" as const, id: "programmatic" }));
    const server = await serve(dir, { authenticate, auth: { runs: () => ({ allow: false, status: 404, reason: "programmatic policy" }) } });
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(404);
    expect(authenticate).toHaveBeenCalledOnce();
  }, 60_000);

  it.each(["directory", "manifest"])("loads real mjs auth from %s and carries principal into HTTP and cron actions", async target => {
    const dir = await project(`
      export const seen = [];
      export const auth = {
        authenticate: ({ headers }) => headers['x-fixture-user'] === 'fixture' ? ${JSON.stringify(USER)} : null,
        auth: {
          runs: request => { seen.push(request); return request.operationId === 'listCrons'
            ? { allow: false, status: 404, reason: 'native cron policy' } : { allow: true }; },
          threads: request => { seen.push(request); return { allow: true }; }
        }
      };
    `);
    const server = await serve(dir, target === "manifest" ? { projectPath: path.join(dir, "omega.studio.json") } : {});
    const headers = { "x-fixture-user": "fixture", "content-type": "application/json" };
    expect((await fetch(server.url + "/studio/v1/runs", { headers })).status).toBe(200);
    const cron = await fetch(server.url + "/studio/v1/crons", { headers });
    expect(cron.status).toBe(404);
    expect(await cron.json()).toEqual({ error: { code: "not_found", message: "native cron policy" } });
    const created = await fetch(server.url + "/studio/v1/crons", { method: "POST", headers,
      body: JSON.stringify({ schedule: "@daily", entry: "greet", input: { name: "fixture" }, newThread: true }) });
    expect(created.status).toBe(201);
    const { seen } = await importUserModule("./auth.mjs", dir);
    expect(seen).toEqual([
      expect.objectContaining({ operationId: "listRuns", principal: USER }),
      expect.objectContaining({ operationId: "listCrons", principal: USER }),
      expect.objectContaining({ operationId: "createCron", resource: "runs", principal: USER }),
      expect.objectContaining({ operationId: "createCron", resource: "threads", action: "create", principal: USER }),
      expect.objectContaining({ operationId: "createCron", resource: "threads", action: "create_run", principal: USER })
    ]);
    // The public document's auth-policy description comes from Studio identity.authHandlers.
    const document = await (await fetch(server.url + "/studio/v1/openapi.json")).json();
    expect(document.info["x-omega-server"].authHandlers).toBe(true);
    expect(document.paths["/studio/v1/runs"].get.responses["403"]).toBeDefined();
  }, 60_000);

  it("native null malformed and throwing identities return generic 401 without bearer fallback", async () => {
    const dir = await project(`export const auth = {
      authenticate: ({ headers }) => {
        switch (headers['x-fixture-mode']) {
          case 'throw': throw new Error('synthetic-private-exception');
          case 'reject': return Promise.reject(new Error('synthetic-private-exception'));
          case 'malformed': return { kind: 'user', id: '' };
          case 'token': return { kind: 'token' };
          default: return null;
        }
      }, auth: { '*': () => { throw new Error('policy must not run'); } }
    };`);
    const server = await serve(dir);
    for (const mode of ["null", "throw", "reject", "malformed", "token"]) {
      const response = await fetch(server.url + "/studio/v1/runs", {
        headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-mode": mode }
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: { code: "unauthorized", message: "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.", details: { expects: "project_identity" } } });
    }
  }, 60_000);

  it.each([
    ["missing export", "export const other = {};"],
    ["throwing import", "throw new Error('synthetic-private-module-error');"],
    ["syntax error", "export const auth = ;"],
    ["null export", "export const auth = null;"],
    ["array export", "export const auth = [];"],
    ["missing authenticate", "export const auth = {};"],
    ["nonfunction authenticate", "export const auth = { authenticate: true };"],
    ["unknown object field", "export const auth = { authenticate: () => null, extra: true };"],
    ["unknown hook field", "export const auth = { authenticate: () => null, auth: { typo: () => ({ allow: true }) } };"],
    ["unknown action", "export const auth = { authenticate: () => null, auth: { 'runs:typo': () => ({ allow: true }) } };"],
    ["nonfunction hook", "export const auth = { authenticate: () => null, auth: { runs: true } };"],
    ["null map", "export const auth = { authenticate: () => null, auth: null };"],
    ["inherited authenticate", "export const auth = Object.create({ authenticate: () => null });"],
    ["inherited map", "export const auth = { authenticate: () => null, auth: Object.create({ runs: () => ({ allow: true }) }) };"],
    ["symbol hook", "export const auth = { authenticate: () => null, auth: { [Symbol('hidden')]: () => ({ allow: true }) } };"],
    ["throwing getter", "export const auth = { get authenticate() { throw new Error('synthetic-private-getter'); } };"],
  ])("%s fails generically before starting a worker", async (_label, source) => {
    await rejectedBeforeWorker(await project(source));
  });

  it("missing module fails generically before starting a worker", async () => {
    const dir = await project();
    await rm(path.join(dir, "auth.mjs"));
    await rejectedBeforeWorker(dir);
  });
  it("directory module fails generically before starting a worker", async () => {
    const dir = await project();
    await rm(path.join(dir, "auth.mjs"));
    await mkdir(path.join(dir, "auth.mjs"));
    await rejectedBeforeWorker(dir);
  });
  it("escaping module symlink fails before evaluation or worker startup", async () => {
    const outside = await project();
    const marker = path.join(outside, "evaluated");
    await writeFile(path.join(outside, "auth.mjs"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'evaluated'); ${VALID}`);
    const dir = await project();
    await rm(path.join(dir, "auth.mjs"));
    await symlink(path.join(outside, "auth.mjs"), path.join(dir, "auth.mjs"));
    await rejectedBeforeWorker(dir);
    expect(existsSync(marker)).toBe(false);
  });
  it("traversal declaration fails before starting a worker", async () => {
    await rejectedBeforeWorker(await project(VALID, { path: "./../auth.mjs:auth" }));
  });
  it("unknown declaration field fails before starting a worker", async () => {
    await rejectedBeforeWorker(await project(VALID, { path: "./auth.mjs:auth", extra: true }));
  });
  it.each(["authenticate", "auth"])("explicit %s conflicts with native auth before starting a worker", async field => {
    const extra = field === "authenticate" ? { authenticate: () => null } : { auth: {} };
    await rejectedBeforeWorker(await project(), extra);
  });
});
