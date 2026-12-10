// The Projects page: the list, its empty, loading and error states, and the counts a scoped caller does not get.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls, deferred } from "../presets/actions.test-helpers.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { connectionState, fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
async function mount() {
  host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => { fresh(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("Projects page", () => {
  it("says where a run joins a project: the toolbar above a chat, or next to Run on a workflow", async () => {
    fixture.projects = [];
    await mount();
    for (const words of ["in the toolbar above the conversation in a chat", "or next to Run on a workflow"]) expect(html()).toContain(words);
    expect(html()).not.toContain("in its Run settings");
  });

  it("says it is loading before the server answers, in words", async () => {
    const gate = deferred<void>();
    fixture.hold = gate.promise;
    await mount();
    expect(controls(host!.tree, "projects-loading")).toHaveLength(1);
    expect(html()).toContain("Loading projects");
    gate.resolve();
    await host!.settle();
    expect(controls(host!.tree, "projects-loading")).toHaveLength(0);
  });

  it("lists each project with its name, description, run count and last run time", async () => {
    fixture.projects = [
      project("proj_1", "Support triage", { description: "Tickets from the help desk", runCount: 12, lastRunAt: "2026-11-19T10:30:00.000Z" }),
      project("proj_2", "Nightly evals", { runCount: 1 }),
      project("proj_3", "Scratch", { runCount: 0 })
    ];
    await mount();
    expect(controls(host!.tree, "project-row").map((row) => (row.props as Record<string, unknown>)["data-project-id"])).toEqual(["proj_1", "proj_2", "proj_3"]);
    const text = html();
    expect(text).toContain("Support triage");
    expect(text).toContain("Tickets from the help desk");
    expect(text).toContain("12 runs");
    expect(text).toContain("1 run<");
    expect(text).toContain("2026-11-19T10:30:00.000Z");
    expect(text).toContain('href="#/projects/proj_1"');
    expect(text).toContain("No runs yet");
  });

  it("hides the counts and times when the server omits them (a scoped caller)", async () => {
    fixture.projects = [project("proj_1", "Support triage", { runCount: null, lastRunAt: null })];
    await mount();
    expect(controls(host!.tree, "project-count")).toHaveLength(0);
    expect(html()).not.toMatch(/\b0 runs\b|No runs yet/);
  });

  it("offers one action, New project, when there are no projects", async () => {
    await mount();
    expect(controls(host!.tree, "projects-empty")).toHaveLength(1);
    expect(html()).toContain("No tracing projects yet");
    expect(controls(host!.tree, "project-new")).toHaveLength(1);
    expect(controls(host!.tree, "project-row")).toHaveLength(0);
  });

  it("shows the server's answer in words when the list cannot be read", async () => {
    fixture.failures.set("GET /studio/v1/projects", { status: 500, code: "internal", message: "the project store is unavailable" });
    await mount();
    expect(controls(host!.tree, "projects-error")).toHaveLength(1);
    expect(html()).toContain("Couldn&#x27;t read the projects: the project store is unavailable");
    expect(controls(host!.tree, "projects-empty")).toHaveLength(0);
  });

  it("reads again when the connection is accepted again", async () => {
    await mount();
    const reads = () => fixture.calls.filter((call) => call.method === "GET" && call.url.pathname === "/studio/v1/projects").length;
    expect(reads()).toBe(1);
    connectionState.epoch = 1;
    host!.dirty = true; host!.render(); await host!.settle();
    expect(reads()).toBe(2);
  });

  it("has a page heading", async () => {
    await mount();
    expect(html()).toMatch(/<h1[^>]*>Projects<\/h1>/);
  });
});
