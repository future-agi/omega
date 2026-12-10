// A run joins a tracing project: the Run settings picker, the run request, the Run record's link and the Runs sheet's filter and column.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunsSheet } from "../runs/RunsSheet.js";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { DEFAULT_RUN_OPTIONS, runOptionsNote, runProjectOf } from "../run-options/run-options.js";
import { RunOptionsSheet } from "../run-options/RunOptionsSheet.js";
import { entryRunBody } from "../threads/run-target.js";
import { RunProjectLink } from "./RunProjectLink.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => { vi.stubGlobal("document", { activeElement: null }); fresh(); fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Nightly evals")]; });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the run request", () => {
  it("carries the project's name only when one is chosen", () => {
    const target = { kind: "stateless" } as const;
    expect(entryRunBody("agent", "hi", target, {})).not.toHaveProperty("project");
    expect(entryRunBody("agent", "hi", target, { project: undefined })).not.toHaveProperty("project");
    expect(entryRunBody("agent", "hi", target, { project: "Support triage" })).toMatchObject({ project: "Support triage" });
  });
  it("runProjectOf is the chosen name, or nothing for the default", () => {
    expect(runProjectOf(DEFAULT_RUN_OPTIONS)).toBeUndefined();
    expect(runProjectOf({ ...DEFAULT_RUN_OPTIONS, project: "" })).toBeUndefined();
    expect(runProjectOf({ ...DEFAULT_RUN_OPTIONS, project: "Support triage" })).toBe("Support triage");
  });
  it("the run note says which project the next turns go to", () => {
    expect(runOptionsNote(DEFAULT_RUN_OPTIONS)).toBeUndefined();
    expect(runOptionsNote({ ...DEFAULT_RUN_OPTIONS, project: "Support triage" })).toBe("New runs go to Support triage");
  });
});

describe("Run settings picker", () => {
  const mountSheet = async (onDone = vi.fn(), value = DEFAULT_RUN_OPTIONS) => {
    host = new ActionHost(() => <RunOptionsSheet value={value} onDone={onDone} close={vi.fn()} />);
    await host.settle();
    return onDone;
  };
  it("offers no project and each project by name", async () => {
    await mountSheet();
    expect(controls(host!.tree, "option-project")).toHaveLength(1);
    expect(html()).toContain("No project");
    expect(html()).toContain("Support triage");
    expect(html()).toContain("Nightly evals");
  });
  it("Done hands back the chosen project's name", async () => {
    const onDone = await mountSheet();
    change(host!, "option-project", "Nightly evals");
    const form = controls(host!.tree, "run-options-sheet")[0] as unknown as { props: { onSubmit: (event: { preventDefault(): void }) => void } };
    form.props.onSubmit({ preventDefault: () => undefined });
    expect(onDone.mock.calls[0]![0]).toMatchObject({ project: "Nightly evals" });
  });
  it("keeps a chosen project that the list does not show (it may have been deleted) so the person sees it", async () => {
    await mountSheet(vi.fn(), { ...DEFAULT_RUN_OPTIONS, project: "Old project" });
    expect(html()).toContain("Old project");
  });
  it("says in words when the projects cannot be listed, and still lets the run settings be saved", async () => {
    fixture.failures.set("GET /studio/v1/projects", { status: 500, code: "internal", message: "store down" });
    await mountSheet();
    expect(html()).toContain("Couldn&#x27;t read the projects: store down");
    expect(controls(host!.tree, "run-options-done")).toHaveLength(1);
  });
});

describe("the project on a run", () => {
  const mountLink = async (runId: string, label?: string) => {
    host = new ActionHost(() => <RunProjectLink runId={runId} {...(label === undefined ? {} : { label })} />);
    // Three reads in a row (the run, the list it is in, the project): each needs its own turns.
    for (let turn = 0; turn < 6; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
  };
  it("is a link to the project's page, by the project's name", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_2")];
    await mountLink("run_a");
    expect(controls(host!.tree, "run-project-link")).toHaveLength(1);
    expect(html()).toContain('href="#/projects/proj_2"');
    expect(html()).toContain("Nightly evals");
    expect(html()).toContain("Project");
  });
  it("says Recorded in <name> when the chat bar gives that label", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_2")];
    await mountLink("run_a", "Recorded in");
    expect(html()).toContain("Recorded in");
    expect(html()).toContain("Nightly evals");
    expect(html()).not.toContain(">Project ");
  });
  it("draws nothing for a run with no project", async () => {
    fixture.runs = [runItem("run_a", "succeeded", null)];
    await mountLink("run_a");
    expect(controls(host!.tree, "run-project-link")).toHaveLength(0);
    expect(html()).toBe("");
  });
  it("draws nothing when the project cannot be read (a caller's scope may not cover it)", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_gone")];
    await mountLink("run_a");
    expect(html()).toBe("");
  });
});

describe("Runs sheet", () => {
  const mountRuns = async () => {
    // The registered drawer loads the sheet on demand; the sheet itself is mounted here.
    const Drawer = RunsSheet;
    host = new ActionHost(() => <Drawer close={vi.fn()} />);
    await host.settle();
  };
  const listed = () => controls(host!.tree, "runs-row").map((row) => String((row.props as Record<string, unknown>)["data-run-id"]));
  it("shows each run's project by name, and nothing for a run with none", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", null)];
    await mountRuns();
    expect(controls(host!.tree, "runs-row-project")).toHaveLength(1);
    expect(html()).toContain("Support triage");
  });
  it("filters by project, sending ?project=, and by All projects sends none", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_2"), runItem("run_c", "succeeded", null)];
    await mountRuns();
    expect(listed()).toEqual(["run_a", "run_b", "run_c"]);
    change(host!, "runs-project", "proj_2");
    await host!.settle();
    expect(listed()).toEqual(["run_b"]);
    const last = fixture.calls.filter((call) => call.url.pathname === "/studio/v1/runs").at(-1)!;
    expect(last.url.searchParams.get("project")).toBe("proj_2");
    change(host!, "runs-project", "");
    await host!.settle();
    expect(listed()).toHaveLength(3);
    expect(fixture.calls.filter((call) => call.url.pathname === "/studio/v1/runs").at(-1)!.url.searchParams.has("project")).toBe(false);
  });
});
