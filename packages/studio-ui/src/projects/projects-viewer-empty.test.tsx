// The Projects page and a project's page with nothing in them, for a caller whose list refuses making the thing the empty words
// invite (a viewer): they say what he can do there (open what is listed) instead of "Make one, then …" or "Choose it when you send a
// run, then run an agent". A caller who may create projects or run keeps the invite. Deterministic component render against a fake
// Studio server; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { JOIN_EMPTY_WORDS, PROJECT_RUNS_EMPTY_WORDS } from "./project-words.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fakeConnection, fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
let may: string[] | undefined;
beforeEach(() => {
  fresh(); fixture.projects = [];
  vi.spyOn(fakeConnection, "info", "get").mockImplementation(() => ({ store: { deletesRuns: true }, ...(may === undefined ? {} : { caller: { may } }) }) as never);
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });
const html = async (render: () => JSX.Element) => {
  host = new ActionHost(render);
  for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
  return renderToStaticMarkup(host.tree).replace(/&#x27;/g, "'");
};
const projectsEmpty = (page: string) => /data-testid="projects-empty"[^>]*>([\s\S]*?)<\/section>/.exec(page)?.[1] ?? "";

describe("no projects yet", () => {
  it("a viewer is told he can open the projects made here, never to make one", async () => {
    may = [];
    const empty = projectsEmpty(await html(() => <ProjectsScreen navigate={vi.fn()} />));
    expect(empty).toContain("No tracing projects yet.");
    expect(empty).toContain('data-testid="projects-empty-reader">When one is made, you can open it here and read the runs recorded into it.</p>');
    expect(empty).not.toContain("Make one");
  });

  it("a caller who may create projects, or a page with no list, keeps the invite", async () => {
    for (const list of [["projects:create"], undefined]) {
      may = list;
      expect(projectsEmpty(await html(() => <ProjectsScreen navigate={vi.fn()} />))).toContain(JOIN_EMPTY_WORDS);
      host?.unmount(); host = undefined;
    }
  });
});

describe("a project with no runs", () => {
  it("a viewer is told its runs are listed here to open, with no instruction to send one", async () => {
    may = [];
    fixture.projects = [project("proj_1", "Support triage")];
    const page = await html(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    const line = /data-testid="project-runs-empty">([\s\S]*?)<\/p>/.exec(page)?.[1] ?? "";
    expect(line).toBe("No runs in this project yet. Runs recorded into it are listed here for you to open.");
    expect(page).not.toContain("then run an agent");
  });

  it("a caller who may run keeps the instruction and the link to the agents", async () => {
    may = ["run"];
    fixture.projects = [project("proj_1", "Support triage")];
    const page = await html(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    expect(page).toContain(PROJECT_RUNS_EMPTY_WORDS);
    expect(page).toContain('data-testid="project-runs-empty-action"');
  });
});
