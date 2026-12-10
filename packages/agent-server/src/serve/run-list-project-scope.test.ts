// Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider. A run read names the
// tracing project a run was recorded into (project, or deletedProject {id, name} once the project is deleted) only when the
// caller's projects decision covers that project: a runs decision that allows the run does not reveal the project's name.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListPage, StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-list-project-scope-token-000000";
const NAME = "zz-hidden-project-name-7731";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Threads and projects are stamped for their owner; the run lists are scoped to the owner. The projects read decision is
// chosen per request: `own` covers the owner's projects, `other` filters to a scope that excludes them, `deny` refuses.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: 'alice', attributes: { projects: headers['x-fixture-projects'] || 'own' } }),
    auth: { '*': request => {
      const owner = request.principal.id, mode = request.principal.attributes?.projects;
      if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner } };
      if (request.resource === 'projects' && request.action === 'read') {
        if (mode === 'other') return { allow: true, filter: { owner: 'someone-else' } };
        if (mode === 'deny') return { allow: false, status: 403, reason: 'no project reads' };
        return { allow: true, filter: { owner } };
      }
      if (['listRuns', 'getRunStats', 'listThreadRuns'].includes(request.operationId)) return { allow: true, filter: { owner } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-list-project-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, projects = "own", body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-projects": projects, "x-omega-actor": "alice",
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  return { call };
}

async function readAll(call: Awaited<ReturnType<typeof fixture>>["call"], mode: string, threadId: string, runId: string, traceId: string) {
  const reads: Record<string, { status: number; text: string }> = {};
  for (const route of ["/studio/v1/runs", `/studio/v1/threads/${threadId}/runs`, `/studio/v1/runs?traceId=${encodeURIComponent(traceId)}`, `/studio/v1/runs/${runId}`, "/studio/v1/runs/stats"]) {
    const response = await call("GET", route, mode);
    reads[route] = { status: response.status, text: await response.text() };
  }
  return reads;
}
const listedRun = (text: string, runId: string) => (JSON.parse(text) as StudioRunListPage).runs.find((item) => item.id === runId);

describe("a run read names a tracing project only inside the caller's projects decision", () => {
  it("names a live or deleted project for a covered caller, and nothing about it for one whose projects decision excludes or refuses it", async () => {
    const { call } = await fixture();
    const thread = await call("POST", "/studio/v1/threads", "own", {});
    expect(thread.status).toBe(201);
    const threadId = (await thread.json() as { id: string }).id;
    const made = await call("POST", "/studio/v1/projects", "own", { name: NAME });
    expect(made.status).toBe(201);
    const project = (await made.json() as { project: StudioTracingProject }).project;
    const started = await call("POST", `/studio/v1/threads/${threadId}/runs`, "own", { entry: "greet", input: "Ada", project: project.id });
    const run = await started.json() as { id: string; traceId: string };
    expect(started.status, JSON.stringify(run)).toBe(200);
    const lists = ["/studio/v1/runs", `/studio/v1/threads/${threadId}/runs`, `/studio/v1/runs?traceId=${encodeURIComponent(run.traceId)}`];

    // Live project: a covered caller sees its id; the others see none.
    const live = await readAll(call, "own", threadId, run.id, run.traceId);
    for (const route of lists) expect(listedRun(live[route]!.text, run.id), route).toMatchObject({ project: project.id });
    for (const mode of ["other", "deny"]) {
      const reads = await readAll(call, mode, threadId, run.id, run.traceId);
      for (const route of lists) {
        expect(reads[route]!.status, `${mode} ${route}`).toBe(200);
        const item = listedRun(reads[route]!.text, run.id);
        expect(item, `${mode} ${route}`).toBeDefined();
        expect.soft(item!.project, `${mode} ${route}`).toBeNull();
        expect.soft(item, `${mode} ${route}`).not.toHaveProperty("deletedProject");
      }
      for (const [route, read] of Object.entries(reads)) expect.soft(read.text, `${mode} ${route}`).not.toContain(project.id);
    }

    const deleted = await call("DELETE", `/studio/v1/projects/${project.id}`, "own");
    expect(deleted.status).toBe(200);

    // Deleted project: a covered caller sees deletedProject {id, name}; the others see neither its name nor its id.
    const covered = await readAll(call, "own", threadId, run.id, run.traceId);
    for (const route of lists) {
      expect(covered[route]!.status, route).toBe(200);
      expect(listedRun(covered[route]!.text, run.id), route).toMatchObject({ project: null, deletedProject: { id: project.id, name: NAME } });
    }
    for (const mode of ["other", "deny"]) {
      const reads = await readAll(call, mode, threadId, run.id, run.traceId);
      for (const route of lists) {
        expect(reads[route]!.status, `${mode} ${route}`).toBe(200);
        const item = listedRun(reads[route]!.text, run.id);
        expect(item, `${mode} ${route}`).toBeDefined();
        expect.soft(item!.project, `${mode} ${route}`).toBeNull();
        expect.soft(item, `${mode} ${route}`).not.toHaveProperty("deletedProject");
      }
      for (const [route, read] of Object.entries(reads)) {
        expect.soft(read.text, `${mode} ${route}`).not.toContain(NAME);
        expect.soft(read.text, `${mode} ${route}`).not.toContain(project.id);
      }
    }
  }, 120_000);
});
