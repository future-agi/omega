import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioForkPlan, StudioGraphDocument, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";
import { FailureCard, type FailureCardProps } from "./FailureCard.js";
import { FailureCard as BaseFailureCard } from "./failure-gateway-base.fixture.js";

const fixture = vi.hoisted(() => ({ gateway: true, plan: undefined as StudioForkPlan | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { call: vi.fn() } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => fixture.gateway
  ? <div data-testid="gateway-evidence">Requests recorded for this node</div> : null }));
// Keep the real TurnView selection, decision matching, actor wording and FailureCard; unrelated turn children are inert.
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../interrupts/DecisionCard.js", () => ({ DecisionCard: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/TurnMenu.js", () => ({ TurnMenu: () => null }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: <T,>(initial?: T | (() => T)) => {
    // SSR does not run the preview effect. Seed only its loading state to render a returned plan without a DOM host.
    const ready = fixture.plan !== undefined && typeof initial === "object" && initial !== null && "state" in initial && initial.state === "loading";
    return react.useState(ready ? { state: "ready", plan: fixture.plan, checkpointId: "before-discount" } as T : initial);
  } };
});

const labels: Readonly<Record<string, string>> = { draft: "Draft", discount: "Discount", charge: "Charge" };
const title = (id: string) => labels[id] ?? id;
const graph = { nodes: [{ id: "draft", kind: "tool", label: "Draft" }, { id: "discount", kind: "approval", label: "Discount" },
  { id: "charge", kind: "tool", label: "Charge" }] } as unknown as StudioGraphDocument;
const gateStep = { nodeId: "discount", kind: "approval", status: "failed", superstep: 2, attempts: 1,
  error: "Approval discount-approval was rejected: old raw explanation", metadata: { failure: "approval_rejected", approvalId: "discount-approval" } };
const view = (steps: readonly unknown[] = [{ nodeId: "draft", kind: "tool", status: "succeeded", superstep: 1 }, gateStep]) => ({
  entryId: "discount-agent", status: "failed", steps, checkpoints: [{ id: "before-discount", phase: "after_superstep",
    nextNodeIds: ["discount", "charge"], completedNodeIds: ["draft"] }]
}) as unknown as StudioRunView;
function decision(actor = "local", reason: string | null = "Discount is too high", key = "discount-approval"): StudioInterrupt {
  return {
    id: `r:approval:${key}`, runId: "r", threadId: null, entryId: null, workflowId: "w", kind: "approval", nodeId: "discount", label: null, key,
    checkpointId: "before-discount", reason: "", input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "resolved",
    createdAt: "2026-11-16T10:00:05.000Z", updatedAt: "2026-11-16T10:00:06.000Z", expiresAt: null,
    resolution: { decision: "reject", reason, answer: null, actor, resolvedAt: "2026-11-16T10:00:06.000Z", receiptId: `rc-${key}` }
  };
}
const version: TurnViewProps["version"] = { runId: "r", number: 1, createdMs: 0, relation: "as-written", parentNumber: undefined };
function card(decisions: readonly StudioInterrupt[] = [decision()], ran = view()): string {
  const html = renderToStaticMarkup(<TurnView turn={{ number: 1, versions: [version] }} version={version}
    record={{ runId: "r", status: "failed", view: ran, totals: undefined, decisions, live: undefined }} parent={undefined}
    agent="Discount agent" graph={graph} selected={false} saysPageStatus={false} atRest={true} last={true} level="answers"
    setLevel={() => undefined} canRetry={true} selectedNodeId={undefined} link="" onSelectNode={() => undefined} onWhy={() => undefined}
    onPickVersion={() => undefined} onRetried={() => undefined} onDecided={() => undefined} canOpenRecord={false}
    primary={{ kind: "retry", runId: "r" }} activeDecision={undefined} onChooseDecision={() => undefined} onRetryPlan={() => undefined} />);
  const section = html.match(/<section class="failure-card"[\s\S]*?<\/section>/)?.[0];
  expect(section).toBeDefined();
  return section!;
}
const plan = {
  kind: "replay", runId: "r", checkpointId: "before-discount", step: 1, editedNodeIds: [], inheritedNodeIds: ["draft"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["discount"], wasFrontier: ["discount"], willRun: ["discount"], nowUnreachable: [],
  inheritedDecisions: [], droppedDecisions: [{ nodeId: "discount" }], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["outside services", "model sampling"]
} as unknown as StudioForkPlan;

beforeEach(() => { fixture.gateway = true; fixture.plan = undefined; });

describe("a rejected approval's failure card", () => {
  it.each([["local", "you"], ["token", "the access token"], ["cron", "a schedule"], ["user:ana", "ana"], ["another-actor", "another-actor"]])(
    "names the gate, actor %s and exact decision reason, with Ask again and no gateway evidence", (actor, who) => {
      const html = card([decision(actor)]);
      expect(html).toContain("<strong>Discount was rejected</strong>");
      expect(html).toContain(`data-testid="failure-error">Rejected by ${who}: Discount is too high</p>`);
      expect(html).toContain(">Ask again</button>");
      expect(html).not.toContain("Retry this step");
      expect(html).not.toContain("old raw explanation");
      expect(html).not.toContain("gateway-evidence");
      expect(html).not.toContain("Requests recorded for this node");
    }
  );

  it("says only Rejected. when the decision is missing", () => {
    const html = card([]);
    expect(html).toContain("<strong>Discount was rejected</strong>");
    expect(html).toContain('data-testid="failure-error">Rejected.</p>');
    expect(html).not.toContain("old raw explanation");
    expect(html).not.toContain("Rejected by");
  });

  it.each(["another approval", "another node", "an approval rather than a rejection"])("never borrows who or why from %s", (other) => {
    const recorded = decision("token", "Unrelated reason", other === "another approval" ? "other-key" : "discount-approval");
    const unrelated: StudioInterrupt = other === "another node" ? { ...recorded, nodeId: "charge" }
      : other === "an approval rather than a rejection" ? { ...recorded, resolution: { ...recorded.resolution!, decision: "approve" } } : recorded;
    const html = card([unrelated]);
    expect(html).toContain('data-testid="failure-error">Rejected.</p>');
    expect(html).not.toContain("Unrelated reason");
    expect(html).not.toContain("the access token");
  });

  it.each([null, "", "   "])("keeps a known actor without inventing a reason (%s)", (reason) => {
    const html = card([decision("local", reason)]);
    expect(html).toContain('data-testid="failure-error">Rejected by you.</p>');
    expect(html).not.toContain("Rejected by you:");
  });

  it.each(["The request timed out", "Your code no longer loads"])("does not classify the decision reason as a crash: %s", (reason) => {
    const html = card([decision("local", reason)], view([{ ...gateStep, error: `Approval discount-approval was rejected: ${reason}` }]));
    expect(html).toContain(`data-testid="failure-error">Rejected by you: ${reason}</p>`);
    expect(html).not.toContain('data-testid="failure-cause"');
    expect(html).not.toContain('data-testid="failure-next"');
  });

  it.each([false, true])("keeps Ask again and the existing plan explanation when code drift is %s", (drift) => {
    fixture.plan = drift ? { ...plan, drift: { status: "warn", reason: "The gate changed", nodeIds: ["discount"], acknowledged: false } } : plan;
    const html = card();
    expect(html).toContain(">Ask again</button>");
    expect(html).toContain("Asks you again at Discount.");
    expect(html).toContain("Reuses Draft (no new calls for it).");
    expect(html).not.toContain("Retry with your new code");
    if (drift) expect(html).toContain("Your code changed since this turn");
  });

  it("does not infer rejection from error text without rejected-gate metadata", () => {
    const html = card([decision()], view([{ ...gateStep, metadata: undefined }]));
    expect(html).toContain("<strong>Discount failed</strong>");
    expect(html).toContain("Approval discount-approval was rejected: old raw explanation");
    expect(html).toContain(">Retry this step</button>");
    expect(html).toContain('data-testid="gateway-evidence"');
    expect(html).not.toContain("Ask again");
  });

  it("does not relabel a later failed node when another gate was rejected", () => {
    const html = card([decision()], view([gateStep, { nodeId: "charge", kind: "tool", status: "failed", superstep: 3, error: "Payment declined" }]));
    expect(html).toContain("<strong>Charge failed</strong>");
    expect(html).toContain('data-testid="failure-error">Payment declined</p>');
    expect(html).toContain(">Retry this step</button>");
    expect(html).toContain('data-testid="gateway-evidence"');
    expect(html).not.toContain("Ask again");
  });

  it("keeps ordinary failure markup byte-identical when gateway evidence is absent", () => {
    fixture.gateway = false;
    const props: FailureCardProps = { runId: "r", view: view(), agent: "Discount agent", title, canRetry: true, primary: false, onRetried: () => undefined,
      failed: { nodeId: "discount", nodeKind: "agent", error: "429 Too Many Requests: retry after 2s",
        attempts: 2, declared: 3, step: 2, input: undefined, durationMs: 100 } };
    expect(renderToStaticMarkup(<FailureCard {...props} />)).toBe(renderToStaticMarkup(<BaseFailureCard {...props} />));
  });
});
