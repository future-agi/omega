import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { LineageNote } from "../fork/LineageNote.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import { RunCompareView } from "./RunCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const lineage: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds: ["route"], inheritedNodeIds: ["input"], reason: null,
  createdAt: "2026-11-16T00:00:02Z"
};
const step = (nodeId: string, superstep: number, output?: unknown) => ({
  nodeId, superstep, output, kind: "tool", status: "succeeded", input: null,
  startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z"
});
const parent = { id: "parent", status: "succeeded", threadId: null, checkpoints: [], steps: [
  step("input", 0, { message: "Hello" }), step("route", 1, { next: "left", stable: 1 }), step("left", 2, "old")
] } as unknown as StudioRunView;
const child = { ...parent, id: "child", lineage, steps: [
  step("input", 0, { message: "Hello" }), step("route", 1, { next: "right", stable: 1 }), step("right", 2, "new")
] } as StudioRunView;
const ready = (run = child, before = parent, rawOpen = true) => renderToStaticMarkup(<RunCompareView child={run} state={{ kind: "ready", view: before }} rawOpen={rawOpen} />);

let host: ActionHost | undefined;
function mountComparison(run = child, before = parent) {
  host = new ActionHost(() => <RunCompareView child={run} state={{ kind: "ready", view: before }} rawOpen />);
  return host;
}
const fieldPaths = (rows: readonly ReactElement[]) => rows.map((row) => renderToStaticMarkup(row).match(/<code>([^<]*)<\/code>/)?.[1]);
const sideValues = (row: ReactElement, side: "before" | "after") =>
  controls(row, `run-compare-${side}`).map(({ type, props }) => [type, props.children]);
afterEach(() => { host?.unmount(); host = undefined; });

let width = 1440;
beforeEach(() => {
  width = 1440;
  // Exercise the workspace's real media-query hook; server rendering does not run effects.
  vi.stubGlobal("window", {
    matchMedia: (query: string): MediaQueryList => ({
      matches: query === "(max-width: 599px)" && width < 600, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
      removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
    })
  } satisfies Pick<Window, "matchMedia">);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("inline run comparison", () => {
  it("reads the change in words first: the step, the key, from and to, with the field diff behind a toggle", () => {
    const html = ready(child, parent, false);
    expect(html).toContain("Step &#x27;Route&#x27;: output next changed from &quot;left&quot; to &quot;right&quot;");
    expect(html).toContain('data-testid="run-compare-raw-toggle"');
    expect(html).not.toContain("<code>Route.output.next</code>");
  });

  it("names the two runs in plain words and lists the changed field by its path", () => {
    const html = ready();
    expect(html).toContain("From: Original");
    expect(html).toContain("To: Fork: edited at Route");
    expect(html).toContain("<code>Route.output.next</code>");
    expect(html).toContain("<code>Left</code>");
    expect(html).toContain("<code>Right</code>");
    for (const raw of ["occurrence", "nodeId", "Only in this run", "kept"]) expect(html).not.toContain(raw);
  });

  it("highlights the changed values and keeps the unchanged fields behind a count", () => {
    const html = ready();
    expect(html).toContain('data-testid="run-compare-unchanged-toggle"');
    expect(html).toMatch(/Show \d+ unchanged fields/);
    expect(html).not.toContain("Route.output.stable");
    expect(html).not.toContain("Input.output.message");
    expect(html.match(/data-changed="true"/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("renders exactly three changed fields and pairs the route values by side", () => {
    const { tree } = mountComparison();
    const changed = controls(tree, "run-compare-row");
    expect(fieldPaths(changed)).toEqual(["Route.output.next", "Left", "Right"]);
    const route = changed[0]!;
    const row = renderToStaticMarkup(route);
    expect(row).toContain('class="field-diff-values"><div role="group" aria-label="Before Route.output.next"');
    expect([...row.matchAll(/role="group" aria-label="([^"]+)"/g)].map((match) => match[1])).toEqual([
      "Before Route.output.next", "After Route.output.next"
    ]);
    expect(row.match(/<pre\b/g)).toHaveLength(2);
    expect(sideValues(route, "before")).toEqual([["pre", "left"]]);
    expect(sideValues(route, "after")).toEqual([["pre", "right"]]);
    expect(row.match(/<pre\b[^>]*data-changed="true"/g)).toHaveLength(2);
    const html = renderToStaticMarkup(tree);
    expect(html.match(/<pre\b/g)).toHaveLength(4);
    expect(html.match(/data-changed="true"/g)).toHaveLength(4);
  });

  it("shows the original stable route value when both matching fields are expanded", () => {
    const mounted = mountComparison();
    expect(controls(mounted.tree, "run-compare-unchanged")).toHaveLength(0);
    expect(controls(mounted.tree, "run-compare-unchanged-toggle").map(({ props }) => props.children)).toEqual(["Show 2 unchanged fields"]);
    click(mounted, "run-compare-unchanged-toggle");
    const matching = controls(mounted.tree, "run-compare-unchanged");
    expect(fieldPaths(matching)).toEqual(["Input.output.message", "Route.output.stable"]);
    const stable = renderToStaticMarkup(matching[1]);
    expect(stable).toContain('aria-label="Both Route.output.stable"');
    expect(stable).toContain('data-changed="false"');
    expect([...stable.matchAll(/<pre\b[^>]*>([^<]*)<\/pre>/g)].map((match) => match[1])).toEqual(["1"]);
  });

  it("says a step that exists on one side only was added or removed", () => {
    const html = ready({ ...child, steps: [step("route", 1, { added: 2 })] } as StudioRunView,
      { ...parent, steps: [step("route", 1, { removed: 1 })] } as StudioRunView);
    expect(html).toContain("<code>Route.output.added</code>");
    expect(html).toContain("<code>Route.output.removed</code>");
    expect(html).toContain("Added");
    expect(html).toContain("Removed");
  });

  it("shows the added and removed values on their respective sides", () => {
    const { tree } = mountComparison({ ...child, steps: [step("route", 1, { added: 2 })] } as StudioRunView,
      { ...parent, steps: [step("route", 1, { removed: 1 })] } as StudioRunView);
    const rows = controls(tree, "run-compare-row");
    expect(fieldPaths(rows)).toEqual(["Route.output.removed", "Route.output.added"]);
    const [removed, added] = rows;
    expect(renderToStaticMarkup(removed)).toContain("<code>Route.output.removed</code> · Removed");
    expect(sideValues(removed!, "before")).toEqual([["pre", "1"]]);
    expect(sideValues(removed!, "after")).toEqual([["p", "Not present"]]);
    expect(renderToStaticMarkup(added)).toContain("<code>Route.output.added</code> · Added");
    expect(sideValues(added!, "before")).toEqual([["p", "Not present"]]);
    expect(sideValues(added!, "after")).toEqual([["pre", "2"]]);
  });

  it("shows a scalar change as text and escapes output markup", () => {
    const html = ready({ ...child, steps: [step("route", 1, "<script>changed</script>")] } as StudioRunView,
      { ...parent, steps: [step("route", 1, null)] } as StudioRunView);
    expect(html).toContain("&lt;script&gt;changed&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("shows null before a scalar output as one field", () => {
    const { tree } = mountComparison({ ...child, steps: [step("route", 1, "<script>changed</script>")] } as StudioRunView,
      { ...parent, steps: [step("route", 1, null)] } as StudioRunView);
    const rows = controls(tree, "run-compare-row");
    expect(fieldPaths(rows)).toEqual(["Route.output"]);
    expect(controls(tree, "run-compare-unchanged-toggle")).toHaveLength(0);
    expect(sideValues(rows[0]!, "before")).toEqual([["pre", "null"]]);
    expect(sideValues(rows[0]!, "after")).toEqual([["pre", "<script>changed</script>"]]);
  });

  it("shows a missing output and a null output on distinct sides", () => {
    const { output: _output, ...missing } = step("route", 1);
    const { tree } = mountComparison({ ...child, steps: [step("route", 1, null)] } as StudioRunView,
      { ...parent, steps: [missing] } as StudioRunView);
    const rows = controls(tree, "run-compare-row");
    expect(fieldPaths(rows)).toEqual(["Route.output"]);
    expect(sideValues(rows[0]!, "before")).toEqual([["p", "Not present"]]);
    expect(sideValues(rows[0]!, "after")).toEqual([["pre", "null"]]);
  });

  it("reads a fork whose input was edited as changed, not as unchanged", () => {
    const withInput = (question: string, run: StudioRunView) => ({ ...run, steps: [{ ...step("input", 0, { ok: true }), input: { question } }] }) as StudioRunView;
    const html = ready({ ...withInput("Hello, edited", child), lineage: { ...lineage, parentStep: 0, editedNodeIds: [] } } as StudioRunView, withInput("Hello", parent));
    expect(html).toContain("To: Fork: question changed at Input");
    expect(html).toContain("<code>Input.input.question</code>");
    expect(html).toContain("Hello, edited");
    expect(html).not.toContain("No fields changed.");
    expect(html).not.toContain(">Unchanged<");
  });

  it("says Reading the run it came from while the parent is loading", () => {
    const html = renderToStaticMarkup(<RunCompareView child={child} state={{ kind: "loading" }} />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Reading the run it came from…");
    expect(html).not.toContain('<ol');
  });

  it("says The run it came from is gone when the parent was deleted", () => {
    const html = renderToStaticMarkup(<RunCompareView child={child} state={{ kind: "gone" }} />);
    expect(html).toContain("The run it came from is gone.");
    expect(html).not.toContain('<ol');
  });

  it("does not describe a failed read as a deleted run", () => {
    const html = renderToStaticMarkup(<RunCompareView child={child} state={{ kind: "error" }} />);
    expect(html).toContain("The run it came from could not be read.");
    expect(html).not.toContain("is gone");
  });

  it("says when neither run has recorded steps", () => {
    expect(ready({ ...child, steps: [] }, { ...parent, steps: [] })).toContain("Neither run has recorded steps.");
  });

  describe.each([390, 599])("at %i px", (at) => {
    it.each(["fork", "replay", "copy"] as const)("keeps a %s lineage note without inline Compare", (relation) => {
      width = at;
      const run = runFromView({ ...child, lineage: { ...lineage, relation } });
      const html = renderToStaticMarkup(<LineageNote run={run} openRun={() => undefined} />);
      expect(html).not.toMatch(/\bCompare\b/);
      expect(html).not.toContain('aria-expanded=');
      expect(html).not.toContain('data-testid="run-compare"');
      expect(html).toContain('data-testid="lineage-note"');
      if (relation === "copy") expect(html).toContain("Copied from another thread");
      else {
        expect(html).toContain(relation === "fork" ? "Fork of" : "Replay of");
        expect(html).not.toContain('data-testid="lineage-parent"');
        expect(html).toContain("a stateless run");
        expect(html).toContain(relation === "fork" ? " at step 2" : " from step 2");
        expect(html).toContain("edited Route");
        expect(html).not.toContain("<code>route</code>");
      }
    });
  });

  describe.each([600, 1024, 1440])("at %i px", (at) => {
    it.each(["fork", "replay", "copy"] as const)("keeps a %s lineage note quiet with comparison in the turn menu", (relation) => {
      width = at;
      const run = runFromView({ ...child, lineage: { ...lineage, relation } });
      const html = renderToStaticMarkup(<LineageNote run={run} openRun={() => undefined} />);
      expect(html).not.toContain("Compare with the run it came from");
      expect(html).not.toContain('<button');
      expect(html).not.toContain('data-testid="run-compare"');
      if (relation === "copy") expect(html).toContain("Copied from another thread");
    });
  });

  it.each(["fork", "replay"] as const)("says a %s from the workflow input came from the start, not step 0", (relation) => {
    const run = runFromView({ ...child, lineage: { ...lineage, relation, parentStep: 0, editedNodeIds: [] } });
    const html = renderToStaticMarkup(<LineageNote run={run} openRun={() => undefined} />);
    expect(html).toContain(" from the start");
    expect(html).not.toContain("step 0");
  });

  it("does not offer comparison without lineage", () => {
    expect(renderToStaticMarkup(<LineageNote run={runFromView(parent)} openRun={() => undefined} />)).toBe("");
  });
});
