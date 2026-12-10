// The run count on the Projects list and on a project's page is a link, not plain text.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map<string, string | null>() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => { fresh(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("project run count as a link", () => {
  it("projects list shows each project's run count as an anchor with a destination", async () => {
    fixture.projects = [project("proj_2", "Nightly evals", { runCount: 1 })];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />);
    await host.settle();
    expect(html()).toMatch(/<a [^>]*href="[^"]+"[^>]*>1 run<\/a>/);
  });

  it("project page shows the run count as an anchor with a destination", async () => {
    fixture.projects = [project("proj_2", "Nightly evals", { runCount: 1 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_2")];
    host = new ActionHost(() => <ProjectScreen projectId="proj_2" navigate={vi.fn()} />);
    await host.settle();
    expect(html()).toMatch(/<a [^>]*href="[^"]+"[^>]*>1 run<\/a>/);
  });
});
