// One project's page: its runs (the runs list filtered by the project), with a link back to the Projects page.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const inputs = vi.hoisted(() => ({ words: new Map<string, string | null>() }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => inputs.words }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
async function mount(projectId = "proj_1") {
  host = new ActionHost(() => <ProjectScreen projectId={projectId} navigate={vi.fn()} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const rowIds = () => controls(host!.tree, "project-run").map((row) => String((row.props as Record<string, unknown>)["data-run-id"]));
beforeEach(() => { fresh(); inputs.words = new Map(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("project page", () => {
  it("shows the project's name and description and links back to Projects", async () => {
    fixture.projects = [project("proj_1", "Support triage", { description: "Help desk tickets", runCount: 2 })];
    await mount();
    expect(html()).toMatch(/<h1[^>]*>Support triage<\/h1>/);
    expect(html()).toContain("Help desk tickets");
    expect(html()).toMatch(/<a[^>]*href="#\/projects"[^>]*>/);
    expect(controls(host!.tree, "project-back")).toHaveLength(1);
  });

  it("lists only the runs recorded into the project, asking the server with ?project=", async () => {
    fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Evals")];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "failed", "proj_2"), runItem("run_c", "running", "proj_1"), runItem("run_d", "succeeded", null)];
    await mount();
    expect(rowIds()).toEqual(["run_a", "run_c"]);
    const reads = fixture.calls.filter((call) => call.url.pathname === "/studio/v1/runs");
    expect(reads).toHaveLength(1);
    expect(reads[0]!.url.searchParams.get("project")).toBe("proj_1");
  });

  it("links each run to its conversation, or to its agent when it has none", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1", { threadId: null })];
    await mount();
    const text = html();
    expect(text).toContain('href="#/t/thread-run_a?run=run_a"');
    expect(text).toContain('href="#/e/support-agent?run=run_b&amp;view=graph"');
  });

  it("says when the project has no runs yet", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    await mount();
    expect(controls(host!.tree, "project-runs-empty")).toHaveLength(1);
    expect(html()).toContain("No runs in this project yet");
  });

  it("pages the runs with Load more", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    fixture.runs = Array.from({ length: 55 }, (_, index) => runItem(`run_${String(index).padStart(2, "0")}`, "succeeded", "proj_1"));
    await mount();
    expect(rowIds()).toHaveLength(50);
    click(host!, "project-runs-more");
    await host!.settle();
    expect(rowIds()).toHaveLength(55);
    expect(controls(host!.tree, "project-runs-more")).toHaveLength(0);
  });

  it("says a project that is gone is gone, and links back", async () => {
    await mount("proj_missing");
    expect(controls(host!.tree, "project-missing")).toHaveLength(1);
    expect(html()).toContain("This project was not found. It may have been deleted.");
    expect(controls(host!.tree, "project-back")).toHaveLength(1);
  });

  it("says in words when the runs cannot be read", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    fixture.failures.set("GET /studio/v1/runs", { status: 500, code: "internal", message: "the run store is unavailable" });
    await mount();
    expect(html()).toContain("Couldn&#x27;t read the runs: the run store is unavailable");
  });
});
