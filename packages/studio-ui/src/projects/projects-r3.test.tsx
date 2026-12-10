// Tracing projects, third pass: a project's runs read in its own page, rows that tell runs apart, Projects and Runs in the header, the name rule
// checked while typing, and targets of at least 44 px on a phone.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { Header } from "../app/Header.js";
import { RunsScreen, RunsSheet } from "../runs/RunsSheet.js";
import { parseRoute } from "../router/routes.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

const inputs = vi.hoisted(() => ({ words: new Map<string, string | null>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../runs/run-title.js", () => ({
  runFallbackTitle: (id: string) => `Run ${id.slice(-8)}`,
  useRunRowTitles: (runs: readonly { id: string }[]) => new Map(runs.flatMap((run) => {
    const words = inputs.words.get(run.id), first = words?.split(/\r?\n/).find((line) => line.trim() !== "");
    return [[run.id, first === undefined ? `Run ${run.id.slice(-8)}` : first] as const];
  }))
}));
// The Caller chip only draws behind omega serve; this page is not served, so its gate is not ready.
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(),
  useOptionalConnection: () => ({ ...useFakeConnection(), gate: { kind: "checking" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const rowTexts = () => controls(host!.tree, "project-run").map((row) => text(renderToStaticMarkup(row)));
beforeEach(() => {
  fresh(); inputs.words = new Map();
  fixture.projects = [project("proj_1", "Support triage", { runCount: 2 }), project("proj_2", "Nightly evals")];
});
afterEach(() => { host?.unmount(); host = undefined; });

async function mountProject() {
  host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
  await host.settle();
}

describe("a project's runs are read in the project's page", () => {
  it("offers the runs list as a secondary link after the project's own runs", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    await mountProject();
    const markup = html();
    expect(controls(host!.tree, "project-show-runs")).toHaveLength(1);
    expect(markup.indexOf('data-testid="project-show-runs"')).toBeGreaterThan(markup.indexOf('data-testid="project-run"'));
    expect(markup).toContain("Show these runs in the runs list");
  });

  it("titles the runs list opened from a project with the project's name", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    await mountProject();
    const route = parseRoute(String((controls(host!.tree, "project-show-runs")[0]!.props as Record<string, unknown>)["href"]));
    expect(route).toEqual({ kind: "runs", project: "proj_1" });
    host!.unmount();
    host = new ActionHost(() => <RunsScreen navigate={vi.fn()} project="proj_1" />);
    await host.settle();
    expect(html()).toMatch(/<h1[^>]*data-testid="runs-title"[^>]*>Runs in Support triage<\/h1>/);
  });

  it("titles the runs list plainly when it is not filtered, and again once the filter is cleared", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    host = new ActionHost(() => <RunsSheet close={vi.fn()} project="proj_1" />);
    await host.settle();
    expect(html()).toMatch(/<h2[^>]*id="runs-title"[^>]*>Runs in Support triage<\/h2>/);
    click(host, "runs-project-chip-clear");
    await host.settle();
    expect(html()).toMatch(/<h2[^>]*id="runs-title"[^>]*>Runs<\/h2>/);
  });

  it("the link that opens the runs list is a plain link, so Back returns to the project", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    await mountProject();
    const opener = controls(host!.tree, "project-show-runs")[0]!;
    expect(opener.type).toBe("a");
    expect((opener.props as Record<string, unknown>)["onClick"]).toBeUndefined();
  });
});

describe("a project's run rows tell the runs apart", () => {
  it("shows the agent once, the input's first line as the title, the status and the time, and no list-position number", async () => {
    fixture.runs = [
      runItem("run_b", "succeeded", "proj_1", { createdAt: "2026-11-19T10:05:00.000Z" }),
      runItem("run_a", "failed", "proj_1", { createdAt: "2026-11-19T10:00:00.000Z" })
    ];
    inputs.words = new Map([["run_a", "Where is my order?\nIt left on Monday"], ["run_b", "Where is my order?\nIt left on Monday"]]);
    await mountProject();
    const [newest, oldest] = rowTexts();
    for (const row of [newest!, oldest!]) {
      expect(row.replace(/Agent: [^\n]*own agent/, "").split("support-agent")).toHaveLength(2);
      expect(row).toContain("Where is my order?");
      expect(row).not.toContain("It left on Monday");
    }
    for (const row of [newest!, oldest!]) expect(row.match(/\bRun \d+\b/g)).toBeNull();
    expect(newest).toContain("Succeeded");
    expect(oldest).toContain("Failed");
    expect(newest).not.toBe(oldest);
  });

  it("says No input when the run has none, instead of repeating the agent's name", async () => {
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    inputs.words = new Map([["run_a", null]]);
    await mountProject();
    const [row] = rowTexts();
    expect(row).toContain("Run run_a");
    expect(row!.replace(/Agent: [^\n]*own agent/, "").split("support-agent")).toHaveLength(2);
  });
});

describe("Projects and Runs are in the header", () => {
  const header = (live: boolean) => renderToStaticMarkup(<Header project="support-desk" entry={undefined} waiting={0} live={live} theme="system" onTheme={() => undefined} />);
  it("shows both beside the other header controls while the page can reach the server", () => {
    const markup = header(true);
    expect(markup).toContain('data-testid="projects-link"');
    expect(markup).toContain('data-testid="runs-open"');
    expect(markup).toMatch(/<header[\s\S]*projects-link[\s\S]*theme-toggle/);
  });
  it("shows neither while the server cannot be reached", () => {
    const markup = header(false);
    expect(markup).not.toContain('data-testid="projects-link"');
    expect(markup).not.toContain('data-testid="runs-open"');
  });
  it("keeps them in the header on a conversation", () => {
    const markup = renderToStaticMarkup(<Header project="support-desk" entry={{ id: "support", label: "Support" }} thread="A thread" waiting={0} live theme="system" onTheme={() => undefined} />);
    expect(markup).toContain('data-testid="projects-link"');
    expect(markup).toContain('data-testid="runs-open"');
  });
});

describe("the name rule is shown while typing", () => {
  async function openNew() {
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />);
    await host.settle();
    click(host, "project-new");
  }
  it("states the rule under the field before anything is typed", async () => {
    await openNew();
    expect(html()).toContain("starts with a letter or digit");
  });
  it("names the problem as soon as a name that cannot be used is typed, without submitting", async () => {
    await openNew();
    change(host!, "project-name", "-nightly");
    const live = controls(host!.tree, "project-name-problem");
    expect(live).toHaveLength(1);
    expect(text(renderToStaticMarkup(live[0]!))).toContain("starts with a letter or digit");
    expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });
  it("shows no problem for a name that can be used", async () => {
    await openNew();
    change(host!, "project-name", "Nightly evals");
    expect(controls(host!.tree, "project-name-problem")).toHaveLength(0);
  });
  it("shows no problem before anything is typed", async () => {
    await openNew();
    expect(controls(host!.tree, "project-name-problem")).toHaveLength(0);
  });
});

describe("targets on a phone are at least 44 px", () => {
  const css = readFileSync(new URL("./projects.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((block) => block[1]!).join("\n");
  const tall = (selector: string) => phone.split("}").some((rule) => {
    const [heads = "", body = ""] = rule.split("{");
    return heads.split(",").map((head) => head.trim()).includes(selector) && /min-height:\s*44px/.test(body);
  });
  it.each([
    ".projects-back", "a.projects-name", ".projects-run-link", ".projects-actions .link-button", ".projects-confirm .button", ".projects-form .button",
    ".projects-form .filter", ".projects-page .button", ".projects-page .link-button", ".projects-run .copy-button", ".projects-empty .button"
  ])("%s", (selector) => {
    expect(tall(selector)).toBe(true);
  });
  it("the header's Projects and Runs links", () => {
    const studio = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8");
    const narrow = [...studio.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((block) => block[1]!).join("\n");
    expect(narrow).toMatch(/\.header-places[^{]*\{[^}]*min-height:\s*44px/);
  });
});
