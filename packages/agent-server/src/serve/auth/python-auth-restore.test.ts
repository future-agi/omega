// A Python auth file (omega_client.auth.Auth, run by the real omega_client.auth_serve under python3) decides restoreProject as
// projects:delete through omega serve: with no projects:delete handler its projects:write handler decides, and a projects:delete
// handler decides when there is one. Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider.
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const SDK = fileURLToPath(new URL("../../../../../sdks/python/omega_client/src/omega_client/", import.meta.url));
const TOKEN = "synthetic-python-auth-restore-token-000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const AUTHENTICATE = `from omega_client.auth import Auth

auth = Auth()

@auth.authenticate
def authenticate(request):
    user = request["headers"].get("x-fixture-user")
    return {"id": user} if user else None
`;

// Only projects:write: it allows admin and refuses everyone else.
const WRITE_ONLY = `${AUTHENTICATE}
@auth.on.projects.write
def write(request):
    if request["principal"]["id"] == "admin":
        return True
    return {"allow": False, "status": 403, "reason": "no project writes here"}
`;

// projects:write refuses alice, projects:delete allows everyone: a delete or restore is the delete handler's to decide.
const DELETE_ALLOWS = `${AUTHENTICATE}
@auth.on.projects.write
def write(request):
    if request["principal"]["id"] == "admin":
        return True
    return {"allow": False, "status": 403, "reason": "no project writes here"}

@auth.on.projects.delete
def delete(request):
    return True
`;

async function serve(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await realpath(await mkdtemp(path.join(SCRATCH, "python-auth-restore-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await cp(SDK, path.join(dir, "omega_client"), { recursive: true, filter: (from) => !from.includes("__pycache__") });
  await writeFile(path.join(dir, "auth.py"), source);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.py:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "x-omega-actor": user,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
}

async function deletedProject(call: Awaited<ReturnType<typeof serve>>): Promise<StudioTracingProject> {
  const created = await call("POST", "/studio/v1/projects", "admin", { name: "support" });
  expect(created.status).toBe(201);
  const { project } = await created.json() as { project: StudioTracingProject };
  expect((await call("DELETE", `/studio/v1/projects/${project.id}`, "admin")).status).toBe(200);
  return project;
}

describe("restoreProject with a Python auth file in omega serve", () => {
  it("a projects:write handler that refuses the caller, with no projects:delete handler, refuses the restore with 403 and the project stays deleted", async () => {
    const call = await serve(WRITE_ONLY);
    const project = await deletedProject(call);
    const refused = await call("POST", `/studio/v1/projects/${project.id}/restore`, "alice");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: { code: "forbidden", message: "no project writes here" } });
    expect((await call("GET", `/studio/v1/projects/${project.id}`, "admin")).status).toBe(404);
  }, 90_000);

  it("a projects:delete handler that allows the caller restores the project, though projects:write refuses them", async () => {
    const call = await serve(DELETE_ALLOWS);
    const project = await deletedProject(call);
    const restored = await call("POST", `/studio/v1/projects/${project.id}/restore`, "alice");
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ id: project.id, name: "support" });
    expect((await call("GET", `/studio/v1/projects/${project.id}`, "admin")).status).toBe(200);
  }, 90_000);
});
