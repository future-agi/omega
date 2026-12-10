// The Runs view is a page with its filter in the URL: #/runs, #/runs?project=<id>, #/runs?project=none and #/runs?project=deleted,
// with the status beside it. Its Project filter offers every project, No project and Deleted project, and picking one writes the URL.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { fixture, fresh, goneFrom, project, runItem, useFakeConnection } from "../projects/projects.test-helpers.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { screenOf } from "../router/useScreen.js";
import { RunsScreen, RunsSheet } from "./RunsSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
const h = vi.hoisted(() => ({ modalFocus: vi.fn(), openDrawer: vi.fn() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: h.modalFocus }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));
// The queue chooser itself is tested with its own fake server; here it reports an add as the real one does.
vi.mock("../annotation-queues/AddToQueue.js", async () => {
  const { createElement } = await import("react");
  return { AddToQueue: (props: { runIds: readonly string[]; onDone?: (words: string, queueId: string) => void }) =>
    createElement("button", { type: "button", "data-testid": "aq-add", onClick: () => props.onDone?.(`Added ${props.runIds.length} to Review A.`, "queue_a") }, "Add") };
});

const none = { removed: new Set<string>(), kept: new Map<string, readonly string[]>(), leaving: new Set<string>() };
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const listed = () => controls(host!.tree, "runs-row").map((row) => String((row.props as Record<string, unknown>)["data-run-id"]));

const storage = new Map<string, string>();
beforeEach(() => {
  fresh(); storage.clear();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); },
    get length() { return storage.size; }, key: (index: number) => [...storage.keys()][index] ?? null }, addEventListener: () => undefined, removeEventListener: () => undefined });
  // A row's open menu listens on the page for Esc and a press outside it.
  vi.stubGlobal("document", { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined });
  fixture.projects = [project("proj_1", "Support triage", { runCount: 1 })];
  // run_c's project was deleted (the server marks it with that project's name); run_d names a project the server does not list.
  fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "failed", null), runItem("run_c", "succeeded", null, goneFrom("proj_9", "Refunds")), runItem("run_d", "succeeded", "proj_gone")];
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the Runs view's route", () => {
  it("#/runs?project=none parses, opens the Runs screen and writes back the same hash", () => {
    expect(parseRoute("#/runs")).toEqual({ kind: "runs" });
    expect(parseRoute("#/runs?project=none")).toEqual({ kind: "runs", project: "none" });
    expect(parseRoute("#/runs?project=proj_1&status=failed")).toEqual({ kind: "runs", project: "proj_1", status: "failed" });
    expect(parseRoute("#/runs?status=bogus")).toEqual({ kind: "runs" });
    expect(routeHash({ kind: "runs", project: "none" })).toBe("#/runs?project=none");
    expect(routeHash({ kind: "runs", project: "deleted", status: "failed" })).toBe("#/runs?project=deleted&status=failed");
    expect(routeHash({ kind: "runs" })).toBe("#/runs");
    expect(screenOf({ kind: "runs", project: "none" }, undefined, none)).toEqual({ kind: "runs", project: "none" });
  });
});

describe("the Runs screen", () => {
  it("offers No project and Deleted project, filters the rows by them, and writes the choice to the URL", async () => {
    const navigate = vi.fn();
    let filter: string | undefined = "none";
    host = new ActionHost(() => <RunsScreen navigate={navigate} {...(filter === undefined ? {} : { project: filter })} />);
    await host.settle();
    expect(controls(host.tree, "runs-page")).toHaveLength(1);
    const options = controls(host.tree, "runs-project")[0]!;
    const labels = renderToStaticMarkup(options).replace(/<[^>]+>/g, "|").split("|").filter((text) => text !== "");
    expect(labels).toEqual(["All projects", "Support triage", "No project", "Deleted project"]);
    expect(listed()).toEqual(["run_b"]);
    expect(html()).toContain("Runs with no project");

    change(host, "runs-project", "deleted");
    expect(navigate).toHaveBeenLastCalledWith({ kind: "runs", project: "deleted" });
    filter = "deleted";
    host.render();
    await host.settle();
    expect(listed()).toEqual(["run_c", "run_d"]);
    expect(html()).toContain("Runs from deleted projects");

    filter = undefined;
    host.render();
    await host.settle();
    expect(listed()).toEqual(["run_a", "run_b", "run_c", "run_d"]);
  });
});

describe("a Runs row's ⋯ menu", () => {
  it("offers Add to review queue on the Runs page, which opens the queue chooser for that run in place, and says a run of a deleted project was in it", async () => {
    host = new ActionHost(() => <RunsScreen navigate={vi.fn()} />);
    await host.settle();
    const row = listed().indexOf("run_b");
    click(host, "run-actions", row);
    await host.settle();
    const items = controls(host.tree, "run-add-to-queue");
    expect(items.map((item) => String((item.props as Record<string, unknown>)["data-run-id"]))).toEqual(["run_b"]);
    click(host, "run-add-to-queue");
    await host.settle();
    expect(html()).toContain("Add 1 selected to a review queue");
    expect(controls(host.tree, "runs-select").filter((box) => (box.props as Record<string, unknown>).checked === true)).toHaveLength(1);
    expect(controls(host.tree, "runs-row-was-in").map((mark) => renderToStaticMarkup(mark))).toEqual([expect.stringContaining("Was in Refunds (deleted)")]);
  });
});

type Focusable = { focus: ReturnType<typeof vi.fn>; scrollIntoView: ReturnType<typeof vi.fn> };
const fakeElement = (): Focusable => ({ focus: vi.fn(), scrollIntoView: vi.fn() });
/** The ref object on the element with this test id (the host renders no DOM, so the test stands in an element). */
const refOf = (id: string) => (controls(host!.tree, id)[0] as unknown as { ref: { current: unknown } }).ref;
const ticked = () => controls(host!.tree, "runs-select").filter((box) => (box.props as Record<string, unknown>).checked === true)
  .map((box) => String((box.props as Record<string, unknown>)["aria-label"]));

describe("Add to review queue from a row's ⋯ menu", () => {
  it("adds the run to the ticked runs, brings the toolbar into view and moves focus to it", async () => {
    host = new ActionHost(() => <RunsScreen navigate={vi.fn()} />);
    await host.settle();
    const ids = listed();
    controls(host.tree, "runs-select")[ids.indexOf("run_a")]!.props.onChange!({ target: { value: "on", checked: true } }); host.render();
    const toolbar = fakeElement();
    refOf("runs-add-selected").current = toolbar;
    click(host, "run-actions", ids.indexOf("run_b"));
    click(host, "run-add-to-queue");
    await host.settle();
    expect(ticked()).toEqual(["Select run run_a", "Select run run_b"]);
    expect(html()).toContain("Add 2 selected to a review queue");
    expect(toolbar.scrollIntoView).toHaveBeenCalled();
    expect(toolbar.focus).toHaveBeenCalled();
    // A run already ticked stays ticked once.
    click(host, "run-actions", ids.indexOf("run_a"));
    click(host, "run-add-to-queue");
    expect(ticked()).toEqual(["Select run run_a", "Select run run_b"]);
  });

  it("keeps the Added result in view with its Start reviewing link after the add, and moves focus to it", async () => {
    host = new ActionHost(() => <RunsScreen navigate={vi.fn()} />);
    await host.settle();
    click(host, "run-actions", 0);
    click(host, "run-add-to-queue");
    click(host, "aq-add");
    await host.settle();
    expect(ticked()).toEqual([]);
    expect(renderToStaticMarkup(controls(host.tree, "runs-notice")[0]!)).toContain("Added 1 to Review A.");
    click(host, "runs-notice-review");
    expect(h.openDrawer).toHaveBeenLastCalledWith("review", "queue_a");
    const notice = fakeElement();
    refOf("runs-notice").current = notice;
    click(host, "run-actions", 1);
    click(host, "run-add-to-queue");
    click(host, "aq-add");
    await host.settle();
    expect(notice.focus).toHaveBeenCalled();
    expect(notice.scrollIntoView).toHaveBeenCalled();
  });
});

describe("a Runs link to a project that is not listed", () => {
  it("says Project not found in the filter, the title and the chip, and offers the clear button", async () => {
    const navigate = vi.fn();
    host = new ActionHost(() => <RunsScreen navigate={navigate} project="proj_elsewhere" />);
    await host.settle();
    const select = controls(host.tree, "runs-project")[0]!;
    expect(renderToStaticMarkup(select)).toMatch(/<option value="proj_elsewhere"[^>]*>Project not found<\/option>/);
    expect(renderToStaticMarkup(controls(host.tree, "runs-title")[0]!)).toContain("Project not found");
    const chip = renderToStaticMarkup(controls(host.tree, "runs-project-chip")[0]!);
    expect(chip).toContain("Project not found");
    expect(chip).not.toContain("Project: …");
    click(host, "runs-project-chip-clear");
    expect(navigate).toHaveBeenLastCalledWith({ kind: "runs" });
  });
});

describe("the Runs page's focus", () => {
  it("does not trap focus or hand it back on the page; the sheet does", async () => {
    host = new ActionHost(() => <RunsScreen navigate={vi.fn()} />);
    await host.settle();
    expect(h.modalFocus).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), false);
    host.unmount();
    host = new ActionHost(() => <RunsSheet close={vi.fn()} />);
    await host.settle();
    expect(h.modalFocus).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), true);
  });
});
