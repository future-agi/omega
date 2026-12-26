import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "paused-fork"
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-16T00:00:00Z";
const lineage: StudioRunLineage = { relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds: ["route"], inheritedNodeIds: [], reason: null, createdAt: at };
const view: StudioRunView = { id: "child", workflowId: "workflow", traceId: "trace", status: "paused", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: null, output: null, supersteps: 1, steps: [], checkpoints: [], threadId: null, entryId: "support", lineage };
const proceed = vi.fn<(runId: string) => void>();
let props: TurnViewProps;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  proceed.mockReset();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 2, createdMs: Date.parse(at), relation: "fork", parentNumber: 1 } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "paused", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Support", graph: undefined, selected: true, saysPageStatus: true, atRest: false, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/child",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    onContinue: proceed, canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined,
    onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a paused forked run on its turn", () => {
  it("leaves Continue to the bar under the turns on the last turn, so there is one Continue", () => {
    host = new ActionHost(() => <TurnView {...props} />);
    expect(controls(host.tree, "continue-from-here")).toHaveLength(0);
    expect(controls(host.tree, "run-action")).toHaveLength(0);
    expect(html()).toContain("Paused here.");
    expect(html()).toContain("Continue below");
    expect(html()).not.toContain("Continue from here");
  });

  it("offers Continue from here on an earlier turn and calls the continue route for that run", () => {
    props = { ...props, last: false };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain("Continue from here");
    expect(controls(host.tree, "run-action")).toHaveLength(1);
    click(host, "run-action");
    expect(proceed.mock.calls.map(([id]) => id)).toEqual(["child"]);
  });

  it("offers nothing where the agent cannot run", () => {
    props = { ...props, onContinue: undefined };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(controls(host.tree, "continue-from-here")).toHaveLength(0);
    expect(controls(host.tree, "run-action")).toHaveLength(0);
  });

  it("shows the question of the turn it was forked from when its own record has none", () => {
    props = { ...props, parentInput: "Where is my order?" };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain("Where is my order?");
  });

  it("shows the edited input on a fork that edited the input, not the one it started from", () => {
    const input = { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at, endedAt: at, input: "Where is my order?", output: "Where is my refund?" } as StudioRunView["steps"][number];
    const edited = { ...view, steps: [input], lineage: { ...lineage, editedNodeIds: ["input"] } };
    props = { ...props, record: { ...props.record, view: edited }, parentInput: "Where is my order?" };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain("Where is my refund?");
    expect(html()).not.toContain("Where is my order?");
  });

  it("keeps the input a fork started from when it edited another step", () => {
    const input = { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at, endedAt: at, input: "Where is my order?", output: "Where is my order?" } as StudioRunView["steps"][number];
    props = { ...props, record: { ...props.record, view: { ...view, steps: [input] } } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain("Where is my order?");
  });

  it("names the fork by what it changed, beside its place among the branches", () => {
    const original = { runId: "parent", number: 1, createdMs: 1, relation: "as-written", parentNumber: undefined } as const;
    const fork = { runId: view.id, number: 2, createdMs: 2, relation: "fork", parentNumber: 1, editedNodeIds: ["route"], fromStep: 2 } as const;
    props = { ...props, turn: { number: 1, versions: [original, fork] }, version: fork };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain("Branch 2 of 2");
    expect(html()).toContain("Fork: edited at Route");
    expect(html()).not.toMatch(/fork of v|as written|\bv1\b/);
  });
});
