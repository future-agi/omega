// After Send there is a visible pending state until the run answers; a decided step does not call itself a "run record".
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { DecisionCard } from "./DecisionCard.js";
import { WaitForm } from "./DecisionForms.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { api: {}, call: () => Promise.resolve() }, gate: { kind: "ready" }, epoch: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));

const wait = (over: Partial<StudioInterrupt> = {}): StudioInterrupt => ({
  id: "w1", runId: "run-a", threadId: "t", entryId: "e", workflowId: "e", kind: "wait", nodeId: "plan", label: "Plan", key: "plan-change",
  checkpointId: "cp", reason: "Which plan?", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null, ...over
} as StudioInterrupt);
const resolved = wait({ status: "resolved", resolution: { decision: "answer", reason: null, answer: { plan: "pro" }, actor: "local", resolvedAt: "2026-10-17T10:05:00.000Z", receiptId: "rc-1" } });
const card = (interrupt: StudioInterrupt, turnStatus?: "running" | "succeeded") => renderToStaticMarkup(createElement(DecisionCard, {
  interrupt, asker: "Plan", view: undefined, title: (node: string) => node, onDecided: () => undefined, onSelectNode: () => undefined, canOpenRecord: true,
  mayTakeFocus: () => false, ...(turnStatus === undefined ? {} : { turnStatus })
}));

describe("after Send", () => {
  it("the button says Sending… and a line says the answer is on its way while the request is out", () => {
    const html = renderToStaticMarkup(createElement(WaitForm, { interrupt: wait(), busy: true, problems: new Map(), decide: () => undefined }));
    expect(html).toContain("Sending…");
    expect(html).toContain('data-testid="decision-sending"');
    expect(renderToStaticMarkup(createElement(WaitForm, { interrupt: wait(), busy: false, problems: new Map(), decide: () => undefined }))).toContain("Send answer");
  });
  it("a decided step whose run is still going says the run is working on it, and finished it does not", () => {
    expect(card(resolved, "running")).toContain("The run is working on it");
    expect(card(resolved, "succeeded")).not.toContain("The run is working on it");
  });
  it("the link to the entry in the run's details is not called a run record", () => {
    const html = card(resolved, "succeeded");
    expect(html).toContain("run details");
    expect(html).not.toContain(">run record<");
  });
});
