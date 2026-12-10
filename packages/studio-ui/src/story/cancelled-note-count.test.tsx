import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, type StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "cancelled-note-count"
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
  <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section> }));
vi.mock("./useStepCalls.js", () => ({ useStepCalls: () => new Map() }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

type Step = StudioRunView["steps"][number];

const at = "2026-11-16T00:00:00Z";
const ok = (nodeId: string, kind: Step["kind"], superstep: number): Step => ({
  nodeId, kind, status: "succeeded", superstep, startedAt: at, endedAt: at,
  input: { question: "go" }, output: kind === "input" ? { question: "go" } : "done"
});
const aborted = (nodeId: string, superstep: number): Step => ({
  nodeId, kind: "agent", status: "failed", superstep, startedAt: at, endedAt: at,
  input: { question: "go" }, error: STUDIO_CANCELLED_STEP_ERROR
});
const viewWith = (steps: readonly Step[]): StudioRunView => ({
  id: "cancelled-run", workflowId: "slow-steps", traceId: "", status: "cancelled", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: null, supersteps: steps.length, steps, checkpoints: [], threadId: null, entryId: "slow-steps"
});

const noteOf = (markup: string) => /data-testid="turn-cancelled"[^>]*>([^<]*)<\/p>/.exec(markup)?.[1];
const lineOf = (markup: string) => /<span class="steps-line">([^<]*)<\/span>/.exec(markup)?.[1];

let props: TurnViewProps;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const view = viewWith([]);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "cancelled", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Slow steps", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/cancelled-run",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a cancelled turn's note counts the steps its steps-group line counts", () => {
  it("counts the input step and step 1 when cancelled during step 2", () => {
    const view = viewWith([ok("input", "input", 0), ok("step1", "agent", 1), aborted("step2", 2)]);
    props = { ...props, record: { ...props.record, view } };
    host = new ActionHost(() => <TurnView {...props} />);
    const markup = html();
    expect(noteOf(markup)).toBe("Cancelled after 2 steps.");
    expect(lineOf(markup)).toContain("2 finished");
  });

  it("counts the input step when cancelled during step 1", () => {
    const view = viewWith([ok("input", "input", 0), aborted("step1", 1)]);
    props = { ...props, record: { ...props.record, view } };
    host = new ActionHost(() => <TurnView {...props} />);
    const markup = html();
    expect(noteOf(markup)).toBe("Cancelled after 1 step.");
    expect(lineOf(markup)).toContain("1 finished");
  });
});
