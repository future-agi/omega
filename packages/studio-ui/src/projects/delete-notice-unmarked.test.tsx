// The notice after a delete names the project, offers Undo and links to the Deleted project filter. The server marks the runs, so the
// notice is the same whatever this browser's storage does, and the delete writes nothing there.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { deletedWords } from "./project-words.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
let full = false;
beforeEach(() => {
  fresh(); store.clear(); full = false;
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error("quota"); store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null
  } });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const settle = async () => { for (let turn = 0; turn < 6; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };

const deleteDoomed = async () => {
  fixture.projects = [project("proj_1", "Doomed", { runCount: 2 })];
  fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1")];
  host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle();
  click(host, "project-delete");
  click(host, "project-delete-yes");
  await settle();
  const notice = controls(host.tree, "projects-notice")[0];
  expect(notice !== undefined, "a notice shows after the delete").toBe(true);
  return renderToStaticMarkup(notice!);
};

describe("the delete notice does not depend on this browser's storage", () => {
  it("the notice names the project and nothing of where the runs are kept", () => {
    for (const runCount of [1, 2, null as unknown as number]) {
      const words = deletedWords(project("p", "Doomed", { runCount }));
      expect(words).toBe("Deleted the project Doomed.");
    }
  });

  it("a failing run list does not change the notice or its Deleted project link", async () => {
    fixture.failures.set("GET /studio/v1/runs", { status: 500, code: "internal", message: "store down" });
    const text = await deleteDoomed();
    expect(text).toContain("Deleted the project Doomed.");
    expect(controls(host!.tree, "projects-deleted-runs").length, "links to the Deleted project filter").toBe(1);
  });

  it("a storage that will not keep anything still gives the Deleted project link, and nothing is written", async () => {
    full = true;
    await deleteDoomed();
    expect(controls(host!.tree, "projects-deleted-runs").length, "links to the Deleted project filter").toBe(1);
    expect(store.size).toBe(0);
  });

  it("the notice links to the Deleted project filter and offers Undo", async () => {
    await deleteDoomed();
    expect(controls(host!.tree, "projects-deleted-runs").length, "links to the Deleted project filter").toBe(1);
    expect(controls(host!.tree, "project-undo-delete").length, "offers Undo").toBe(1);
  });
});
