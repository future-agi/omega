// The DECISION panel for a LangGraph pause: an interrupt() shows the value it asked with (JSON, read only) above the
// answer field and Send answer; a compiled breakpoint offers Continue, which decides the pause with no answer. Real
// panel hooks on the Node lifecycle host; the interrupt list and the decision request are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt, StudioInterruptResolveRequest } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import type { RunModel } from "../run/run-model.js";
import type { RunPhase } from "../run/status.js";
import { DecisionPanel } from "./DecisionPanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known: {}, record: () => undefined }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null }),
  resolveInterrupt: (_api: StudioClient, id: string, request: StudioInterruptResolveRequest, options: unknown) => {
    sent.push({ id, request, options });
    return new Promise(() => undefined);
  }
}));

let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], sent: Array<{ id: string; request: StudioInterruptResolveRequest; options: unknown }>, host: ActionHost | undefined;

beforeEach(() => {
  pending = []; sent = [];
  connection = { api: {} as StudioClient, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const base: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const breakpoint: StudioInterrupt = {
  ...base, id: "run-a:breakpoint:cp", kind: "breakpoint", nodeId: "tools", input: null, decisions: ["continue"],
  reason: "The graph paused before tools.", breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] }
};

// null: the panel knows no run model (yet).
const runWith = (status: RunPhase | null): RunModel | undefined =>
  status === null ? undefined : { runId: "run-a", status, nodes: {}, checkpoints: [], view: undefined } as unknown as RunModel;

function mount(readOnly = false, status: RunPhase | null = "waiting"): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "graph", graph: undefined, runId: "run-a",
    run: runWith(status), stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly, onRun: () => undefined, runNote: undefined,
    close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("the DECISION panel for a LangGraph pause", () => {
  it("shows an interrupt's value read only above the answer field and Send answer", () => {
    pending = [base];
    mount();
    const markup = html();
    expect(markup).toContain('data-testid="decision-value"');
    expect(markup).toMatch(/<pre[^>]*data-testid="decision-value"[^>]*>\{\n  &quot;question&quot;: &quot;ok\?&quot;\n\}<\/pre>/);
    expect(markup.indexOf('data-testid="decision-value"')).toBeLessThan(markup.indexOf('data-testid="answer-raw"'));
    expect(markup).toContain("Send answer");
  });

  it("offers Continue from breakpoint on a waiting run's breakpoint, which decides it with no answer", () => {
    pending = [breakpoint];
    mount();
    expect(html()).toContain('data-testid="decision-continue"');
    expect(html()).toMatch(/data-testid="decision-continue"[^>]*>Continue from breakpoint<\/button>/);
    expect(html()).not.toContain("disabled");
    click(host!, "decision-continue");
    expect(sent).toEqual([{ id: breakpoint.id, request: { decision: "continue" }, options: { background: true } }]);
  });

  it("offers no Continue where the panel cannot act", () => {
    pending = [breakpoint];
    mount(true);
    expect(html()).not.toContain('data-testid="decision-continue"');
  });

  it("offers Continue from breakpoint where the run bar would offer Continue (an interrupted run)", () => {
    pending = [breakpoint];
    mount(false, "interrupted");
    expect(html()).toContain('data-testid="decision-continue"');
  });

  it.each(["running", "succeeded", "failed", "cancelled", null] as const)(
    "hides the breakpoint's Continue, never disables it, when the run bar would not offer Review or Continue (%s)", (status) => {
      pending = [breakpoint];
      mount(false, status);
      expect(html()).not.toContain('data-testid="decision-continue"');
      expect(html()).not.toContain("disabled");
    });
});
