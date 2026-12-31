// The delete confirm says how many runs a project holds and that they stay; confirming keeps nothing in this browser (the server marks the runs).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { deleteConfirmWords } from "./project-words.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";
import { deletedProjectOf } from "./was-in.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const store = new Map<string, string>();
beforeEach(() => {
  fresh(); store.clear();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); }, get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null } });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const mount = async () => { host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle(); };
const deleted = () => fixture.calls.filter((call) => call.method === "DELETE");

describe("deleteConfirmWords", () => {
  it("names the count and the was-in mark", () => {
    expect(deleteConfirmWords(project("p", "Checkout QA", { runCount: 2 }))).toBe('Delete Checkout QA? Its 2 runs are kept and show "Was in Checkout QA (deleted)" for 10 minutes, in which you can undo it; after that they have no project.');
    expect(deleteConfirmWords(project("p", "Checkout QA", { runCount: 1 }))).toBe('Delete Checkout QA? Its 1 run is kept and shows "Was in Checkout QA (deleted)" for 10 minutes, in which you can undo it; after that it has no project.');
    expect(deleteConfirmWords(project("p", "Checkout QA", { runCount: 0 }))).toBe("Delete Checkout QA? It holds no runs.");
  });
  it("keeps a sentence without the count when the count is unknown", () => {
    const words = deleteConfirmWords(project("p", "Checkout QA", { runCount: null as unknown as number }));
    expect(words).toBe('Delete Checkout QA? Its runs are kept and show "Was in Checkout QA (deleted)" for 10 minutes, in which you can undo it; after that they have no project.');
    expect(words).not.toMatch(/holds/);
  });
});

describe("deleting a project with runs", () => {
  it("the confirm says 2 runs and was in Checkout QA", async () => {
    fixture.projects = [project("proj_1", "Checkout QA", { runCount: 2 })];
    await mount();
    click(host!, "project-delete");
    expect(html()).toContain("2 runs");
    expect(html()).toContain("Was in Checkout QA (deleted)");
  });
  it("confirming keeps nothing in this browser, and the server marks the runs with the deleted project", async () => {
    fixture.projects = [project("proj_1", "Checkout QA", { runCount: 2 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1"), runItem("run_c", "succeeded", null)];
    await mount();
    click(host!, "project-delete");
    click(host!, "project-delete-yes");
    await host!.settle(); await host!.settle();
    expect(deleted()).toHaveLength(1);
    expect(store.size).toBe(0);
    expect(fixture.calls.some((call) => call.method === "GET" && call.url.pathname === "/studio/v1/runs")).toBe(false);
    const listed = (await (await import("./projects.test-helpers.js")).api.listRuns()).runs;
    expect(listed.map((run) => deletedProjectOf(run))).toEqual(["Checkout QA", "Checkout QA", undefined]);
  });
  it("a failing run list does not stop the delete", async () => {
    fixture.projects = [project("proj_1", "Checkout QA", { runCount: 2 })];
    fixture.failures.set("GET /studio/v1/runs", { status: 500, code: "internal", message: "store down" });
    await mount();
    click(host!, "project-delete");
    click(host!, "project-delete-yes");
    await host!.settle(); await host!.settle();
    expect(deleted()).toHaveLength(1);
    expect(controls(host!.tree, "project-row")).toHaveLength(0);
  });
});
