// Real RunMenu callbacks with the existing Node-only hook host; static markup assertions, not browser evidence.
// Written before implementation; no tests are executed by the writer.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runFromView, startingRun, type RunModel } from "../run/run-model.js";
import { runAgainMenuItem, runOptionsMenuItem } from "./menu-items.js";
import { RunMenu, runMenuItems } from "./RunMenu.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const LINK = "https://studio.example.test/projects/alpha/studio/#/e/support?run=run-1";
function run(id = "run-1", entryId: string | null = "support"): RunModel {
  return runFromView({
    id, workflowId: "support", traceId: "trace-1", status: "succeeded", entryId, threadId: "thread-1",
    createdAt: "", updatedAt: "", startedAt: "", endedAt: "", output: null, supersteps: 0, steps: [], checkpoints: []
  });
}
let host: ActionHost | undefined;
let selected: RunModel | undefined;
const openDrawer = vi.fn();
const openRunOptions = vi.fn();
const runAgain = vi.fn();
function mount(readOnly = false) {
  host = new ActionHost(() => <RunMenu items={runMenuItems([runOptionsMenuItem, runAgainMenuItem], readOnly)}
    context={{ run: selected, openDrawer, openRunOptions, runAgain }} />);
  return host;
}
function html() { return renderToStaticMarkup(host!.tree); }
function chooseCopy() {
  click(host!, "run-menu");
  click(host!, "run-menu-copy-run-link");
}

beforeEach(() => {
  selected = run();
  vi.clearAllMocks();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("https://studio.example.test/projects/alpha/studio/?token=query-secret#t=fragment-secret&/t/other?run=old") });
  vi.stubGlobal("navigator", {});
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("copy link to this run menu", () => {
  it("renders the copy-link menu item beside existing run actions", () => {
    mount();
    expect(html()).not.toContain("Copy link to this run");
    click(host!, "run-menu");
    expect(html()).toContain("Copy link to this run");
    expect(html()).toContain('data-testid="run-menu-copy-run-link"');
    expect(html()).toContain("Run options");
    expect(html()).toContain("Run again");
    expect(html()).not.toContain("secret");
  });

  it("keeps copy link available on a read-only narrow view without starting a run", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount(true);
    chooseCopy();
    await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(html()).toContain("Link copied");
    expect(runAgain).not.toHaveBeenCalled();
    expect(openRunOptions).not.toHaveBeenCalled();
    expect(openDrawer).not.toHaveBeenCalled();
  });

  it("shows a read-only manual-copy field when the clipboard is missing", async () => {
    mount();
    chooseCopy();
    await host!.settle();
    expect(html()).toContain('<input');
    expect(html()).toContain('readonly=""');
    expect(html()).toContain(`value="${LINK}"`);
    expect(html()).toContain("Copy link");
    expect(html()).not.toContain("Link copied");
    expect(html()).not.toContain("secret");
    expect(html()).not.toContain('role="menu"');
  });

  it("shows the same manual-copy field when the browser rejects copying", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard permission denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount();
    chooseCopy();
    await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(html()).toContain('readonly=""');
    expect(html()).toContain(`value="${LINK}"`);
    expect(html()).not.toContain("Link copied");
  });

  it("says Link copied only after the clipboard write succeeds", async () => {
    const pending = deferred<void>();
    const writeText = vi.fn(() => pending.promise);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount();
    chooseCopy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(html()).not.toContain("Link copied");
    pending.resolve();
    await host!.settle();
    expect(html()).toContain('role="status"');
    expect(html().match(/Link copied/g)).toHaveLength(1);
    expect(html()).not.toContain('<input');
    expect(html()).not.toContain("secret");
  });

  it("does not show an earlier copy result on a different selected run", async () => {
    const pending = deferred<void>();
    vi.stubGlobal("navigator", { clipboard: { writeText: () => pending.promise } });
    mount();
    chooseCopy();
    selected = run("run-2");
    host!.render();
    pending.resolve();
    await host!.settle();
    expect(html()).not.toContain("Link copied");
    expect(html()).not.toContain('<input');
  });

  it("copies the newly selected run rather than the page's old hash", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount();
    selected = run("run-2", "other-entry");
    host!.render();
    chooseCopy();
    await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("https://studio.example.test/projects/alpha/studio/#/e/other-entry?run=run-2");
  });

  it.each([
    ["no selected run", undefined],
    ["a run whose view has not loaded", startingRun("run-1")],
    ["a run with no entry", run("run-1", null)]
  ] as const)("does not offer an unusable copy action for %s", (_name, model) => {
    selected = model;
    mount();
    click(host!, "run-menu");
    expect(controls(host!.tree, "run-menu-copy-run-link")).toHaveLength(0);
  });
});
