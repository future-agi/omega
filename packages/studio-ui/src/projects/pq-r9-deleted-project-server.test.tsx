// A deleted project's runs are marked by the server (`deletedProject` on the run), not by this browser: any browser says
// "Was in <name> (deleted)". Deleting offers Undo, which asks the server to restore the project and its runs.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { RunProjectLink } from "./RunProjectLink.js";
import { deleteConfirmWords } from "./project-words.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
beforeEach(() => {
  fresh(); store.clear();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null
  } });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const settle = async () => { for (let turn = 0; turn < 8; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
const html = () => renderToStaticMarkup(host!.tree);

describe("a deleted project, as the server marks it", () => {
  it("a run the server marks with deletedProject says Was in <name> (deleted), with nothing in this browser's storage", async () => {
    fixture.runs = [runItem("run_a", "succeeded", null, { deletedProject: { id: "proj_1", name: "Billing triage" } } as never)];
    host = new ActionHost(() => <RunProjectLink runId="run_a" />); await settle();
    expect(controls(host.tree, "run-project-was-in")).toHaveLength(1);
    expect(html()).toContain("Was in Billing triage (deleted)");
    expect(html()).not.toContain("this browser");
    expect(store.size).toBe(0);
  });

  it("the confirm is one short sentence, and the card keeps its plain count while it is open", async () => {
    expect(deleteConfirmWords(project("p", "Billing triage", { runCount: 2 }))).toBe('Delete Billing triage? Its 2 runs are kept and show "Was in Billing triage (deleted)" for 10 minutes, in which you can undo it; after that they have no project.');
    fixture.projects = [project("proj_1", "Billing triage", { runCount: 2 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await settle();
    click(host, "project-delete");
    expect(html()).not.toContain("runs kept");
    expect(renderToStaticMarkup(controls(host.tree, "project-count")[0]!)).toContain("2 runs");
  });

  it("Undo after a delete restores the project and its runs, and the delete keeps no mark in this browser", async () => {
    fixture.projects = [project("proj_1", "Billing triage", { runCount: 2 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1")];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    await settle();
    expect(store.size).toBe(0);
    expect(renderToStaticMarkup(controls(host.tree, "projects-notice")[0]!)).toContain("Deleted the project Billing triage.");
    click(host, "project-undo-delete");
    await settle();
    expect(fixture.calls.some((call) => call.method === "POST" && call.url.pathname === "/studio/v1/projects/proj_1/restore")).toBe(true);
    expect(renderToStaticMarkup(controls(host.tree, "projects-notice")[0]!)).toContain("Restored Billing triage and its runs.");
    expect(controls(host.tree, "project-row")).toHaveLength(1);
  });

  it("Undo when a live project took the name says the name is taken", async () => {
    fixture.projects = [project("proj_1", "Billing triage", { runCount: 0 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    await settle();
    fixture.projects = [project("proj_2", "Billing triage")];
    click(host, "project-undo-delete");
    await settle();
    expect(renderToStaticMarkup(controls(host.tree, "projects-notice")[0]!)).toContain("name Billing triage is taken");
  });
});
