// Real serve front/proxy/Studio/worker/store; deterministic local fixture, not a live provider. The run list's ?project= filter
// answers a project's runs only when the caller's projects read decision covers that project: a runs decision that would show the
// runs does not let the filter confirm which of them were recorded into a project the caller may not read.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListPage, StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-list-project-filter-token-0000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// x-fixture-projects picks the projects read decision: `own` covers the owner's projects, `other` filters to a scope that
// excludes them, `deny` refuses the projects read.
const AUTHENTICATE = `({ headers }) => ({ kind: 'user', id: 'alice', attributes: { projects: headers['x-fixture-projects'] || 'own' } })`;
const PROJECTS_READ = `request => {
  const mode = request.principal.attributes?.projects, owner = request.principal.id;
  if (mode === 'other') return { allow: true, filter: { owner: 'someone-else' } };
  if (mode === 'deny') return { allow: false, status: 403, reason: 'no project reads' };
  return { allow: true, filter: { owner } };
}`;

const SHAPES = {
  // Separate handlers keyed by resource; the runs read allows everything with no filter.
  separate: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: {
        threads: request => request.operationId === 'createThread' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true },
        runs: () => ({ allow: true }),
        projects: request => request.action === 'read' ? projectsRead(request)
          : request.operationId === 'createProject' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true }
      }
    };`,
  // One '*' handler; the run lists allow with the owner filter, which covers the owner's project.
  starFiltered: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: { '*': request => {
        const owner = request.principal.id;
        if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner } };
        if (request.resource === 'projects' && request.action === 'read') return projectsRead(request);
        if (['listRuns', 'getRunStats', 'listThreadRuns'].includes(request.operationId)) return { allow: true, filter: { owner } };
        return { allow: true };
      } }
    };`
} as const;

async function fixture(policy: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-list-project-filter-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), policy);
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

describe("the run list's project filter follows the caller's projects read decision", () => {
  for (const [shape, policy] of Object.entries(SHAPES)) {
    it(`${shape}: a project's runs are listed for a caller whose projects decision covers it, and an empty page answers one it excludes or refuses`, async () => {
      const { call } = await fixture(policy);
      const thread = await call("POST", "/studio/v1/threads", "own", {});
      expect(thread.status).toBe(201);
      const threadId = (await thread.json() as { id: string }).id;
      const made = await call("POST", "/studio/v1/projects", "own", { name: `filter-project-${shape}` });
      expect(made.status).toBe(201);
      const project = (await made.json() as { project: StudioTracingProject }).project;
      const runIds: string[] = [];
      for (const input of ["Ada", "Grace"]) {
        const started = await call("POST", `/studio/v1/threads/${threadId}/runs`, "own", { entry: "greet", input, project: project.id });
        const run = await started.json() as { id: string };
        expect(started.status, JSON.stringify(run)).toBe(200);
        runIds.push(run.id);
      }
      const untagged = await call("POST", `/studio/v1/threads/${threadId}/runs`, "own", { entry: "greet", input: "Linus" });
      expect(untagged.status).toBe(200);
      const filtered = `/studio/v1/runs?project=${encodeURIComponent(project.id)}`;

      // The runs decision shows every run in the plain list, whatever the projects decision.
      for (const mode of ["own", "other", "deny"]) {
        const all = await call("GET", "/studio/v1/runs", mode);
        expect(all.status, mode).toBe(200);
        expect((await all.json() as StudioRunListPage).total, mode).toBe(3);
      }

      // A covering projects decision: the filter lists the project's runs and only those.
      const covered = await call("GET", filtered, "own");
      expect(covered.status).toBe(200);
      const page = await covered.json() as StudioRunListPage;
      expect(page.total).toBe(2);
      expect(page.runs.map(run => run.id).sort()).toEqual([...runIds].sort());

      // A projects decision that excludes or refuses the project: an empty page, as an unknown id answers.
      for (const mode of ["other", "deny"]) {
        const response = await call("GET", filtered, mode);
        expect(response.status, mode).toBe(200);
        expect.soft(await response.json() as StudioRunListPage, mode).toEqual({ runs: [], total: 0, nextOffset: null });
      }
      const unknown = await call("GET", "/studio/v1/runs?project=proj_unknown", "own");
      expect(await unknown.json() as StudioRunListPage).toEqual({ runs: [], total: 0, nextOffset: null });
    }, 120_000);
  }
});
