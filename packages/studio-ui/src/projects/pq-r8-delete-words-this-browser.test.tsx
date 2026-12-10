// The delete words say what every browser shows: a deleted project's runs are kept, and the server marks them "Was in <project> (deleted)",
// so the Runs page lists them under Deleted project.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { deleteConfirmWords, deletedWords } from "./project-words.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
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
const settle = async () => { for (let turn = 0; turn < 6; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };

const counts = [1, 2, 1500, null as unknown as number];

describe("deleting a project says how its runs show, the same in every browser", () => {
  it("the confirm leads with the runs being kept and names their mark, without this browser or No project", () => {
    for (const runCount of counts) {
      const words = deleteConfirmWords(project("p", "Doomed", { runCount }));
      expect(words).toMatch(/runs? (is|are) kept/);
      expect(words).toContain('"Was in Doomed (deleted)"');
      expect(words).not.toMatch(/this browser|other browsers|No project|only/);
    }
  });

  it("the notice after the delete is one sentence that names the project", () => {
    for (const runCount of counts) expect(deletedWords(project("p", "Doomed", { runCount }))).toBe("Deleted the project Doomed.");
  });

  it("the card's count under an open confirm stays the plain count", async () => {
    fixture.projects = [project("proj_1", "Doomed", { runCount: 2 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
    click(host, "project-delete");
    expect(renderToStaticMarkup(controls(host.tree, "project-count")[0]!)).toContain(">2 runs<");
  });

  it("the notice after the delete links to the Runs page's Deleted project filter", async () => {
    fixture.projects = [project("proj_1", "Doomed", { runCount: 2 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1")];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    await settle();
    const link = controls(host.tree, "projects-deleted-runs")[0];
    expect(link).toBeDefined();
    expect(renderToStaticMarkup(link!)).toContain('href="#/runs?project=deleted"');
  });

  it("a delete of a project with no runs has no link to the Deleted project filter", async () => {
    fixture.projects = [project("proj_1", "Empty", { runCount: 0 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    await settle();
    expect(controls(host.tree, "projects-notice")).toHaveLength(1);
    expect(controls(host.tree, "projects-deleted-runs")).toHaveLength(0);
  });
});
