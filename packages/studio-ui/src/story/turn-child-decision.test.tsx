// The active decision card for a wait lifted from an embedded child names both steps, "Parent › child", in its header
// and its aria-label, as the decision panel and the waiting list already do; a decision on a step's own wait keeps the
// step's name alone. The card is stubbed to show the asker it is given; the story's other parts are stubbed out.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt, asker }: { interrupt: StudioInterrupt; asker: string }) =>
    <section data-testid="decision" data-interrupt-id={interrupt.id} aria-label={`${asker} needs an answer`}><strong>{asker} needs an answer</strong></section>
}));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-18T10:00:00.000Z";
const view: StudioRunView = { id: "run-a", workflowId: "review", traceId: "", status: "interrupted", createdAt: at, updatedAt: at, startedAt: at,
  endedAt: null, output: null, supersteps: 1, steps: [], checkpoints: [], threadId: "t", entryId: "review" };
const quantity: StudioInterrupt = {
  id: "run-a:wait:review/items[1]/reply", runId: "run-a", threadId: "t", entryId: "review", workflowId: "review", kind: "wait",
  nodeId: "review", label: "Review batch", childNodeId: "review:items:quantity", childLabel: "Quantity", key: "review/items[1]/reply",
  checkpointId: "cp", reason: "Workflow is waiting for external input.", input: null, answerSchema: null, breakpoint: null, tool: null,
  decisions: ["answer"], status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
};
// No child label: the last segment of the child's namespaced id names it.
const unlabelled: StudioInterrupt = { ...quantity, id: "run-a:wait:review/items[0]/reply", key: "review/items[0]/reply",
  childNodeId: "review:items:title", childLabel: null };
const own: StudioInterrupt = { ...quantity, id: "run-a:wait:ask", key: "ask", nodeId: "ask", label: "Ask" };
delete (own as { childNodeId?: string }).childNodeId;
delete (own as { childLabel?: string | null }).childLabel;

let props: TurnViewProps;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const render = (decision: StudioInterrupt) => {
  props = { ...props, record: { ...props.record, decisions: [decision] }, activeDecision: decision.id };
  host = new ActionHost(() => <TurnView {...props} />);
  return html();
};

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
    removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "interrupted", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Review", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/run-a",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the story's decision card for a wait lifted from an embedded child", () => {
  it("names the parent and the child step in its header and aria-label", () => {
    const markup = render(quantity);
    expect(markup).toContain('aria-label="Review › Quantity needs an answer"');
    expect(markup).toContain("<strong>Review › Quantity needs an answer</strong>");
  });

  it("names a child with no label by the last segment of its id", () => {
    const markup = render(unlabelled);
    expect(markup).toContain('aria-label="Review › title needs an answer"');
    expect(markup).toContain("<strong>Review › title needs an answer</strong>");
  });

  it("keeps a step's own wait named by the step alone", () => {
    const markup = render(own);
    expect(markup).toContain('aria-label="Ask needs an answer"');
    expect(markup).not.toContain("›");
  });
});
