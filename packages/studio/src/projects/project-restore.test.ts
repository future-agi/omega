import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioTracingProject, parseStudioTracingProjectCreated, parseStudioTracingProjectDeleted, StudioClient, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(mode?: "serve") {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-project-restore-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, ...(mode === undefined ? {} : { identity: { mode } }) });
  cleanups.push(async () => { await server.close(); store.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = (method: string, route: string, body?: unknown, actor?: string, extra: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: { ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const decided = mode === "serve" ? { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) } : {};
  const start = async (projectRef?: string, extra: Record<string, string> = {}) =>
    (await (await call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" }, ...(projectRef === undefined ? {} : { project: projectRef }) }, undefined, { ...decided, ...extra })).json()) as { id: string };
  const make = async (name: string, actor?: string, extra: Record<string, string> = {}) =>
    parseStudioTracingProjectCreated(await (await call("POST", "/studio/v1/projects", { name }, actor, extra)).json()).project;
  const runs = async (query = "", extra: Record<string, string> = {}) =>
    (await (await call("GET", `/studio/v1/runs${query}`, undefined, undefined, extra)).json() as { runs: Array<{ id: string; project: string | null; deletedProject?: { id: string; name: string } }> }).runs;
  return { api, call, start, make, runs };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

describe("tracing projects: delete and restore", () => {
  it("a deleted project's runs name it as deletedProject, and a restore brings them back into it", async () => {
    const f = await serve();
    const project = await f.make("alpha");
    const run = await f.start(project.id);
    const before = Date.now();
    const deleted = parseStudioTracingProjectDeleted(await (await f.call("DELETE", `/studio/v1/projects/${project.id}`)).json());
    expect(deleted.restoreUntil).toBeDefined();
    const until = Date.parse(deleted.restoreUntil!);
    expect(until - before).toBeGreaterThanOrEqual(10 * 60_000 - 1000);
    expect(until - before).toBeLessThanOrEqual(10 * 60_000 + 60_000);
    const listed = (await f.runs()).find((item) => item.id === run.id);
    expect(listed?.project).toBeNull();
    expect(listed?.deletedProject).toEqual({ id: project.id, name: "alpha" });
    expect((await f.runs(`?project=${project.id}`)).map((item) => item.id)).toEqual([]);

    const restored = await f.call("POST", `/studio/v1/projects/${project.id}/restore`);
    expect(restored.status).toBe(200);
    const body = parseStudioTracingProject(await restored.json());
    expect(body).toMatchObject({ id: project.id, name: "alpha", runCount: 1 });
    const back = (await f.runs()).find((item) => item.id === run.id);
    expect(back?.project).toBe(project.id);
    expect(back?.deletedProject).toBeUndefined();
    expect((await f.runs(`?project=${project.id}`)).map((item) => item.id)).toEqual([run.id]);
    expect((await f.api.getProject(project.id)).runCount).toBe(1);
    // A live project is not restored again.
    await refusal(await f.call("POST", `/studio/v1/projects/${project.id}/restore`), 404, "project_not_found");
  }, 60_000);

  it("refuses a restore with 409 project_exists when a live project took the name", async () => {
    const f = await serve();
    const project = await f.make("alpha");
    await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    const again = await f.make("alpha");
    expect(again.id).not.toBe(project.id);
    await refusal(await f.call("POST", `/studio/v1/projects/${project.id}/restore`), 409, "project_exists");
    expect((await f.api.listProjects()).items.map((item) => item.id)).toEqual([again.id]);
  }, 60_000);

  it("answers 404 project_not_found for an unknown id, and once the 10 minutes have passed", async () => {
    const f = await serve();
    await refusal(await f.call("POST", "/studio/v1/projects/project_absent/restore"), 404, "project_not_found");
    const project = await f.make("alpha");
    await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
    await refusal(await f.call("POST", `/studio/v1/projects/${project.id}/restore`), 404, "project_not_found");
  }, 60_000);

  it("a restore outside the caller's scope answers as an unknown id", async () => {
    const f = await serve("serve");
    const stamp = { "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) };
    const scope = (owner: string) => ({ "x-omega-thread-scope": JSON.stringify({ owner }) });
    const project = await f.make("mine", "alice", stamp);
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`, undefined, "alice", scope("alice"))).status).toBe(200);
    await refusal(await f.call("POST", `/studio/v1/projects/${project.id}/restore`, undefined, "bob", scope("bob")), 404, "project_not_found");
    expect((await f.call("POST", `/studio/v1/projects/${project.id}/restore`, undefined, "alice", scope("alice"))).status).toBe(200);
  }, 60_000);
});
