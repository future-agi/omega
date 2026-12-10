import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "lineage-comparison",
  // The comparison's code loads on first use; here it is the stub below, drawn at once.
  lazy: () => ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
    <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section>
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
  <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section> }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-16T00:00:00Z";
const lineage: StudioRunLineage = { relation: "replay", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: at };
const view: StudioRunView = { id: "child", workflowId: "workflow", traceId: "trace", status: "succeeded", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: at, output: "Answer", supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "support", lineage };
const pick = vi.fn<(runId: string) => void>();
let props: TurnViewProps;
let host: ActionHost | undefined;
let width = 1440;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  pick.mockReset();
  width = 1440;
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: query === "(max-width: 599px)" && width < 600, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "replay", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "succeeded", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Support", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/child",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: pick, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("lineage actions use the turn menu", () => {
  it("returns a fork version with lineage when called directly outside a React render", () => {
    const fork: StudioRunView = { ...view, lineage: { ...lineage, relation: "fork", editedNodeIds: ["route"] } };
    props = { ...props, version: { ...props.version, relation: "fork" }, record: { ...props.record, view: fork } };
    // No ActionHost or server render: TurnView must only create elements, not call hooks.
    expect(() => TurnView(props)).not.toThrow();
  });

  it.each([390, 599, 600, 1024, 1440])("opens the same inline comparison from the menu at %i px and can close it", (atWidth) => {
    width = atWidth;
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).not.toMatch(/\bCompare\b/);
    expect(controls(host.tree, "lineage-parent")).toHaveLength(0);
    expect(controls(host.tree, "run-compare")).toHaveLength(0);
    click(host, "turn-menu");
    expect(html()).toContain("Compare with the run it came from");
    click(host, "turn-action-compare-parent");
    expect(html()).not.toContain('role="menu"');
    expect(html()).toContain('data-testid="run-compare" data-child="child" data-parent="parent"');
    click(host, "turn-menu");
    expect(html()).toContain("Hide comparison with the run it came from");
    click(host, "turn-action-compare-parent");
    expect(controls(host.tree, "run-compare")).toHaveLength(0);
  });

  it("keeps opening the parent reachable beside comparison in the existing menu", () => {
    host = new ActionHost(() => <TurnView {...props} />);
    click(host, "turn-menu");
    click(host, "turn-action-open-parent");
    expect(pick).toHaveBeenCalledExactlyOnceWith("parent");
    expect(html()).not.toContain('role="menu"');
  });

  describe.each([390, 1440])("active lineage at %i px", (atWidth) => {
    it.each(["running", "queued", "starting"] as const)("keeps only read-only lineage actions reachable while %s", (status) => {
      width = atWidth;
      const stoppedOnly = vi.fn<(runId: string) => void>();
      const active: StudioRunView = { ...view, status: status === "starting" ? "queued" : status, endedAt: null, output: null };
      props = { ...props, atRest: false, record: { ...props.record, status, view: active }, actions: [
        { id: "stopped-turn", group: "turn", label: "Stopped turn action", select: stoppedOnly },
        { id: "stopped-agent", group: "agent", label: "Stopped agent action", select: stoppedOnly }
      ] };
      host = new ActionHost(() => <TurnView {...props} />);
      expect(controls(host.tree, "turn-menu")).toHaveLength(1);
      expect(controls(host.tree, "turn-why")).toHaveLength(0);
      expect(controls(host.tree, "lineage-parent")).toHaveLength(0);
      click(host, "turn-menu");
      expect(html().match(/role="menuitem"/g)).toHaveLength(2);
      expect(controls(host.tree, "turn-action-compare-parent")).toHaveLength(1);
      expect(controls(host.tree, "turn-action-open-parent")).toHaveLength(1);
      for (const id of ["turn-copy-answer", "turn-copy-link", "turn-export", "turn-level-steps", "turn-level-raw", "turn-action-stopped-turn", "turn-action-stopped-agent"]) {
        expect(controls(host.tree, id)).toHaveLength(0);
      }
      click(host, "turn-action-compare-parent");
      expect(html()).toContain('data-testid="run-compare" data-child="child" data-parent="parent"');
      click(host, "turn-menu");
      click(host, "turn-action-compare-parent");
      expect(controls(host.tree, "run-compare")).toHaveLength(0);
      click(host, "turn-menu");
      click(host, "turn-action-open-parent");
      expect(pick).toHaveBeenCalledExactlyOnceWith("parent");
      expect(stoppedOnly).not.toHaveBeenCalled();
      expect(html()).not.toContain('role="menu"');
      props = { ...props, atRest: true, record: { ...props.record, status: "succeeded", view } };
      host.render();
      click(host, "turn-menu");
      for (const id of ["turn-copy-answer", "turn-copy-link", "turn-export", "turn-level-steps", "turn-level-raw", "turn-action-stopped-turn", "turn-action-stopped-agent"]) {
        expect(controls(host.tree, id)).toHaveLength(1);
      }
    });
  });

  describe.each([false, true])("checkpoint actions with lineage=%s", (withLineage) => {
    it.each(["running", "queued", "starting"] as const)("keeps only opted-in actions from props while %s, then restores the finished menu", (status) => {
      const { lineage: _lineage, ...original } = view;
      const recorded: StudioRunView = { ...(withLineage ? view : original), checkpoints: [0, 1].map((superstep): StudioRunView["checkpoints"][number] => ({
        id: `cp-${superstep}`, superstep, phase: "after_superstep", createdAt: at, completedNodeIds: [],
        scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [], state: { count: superstep }
      })) };
      const compare = vi.fn();
      const edit = vi.fn();
      props = { ...props, atRest: false, record: { ...props.record, status,
        view: { ...recorded, status: status === "starting" ? "queued" : status, endedAt: null, output: null } }, actions: [
        { id: "compare-checkpoints", group: "turn", label: "Compare saved points", whileRunning: true, select: compare },
        { id: "edit-state", group: "turn", label: "Edit state", select: edit },
        { id: "settings", group: "agent", label: "Change settings", select: edit },
        { id: "other-run", group: "turn", label: "Another run", whileRunning: true, available: () => false, select: edit }
      ] };
      host = new ActionHost(() => <TurnView {...props} />);
      click(host, "turn-menu");
      expect(controls(host.tree, "turn-action-compare-checkpoints")).toHaveLength(1);
      for (const id of ["turn-action-edit-state", "turn-action-settings", "turn-action-other-run", "turn-copy-answer", "turn-copy-link", "turn-export", "turn-level-raw"]) {
        expect(controls(host.tree, id)).toHaveLength(0);
      }
      expect(html().match(/role="menuitem"/g)).toHaveLength(withLineage ? 3 : 1);
      click(host, "turn-action-compare-checkpoints");
      expect(compare).toHaveBeenCalledExactlyOnceWith(view.id);
      expect(edit).not.toHaveBeenCalled();
      props = { ...props, atRest: true, record: { ...props.record, status: "succeeded", view: recorded } };
      host.render(); click(host, "turn-menu");
      for (const id of ["turn-action-compare-checkpoints", "turn-action-edit-state", "turn-action-settings", "turn-copy-answer", "turn-copy-link", "turn-export", "turn-level-raw"]) {
        expect(controls(host.tree, id)).toHaveLength(1);
      }
      expect(controls(host.tree, "turn-action-other-run")).toHaveLength(0);
    });

    it("does not treat an inherited whileRunning value as an opt-in", () => {
      const { lineage: _lineage, ...original } = view;
      const inherited: NonNullable<TurnViewProps["actions"]>[number] = {
        id: "not-opted-in", group: "turn", label: "Not opted in", select: vi.fn()
      };
      Object.setPrototypeOf(inherited, { whileRunning: true });
      props = { ...props, atRest: false, record: { ...props.record, status: "running",
        view: { ...(withLineage ? view : original), status: "running", endedAt: null } }, actions: [inherited] };
      host = new ActionHost(() => <TurnView {...props} />);
      if (withLineage) click(host, "turn-menu");
      else expect(controls(host.tree, "turn-menu")).toHaveLength(0);
      expect(controls(host.tree, "turn-action-not-opted-in")).toHaveLength(0);
    });
  });

  it("keeps the active turn menu absent without lineage", () => {
    const { lineage: _lineage, ...original } = view;
    props = { ...props, atRest: false, record: { ...props.record, status: "running", view: { ...original, status: "running", endedAt: null, output: null } } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(controls(host.tree, "turn-menu")).toHaveLength(0);
  });

  it("does not carry an open comparison into another run version", () => {
    host = new ActionHost(() => <TurnView {...props} />);
    click(host, "turn-menu"); click(host, "turn-action-compare-parent");
    const next: StudioRunView = { ...view, id: "next", lineage: { ...lineage, parentRunId: "child" } };
    props = { ...props, version: { ...props.version, runId: next.id }, record: { ...props.record, runId: next.id, view: next } };
    host.render();
    expect(controls(host.tree, "run-compare")).toHaveLength(0);
    click(host, "turn-menu"); click(host, "turn-action-compare-parent");
    expect(html()).toContain('data-child="next" data-parent="child"');
  });

  it("offers no lineage actions on a run started from its entry", () => {
    const { lineage: _lineage, ...original } = view;
    props = { ...props, record: { ...props.record, view: original } };
    host = new ActionHost(() => <TurnView {...props} />);
    click(host, "turn-menu");
    expect(controls(host.tree, "turn-action-compare-parent")).toHaveLength(0);
    expect(controls(host.tree, "turn-action-open-parent")).toHaveLength(0);
  });
});
