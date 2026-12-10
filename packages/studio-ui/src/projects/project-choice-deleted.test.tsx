// No copy of a deleted project's name outlives it in this browser: deleting a project on the Projects page drops every kept Run choice that
// names it (each agent's and the next-run one), and a project list that loads without a name drops every kept choice naming it, including
// those of agents not opened again. Deterministic fake-server and storage checks; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { keepProject, keepProjectForNextRuns, readKeptProject } from "./project-choice-store.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
beforeEach(() => {
  fresh(); store.clear();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); }, get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null } });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const mount = async () => { host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle(); };
const holding = (name: string) => [...store].filter(([, value]) => value === name).map(([key]) => key);

describe("a kept Run choice naming a deleted project", () => {
  it("is dropped for every agent and for next runs when the project is deleted here", async () => {
    fixture.projects = [project("proj_1", "Checkout QA"), project("proj_2", "Support triage")];
    keepProjectForNextRuns("Checkout QA");
    keepProject("billing", "");
    keepProject("support", "Checkout QA");
    keepProject("triage", "Support triage");
    await mount();
    expect(holding("Checkout QA"), "the choices are kept while the project is live").toHaveLength(2);
    click(host!, "project-delete");
    click(host!, "project-delete-yes");
    await host!.settle(); await host!.settle();
    expect(holding("Checkout QA")).toEqual([]);
    expect(readKeptProject("support")).toBe("");
    expect(readKeptProject("billing")).toBe("");
    expect(readKeptProject("never-opened")).toBe("");
    expect(readKeptProject("triage"), "a choice naming a live project stays").toBe("Support triage");
  });

  it("is dropped for every agent and for next runs when the project list loads without it", async () => {
    fixture.projects = [project("proj_2", "Support triage")];
    keepProjectForNextRuns("Deleted elsewhere");
    keepProject("billing", "");
    keepProject("never-opened", "Deleted elsewhere");
    keepProject("triage", "Support triage");
    await mount();
    expect(holding("Deleted elsewhere")).toEqual([]);
    expect(readKeptProject("never-opened")).toBe("");
    expect(readKeptProject("billing")).toBe("");
    expect(readKeptProject("support")).toBe("");
    expect(readKeptProject("triage")).toBe("Support triage");
  });
});
