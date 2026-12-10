import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf, type ParentRun } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => ({
  ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()),
  useId: () => "cancel-reason"
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: ({ child, parent }: { child: StudioRunView; parent: ParentRun }) =>
  <section data-testid="run-compare" data-child={child.id} data-parent={parent.runId}>Comparison</section> }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const at = "2026-11-16T00:00:00Z";
const policy = { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: 3600, durability: "sync",
  startAfter: "2026-11-16T01:00:00.000Z", rerunOf: null } as const;
// A delayed run that never started: no steps, no output.
const view: StudioRunView = { id: "delayed", workflowId: "workflow", traceId: "", status: "cancelled", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "support", policy };
let props: TurnViewProps;
let host: ActionHost | undefined;
let width = 1440;
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  width = 1440;
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: query === "(max-width: 599px)" && width < 600, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "cancelled", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Support", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/delayed",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a delayed run cancelled by a Studio restart says why in its turn", () => {
  const RESTART = "Cancelled because Studio restarted before the delayed start";
  const restarted: StudioRunView = { ...view, policy: { ...policy, cancellationReason: "studio_restart_before_start", cancellationMessage: RESTART } };

  it("renders the restart reason where the cancelled status shows, with the machine reason on the note", () => {
    props = { ...props, record: { ...props.record, view: restarted } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain(`data-testid="turn-cancelled" data-cancel-reason="studio_restart_before_start">${RESTART}.</p>`);
    expect(html()).not.toContain("Cancelled before a step finished.");
  });

  it("a queued run with no delay cancelled by a restart shows the queued-restart sentence once", () => {
    const QUEUED = "Cancelled because the server restarted before this run started.";
    const queued: StudioRunView = { ...view, policy: { ...policy, afterSeconds: null, startAfter: null,
      cancellationReason: "studio_restart_queued", cancellationMessage: QUEUED } };
    props = { ...props, record: { ...props.record, view: queued } };
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain(`data-testid="turn-cancelled" data-cancel-reason="studio_restart_queued">${QUEUED}</p>`);
    expect(html()).not.toContain("Cancelled before a step finished.");
  });

  it("a run cancelled by a user before its start keeps today's note and no reason", () => {
    host = new ActionHost(() => <TurnView {...props} />);
    expect(html()).toContain('data-testid="turn-cancelled">Cancelled before a step finished.</p>');
    expect(html()).not.toContain("data-cancel-reason");
    expect(html()).not.toContain(RESTART);
  });
});
