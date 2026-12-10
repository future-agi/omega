// Every delete word says the same true thing: a deleted project's runs stay, and the server marks them "Was in <project> (deleted)"
// in every browser.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { deleteConfirmWords } from "./project-words.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { RunProjectLink } from "./RunProjectLink.js";
import { fixture, fresh, goneFrom, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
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

describe("the words of deleting a project", () => {
  it("the confirm says the runs stay, marked with the deleted project, and says nothing of this browser", () => {
    for (const runCount of [1, 2, 1500, null as unknown as number]) {
      const words = deleteConfirmWords(project("p", "Doomed project", { runCount }));
      expect(words).toMatch(/runs? (is|are) kept/);
      expect(words).toContain('"Was in Doomed project (deleted)"');
      expect(words).not.toContain("this browser");
      expect(words).not.toContain("No project");
      expect(words).not.toMatch(/deleted with/i);
      expect(words.match(/[.?!]/g)).toHaveLength(2);
    }
  });

  it("the card under an open confirm keeps its plain count, and says nothing of the runs going", async () => {
    fixture.projects = [project("proj_1", "Doomed project", { runCount: 2 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
    click(host, "project-delete");
    expect(html()).not.toMatch(/deleted with/i);
    const card = renderToStaticMarkup(controls(host.tree, "project-count")[0]!);
    expect(card).toContain("2 runs");
    expect(card).not.toContain("kept");
  });

  it("the toast after the delete names the project and offers Undo", async () => {
    fixture.projects = [project("proj_1", "Doomed project", { runCount: 2 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1")];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    await settle();
    const notice = renderToStaticMarkup(controls(host.tree, "projects-notice")[0]!);
    expect(notice).toContain("Deleted the project Doomed project.");
    expect(controls(host.tree, "project-undo-delete")).toHaveLength(1);
    expect(notice).not.toContain("this browser");
  });

  it("a run's Was in mark says the project was deleted, not where it is remembered", async () => {
    fixture.runs = [runItem("run_a", "succeeded", null, goneFrom("proj_1", "Doomed project"))];
    host = new ActionHost(() => <RunProjectLink runId="run_a" />);
    await settle();
    expect(html()).toContain("Was in Doomed project (deleted)");
    expect(html()).not.toContain("this browser");
  });
});
