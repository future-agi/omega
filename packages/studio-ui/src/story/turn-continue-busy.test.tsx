// A paused turn's own Continue button turns off with aria-busy while continueBusy is true.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "continue-busy"
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
  <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section> }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-16T00:00:00Z";
const view: StudioRunView = { id: "paused-run", workflowId: "workflow", traceId: "", status: "paused", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: null, output: null, supersteps: 1, steps: [], checkpoints: [], threadId: null, entryId: "support" };
const proceed = vi.fn<(runId: string) => void>();
let props: TurnViewProps;
let host: ActionHost | undefined;

beforeEach(() => {
  proceed.mockReset();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "paused", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Support", graph: undefined, selected: true, saysPageStatus: true, atRest: false, last: false,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/paused-run",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    onContinue: proceed, canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined,
    onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("paused turn Continue busy state", () => {
  it("disables the turn Continue button and marks aria-busy true when continueBusy is true", () => {
    host = new ActionHost(() => <TurnView {...props} continueBusy />);
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(1);
    const button = buttons[0]!;
    expect(button.props.disabled).toBe(true);
    expect((button.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    const markup = renderToStaticMarkup(button);
    expect(markup).toContain("disabled");
    expect(markup).toContain('aria-busy="true"');
  });

  it("keeps the turn Continue button enabled when continueBusy is false", () => {
    host = new ActionHost(() => <TurnView {...props} continueBusy={false} />);
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(1);
    const button = buttons[0]!;
    expect(button.props.disabled).toBe(false);
    expect((button.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(false);
    const markup = renderToStaticMarkup(button);
    expect(markup).not.toContain("disabled");
    expect(markup).toContain('aria-busy="false"');
    click(host, "run-action");
    expect(proceed.mock.calls.map(([id]) => id)).toEqual(["paused-run"]);
  });

  it("keeps the turn Continue button enabled when continueBusy is absent", () => {
    host = new ActionHost(() => <TurnView {...props} />);
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(1);
    const button = buttons[0]!;
    expect(button.props.disabled).toBe(false);
    expect((button.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(false);
    const markup = renderToStaticMarkup(button);
    expect(markup).not.toContain("disabled");
    expect(markup).toContain('aria-busy="false"');
    click(host, "run-action");
    expect(proceed.mock.calls.map(([id]) => id)).toEqual(["paused-run"]);
  });
});
