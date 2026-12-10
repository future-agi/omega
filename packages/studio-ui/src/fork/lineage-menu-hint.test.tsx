import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "./lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "lineage-comparison",
  // The comparison's code loads on first use; here it is the stub below, drawn at once.
  lazy: () => ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
    <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section>
}));
// A parent on another thread whose run list lacks it reads as gone; otherwise as on this thread without a number.
let gone = false;
vi.mock("./useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) =>
  parentRunOf(run?.view, gone ? { t: { runs: [{ id: "other" }] } } : {}) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
  <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section> }));
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/AnswerView.js", () => ({ AnswerView: () => null }));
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
afterEach(() => { host?.unmount(); host = undefined; gone = false; vi.unstubAllGlobals(); });

const HINT = "Open the turn&#x27;s menu to see what changed from its parent";

describe("a lineage note points to the turn menu's comparison without another control", () => {
  it.each([390, 1440])("names the menu in a title and a described-by hint, with no Compare word or button, at %i px", (atWidth) => {
    width = atWidth;
    host = new ActionHost(() => <TurnView {...props} />);
    const markup = html();
    expect(markup).toContain(`title="${HINT}"`);
    expect(markup).toContain('aria-describedby="lineage-comparison-hint"');
    expect(markup).toContain(`<span id="lineage-comparison-hint" class="sr-only">${HINT}</span>`);
    expect(markup).not.toMatch(/\bCompare\b/);
  });

  it("gives a copied run the hint, since its comparison shows even with its parent on another thread", () => {
    const copy: StudioRunView = { ...view, lineage: { ...lineage, relation: "copy" } };
    props = { ...props, record: { ...props.record, view: copy } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain(`title="${HINT}"`);
    expect(html()).toContain('aria-describedby="lineage-comparison-hint"');
  });

  it("gives a run whose parent is gone no hint", () => {
    gone = true;
    const off: StudioRunView = { ...view, threadId: "t" };
    props = { ...props, record: { ...props.record, view: off } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).not.toContain("lineage-comparison-hint");
    expect(html()).not.toContain(HINT);
  });

  it("gives a run with no lineage no hint", () => {
    const plain = Object.fromEntries(Object.entries(view).filter(([key]) => key !== "lineage")) as StudioRunView;
    props = { ...props, record: { ...props.record, view: plain } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).not.toContain("lineage-comparison-hint");
    expect(html()).not.toContain(HINT);
  });
});
