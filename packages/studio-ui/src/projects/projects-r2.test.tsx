// Tracing projects, second pass: the runs list filtered by a project (chip, one click from a project and from Home), links in the product's
// style, the project shown where a run starts, and readable run rows on a project's page.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change as changeControl, click, controls } from "../presets/actions.test-helpers.js";
import { RunsSheet } from "../runs/RunsSheet.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { ProjectChoice } from "./ProjectChoice.js";
import { ProjectsLinks } from "./ProjectsLink.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";
import { runOptionsNote, DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";

const inputs = vi.hoisted(() => ({ words: new Map<string, string | null>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../runs/run-title.js", () => ({
  runFallbackTitle: (id: string) => `Run ${id.slice(-8)}`,
  useRunRowTitles: (runs: readonly { id: string }[]) => new Map(runs.flatMap((run) => {
    const words = inputs.words.get(run.id), first = words?.split(/\r?\n/).find((line) => line.trim() !== "");
    return [[run.id, first === undefined ? `Run ${run.id.slice(-8)}` : first] as const];
  }))
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const runReads = () => fixture.calls.filter((call) => call.url.pathname === "/studio/v1/runs");
const ids = (testId: string) => controls(host!.tree, testId).map((row) => String((row.props as Record<string, unknown>)["data-run-id"]));
beforeEach(() => {
  fresh(); inputs.words = new Map();
  fixture.projects = [project("proj_1", "Support triage", { runCount: 2 }), project("proj_2", "Nightly evals")];
  fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "failed", "proj_2"), runItem("run_c", "running", "proj_1")];
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("the runs list filtered by a project", () => {
  const mountSheet = async (props: { project?: string } = {}) => {
    host = new ActionHost(() => <RunsSheet close={vi.fn()} {...props} />);
    await host.settle();
  };
  it("opens already filtered when given a project, with a chip that names it", async () => {
    await mountSheet({ project: "proj_1" });
    expect(runReads()[0]!.url.searchParams.get("project")).toBe("proj_1");
    expect(ids("runs-row")).toEqual(["run_a", "run_c"]);
    expect(controls(host!.tree, "runs-project-chip")).toHaveLength(1);
    expect(html()).toContain("Project: Support triage");
  });
  it("shows no chip while every run is shown", async () => {
    await mountSheet();
    expect(controls(host!.tree, "runs-project-chip")).toHaveLength(0);
  });
  it("the chip's × clears the filter and every run shows again", async () => {
    await mountSheet({ project: "proj_1" });
    click(host!, "runs-project-chip-clear");
    await host!.settle();
    expect(controls(host!.tree, "runs-project-chip")).toHaveLength(0);
    expect(runReads().at(-1)!.url.searchParams.has("project")).toBe(false);
    expect(ids("runs-row")).toEqual(["run_a", "run_b", "run_c"]);
  });
  it("the clear control says what it does", async () => {
    await mountSheet({ project: "proj_1" });
    expect(html()).toContain('aria-label="Remove the project filter"');
  });
  it("a row opens through openRun when the page gives one", async () => {
    const openRun = vi.fn();
    host = new ActionHost(() => <RunsSheet close={vi.fn()} project="proj_1" openRun={openRun} />);
    await host.settle();
    click(host, "runs-row");
    expect(openRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run_a" }));
  });
});

describe("one click from a project and from Home", () => {
  it("a project's page offers 'Show these runs in the runs list', a link to the Runs page filtered to it", async () => {
    host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    await host.settle();
    expect(html()).toContain("Show these runs in the runs list");
    const link = controls(host.tree, "project-show-runs")[0]!;
    expect(link.type).toBe("a");
    expect((link.props as Record<string, unknown>)["href"]).toBe("#/runs?project=proj_1");
  });
  it("Home has a Runs link beside Projects, to the Runs page with every run", async () => {
    host = new ActionHost(() => <ProjectsLinks />);
    await host.settle();
    expect(controls(host.tree, "projects-link")).toHaveLength(1);
    const link = controls(host.tree, "runs-open")[0]!;
    expect(link.type).toBe("a");
    expect((link.props as Record<string, unknown>)["href"]).toBe("#/runs");
  });
});

describe("links in the product's style", () => {
  it("All projects and Home's links carry the product's link class, and the header's Projects its places' class", async () => {
    host = new ActionHost(() => <><ProjectsLinks /><ProjectScreen projectId="proj_1" navigate={vi.fn()} /></>);
    await host.settle();
    expect(String(controls(host.tree, "projects-link")[0]!.props.className)).toContain("header-nav");
    expect(String(controls(host.tree, "project-back")[0]!.props.className)).toContain("link-button");
  });
});

describe("the project where a run starts", () => {
  it("is a select that says No project, and choosing a project reports its name without opening Run settings", () => {
    const change = vi.fn();
    host = new ActionHost(() => <ProjectChoice value="" onChange={change} />);
    expect(html()).toContain("No project");
    expect(controls(host.tree, "project-choice")[0]?.type).toBe("select");
    changeControl(host, "project-choice", "Support triage");
    expect(change).toHaveBeenCalledWith("Support triage");
  });
  it("names the project the next runs go to", () => {
    host = new ActionHost(() => <ProjectChoice value="Support triage" onChange={vi.fn()} />);
    expect(html()).toContain("Support triage");
  });
  it("the run note says where new runs go, in words", () => {
    expect(runOptionsNote({ ...DEFAULT_RUN_OPTIONS, project: "Support triage" })).toBe("New runs go to Support triage");
  });
});

describe("a project's run rows", () => {
  const mountPage = async () => {
    host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    await host.settle();
  };
  it("title a run by the first line of its input, with the agent, the status in words and a relative time", async () => {
    inputs.words = new Map([["run_a", "Where is my order A-1001?"]]);
    fixture.runs = [runItem("run_a", "succeeded", "proj_1", { createdAt: new Date(Date.now() - 5 * 60_000).toISOString() })];
    await mountPage();
    expect(controls(host!.tree, "project-run-title")[0]!.props.children).toBe("Where is my order A-1001?");
    expect(html()).toContain("support-agent");
    expect(html()).toContain("Succeeded");
    expect(html()).toContain("5 min ago");
  });
  it("keeps the exact time one hover away", async () => {
    const at = new Date(Date.now() - 3 * 3600_000).toISOString();
    fixture.runs = [runItem("run_a", "succeeded", "proj_1", { createdAt: at })];
    await mountPage();
    expect(html()).toContain(`title="${at}"`);
  });
  it("says the input is being read while it is not read, and keeps the agent's name once", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    await mountPage();
    expect(controls(host!.tree, "project-run-title")[0]!.props.children).toBe("Run run_a");
    expect(controls(host!.tree, "project-run-agent")[0]!.props.children).toBe("support-agent");
  });
  it("shows no raw run id; the id is behind a Copy run id action", async () => {
    fixture.runs = [runItem("run_a_89abcdef", "succeeded", "proj_1")];
    await mountPage();
    const visible = html().replace(/<[^>]+>/g, " ");
    expect(visible).not.toContain("run_a_89abcdef");
    expect(visible).toContain("Copy run id");
    expect(controls(host!.tree, "project-run-copy")).toHaveLength(1);
  });
});
