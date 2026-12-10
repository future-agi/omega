// The same run reads the same on the Runs page under every project filter and on its project's page: the row shows the run's own title and
// agent name. Its "Run N" number shows only on the whole, unfiltered list, counted from the oldest run, so no filter gives it another one.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "../projects/ProjectScreen.js";
import { DELETED_PROJECT, NO_PROJECT, RunsScreen } from "./RunsSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const CREATED = "2026-11-19T10:00:00.000Z";
const item = (id: string, project: string | null): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null,
  threadId: null, entryId: "support", project
});
// Newest first, as the server sends them.
const RUNS = [item("run_aaaabbbb", "proj_1"), item("run_ccccdddd", null), item("run_eeeeffff", "proj_gone"), item("run_gggghhhh", "proj_1")];
const PROJECT = { protocol: "studio-project/1", id: "proj_1", name: "Support", description: null, createdAt: CREATED, actor: "a", runCount: 2, lastRunAt: CREATED };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/projects/proj_1") return json(200, PROJECT);
  if (url.pathname === "/studio/v1/projects") return json(200, { protocol: "studio-project/1", items: [PROJECT], nextCursor: null });
  if (url.pathname === "/studio/v1/runs") {
    const wanted = url.searchParams.get("project");
    const runs = RUNS.filter((run) => wanted === null || run.project === wanted);
    return json(200, { runs, total: runs.length, nextOffset: null });
  }
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (run !== null) {
    const found = RUNS.find((r) => r.id === run[1]);
    if (found !== undefined) return json(200, { ...found, startedAt: CREATED, endedAt: CREATED, output: null, supersteps: 0, checkpoints: [], steps: [] });
  }
  if (url.pathname === "/studio/v1/entries") return json(200, { entries: [{ id: "support", kind: "graph", label: "Support" }] });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 12; i++) await host!.settle(); };
const text = (node: unknown) => renderToStaticMarkup(node as never).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const runId = (row: unknown) => String(((row as { props: Record<string, unknown> }).props)["data-run-id"]);

/** Run id to the words its row shows, minus the time and status, on the Runs page with this project filter. */
async function runsPage(project: string): Promise<Map<string, string>> {
  host?.unmount();
  host = new ActionHost(() => <RunsScreen navigate={vi.fn()} project={project} readOnly />);
  await settle();
  return new Map(controls(host.tree, "runs-row").map((row) => [runId(row), text(row)]));
}
async function projectPage(): Promise<Map<string, string>> {
  host?.unmount();
  host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
  await settle();
  return new Map(controls(host.tree, "project-run").map((row) => [runId(row), text(row)]));
}

beforeEach(() => { vi.stubGlobal("location", { hash: "" }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("one stable title per run", () => {
  it("numbers a run only on the whole list, and no filter or project page gives it another number", async () => {
    const all = await runsPage("");
    expect([...all.values()].map((words) => words.match(/\bRun \d+\b/g))).toEqual([["Run 4"], ["Run 3"], ["Run 2"], ["Run 1"]]);
    const views = [await runsPage("proj_1"), await runsPage(NO_PROJECT), await runsPage(DELETED_PROJECT), await projectPage()];
    expect(views.map((view) => view.size)).toEqual([2, 1, 1, 2]);
    for (const view of views) for (const words of view.values()) expect(words.match(/\bRun \d+\b/g)).toBeNull();
  });

  it("names the run the same, with the same agent name, unfiltered, filtered by its project and on the project page", async () => {
    const all = await runsPage(""), filtered = await runsPage("proj_1");
    const page = await projectPage();
    for (const id of ["run_aaaabbbb", "run_gggghhhh"]) {
      const title = id.slice(-8);
      expect(all.get(id)).toContain(`Run ${title}`);
      expect(filtered.get(id)).toContain(`Run ${title}`);
      expect(page.get(id)).toContain(`Run ${title}`);
      expect(controls(host!.tree, "project-run-agent").map((agent) => text(agent))).toEqual(["Support", "Support"]);
    }
  });
});
