// Observed execution must remain readable below 900px: a PanelFrame becomes a full-screen dialog there.
// SSR does not run the media-query effect, so assert that its .panel/data-panel wrapper is never mounted.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionPanel } from "../interrupts/DecisionPanel.js";
import { ChatScreen } from "./ChatScreen.js";

const state = vi.hoisted(() => ({
  pending: [] as StudioInterrupt[],
  known: {} as Record<string, StudioInterrupt>,
  history: [] as StudioInterrupt[]
}));

vi.mock("../app/hooks.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => key.startsWith("chat-entry:")
    ? { state: "ready", value: { kind: "omega-agent", label: "Support", runnable: true } }
    : { state: "ready", value: { interrupts: state.history, pending: 0, lastEventId: null } }
}));
// SSR does not run history effects. Supply the settled read at the hook DecisionPanel now consumes;
// the real admission, retirement and focus journeys are in decision-site-strings.test.tsx.
vi.mock("../app/reread-admission.js", async (original) => {
  const actual = await original<typeof import("../app/reread-admission.js")>();
  return { ...actual, useRereadAdmission: () => {
    const read = { state: "ready" as const, rows: state.history };
    return { state: read, projection: actual.projectRead(read), token: {}, current: () => true, reread: () => undefined };
  } };
});
vi.mock("../connection/ConnectionProvider.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { api: {} } })
}));
vi.mock("../changes/ProjectProvider.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../changes/ProjectProvider.js")>(),
  useWaiting: () => ({ pending: state.pending, known: state.known, record: () => undefined })
}));

const interrupt: StudioInterrupt = {
  id: "i1", runId: "run_1", threadId: "t", entryId: "support", workflowId: "support", kind: "approval", nodeId: "reply",
  label: "Guarded calls", key: "c1", checkpointId: "cp", reason: "Approve or reject all of these exact calls once.",
  input: { calls: [{ name: "issue_refund", arguments: { orderId: "A-1001", amount: 89 } }] },
  answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const resolved: StudioInterrupt = {
  ...interrupt, status: "resolved", updatedAt: "2026-10-17T10:00:04.000Z",
  resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-10-17T10:00:04.000Z", receiptId: "rc" }
};

const observed = (runId: string | undefined) => renderToStaticMarkup(
  <ChatScreen entryId="support" route={{ kind: "entry", entryId: "support", runId, xray: 0, view: "graph" }}
    navigate={() => undefined} theme="light" onThreadChange={() => undefined} />
);

function expectUncovered(html: string): void {
  expect(html).toContain('data-testid="omega-agent-observed"');
  expect(html).toContain('data-testid="omega-agent-todos"');
  expect(html).toContain("Tool and child timeline");
  expect(html).not.toContain('class="panel"');
  expect(html).not.toContain('data-panel="side"');
  expect(html).not.toContain('role="dialog"');
  expect(html).not.toContain('aria-modal="true"');
  expect(html).not.toContain('data-testid="panel-close"');
}

beforeEach(() => {
  state.pending = [];
  state.known = {};
  state.history = [];
});

describe("Observed execution decisions", () => {
  it.each([undefined, "run_1"])("does not mount an empty decision panel for run %s", (runId) => {
    const html = observed(runId);
    expectUncovered(html);
    expect(html).not.toContain('data-testid="decision-panel"');
    expect(html).not.toContain("Nothing waits for you on this run.");
  });

  it("does not mount another run's pending decision", () => {
    state.pending = [interrupt];
    state.known = { [interrupt.id]: interrupt };
    const html = observed("run_other");
    expectUncovered(html);
    expect(html).not.toContain('data-testid="decision-panel"');
  });

  it("keeps pending approval actions inline instead of covering the observed page", () => {
    state.pending = [interrupt];
    state.known = { [interrupt.id]: interrupt };
    const html = observed("run_1");
    expectUncovered(html);
    expect(html).toMatch(/<section[^>]*data-testid="decision-panel"/);
    expect(html).toContain('data-interrupt-id="i1"');
    expect(html).toContain('data-testid="decision-approve"');
    expect(html).toContain('data-testid="decision-reject"');
  });

  it.each(["known", "history"] as const)("keeps a %s resolution receipt inline without offering approval again", (source) => {
    if (source === "known") {
      // The live pending list can still contain the old request just after a local resolution.
      state.pending = [interrupt];
      state.known = { [resolved.id]: resolved };
    } else {
      state.history = [resolved];
    }
    const html = observed("run_1");
    expectUncovered(html);
    expect(html).toContain('data-receipt-id="rc"');
    expect(html).toContain('data-testid="decided-receipt"');
    expect(html).not.toContain('data-testid="decision-approve"');
    expect(html).not.toContain('data-testid="decision-reject"');
  });

  it("preserves the ordinary decision side panel and its empty-state close button", () => {
    const html = renderToStaticMarkup(
      <DecisionPanel selection={{ kind: "decision" }} entryId="support" graph={undefined} runId="run_1"
        run={undefined} stepIndex={undefined} tab={undefined} selectTab={() => undefined} readOnly={false}
        onRun={() => undefined} runNote={undefined} close={() => undefined} />
    );
    expect(html).toContain('class="panel"');
    expect(html).toContain('data-panel="side"');
    expect(html).toContain('data-testid="panel-close"');
    expect(html).toContain("Nothing waits for you on this run.");
  });
});
