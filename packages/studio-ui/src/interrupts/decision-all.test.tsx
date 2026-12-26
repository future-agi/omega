// Approve all: when a run waits on two or more approvals or tool calls, the DECISION panel offers one button that decides
// them together through POST /studio/v1/interrupts/resolve. Waits (which need an answer) and rejects (which need a
// reason) stay per item. Real panel hooks on the Node lifecycle host; the connection's transport is stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { DecisionPanel } from "./DecisionPanel.js";
import { clearAllDrafts, useKept } from "./kept-drafts.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known: {}, record: (item: StudioInterrupt) => { recorded.push(item); } }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null })
}));

type Sent = { method: string; path: string; body: unknown; headers: unknown };
let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], recorded: StudioInterrupt[], sent: Sent[], host: ActionHost | undefined;
let answer: (body: { resolutions: { interruptId: string }[] }) => Promise<unknown>;

const receiptFor = (interruptId: string) => ({ id: `rc-${interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z", interruptId, runId: "run-a" });

beforeEach(() => {
  pending = []; recorded = []; sent = [];
  answer = (body) => Promise.resolve({ receipts: body.resolutions.map((item) => receiptFor(item.interruptId)) });
  const api = { send: (method: string, path: string, body: never, headers: unknown) => { sent.push({ method, path, body, headers }); return answer(body); } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; clearAllDrafts(); });

const approval = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "support", workflowId: "support", kind: "approval", nodeId: id, label: `Step ${id}`, key: id,
  checkpointId: "cp", reason: "Check it.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});
const tool = (id: string): StudioInterrupt => ({
  ...approval(id), kind: "tool", reason: "destructive", input: { amount: 5 },
  tool: { toolName: "issue_refund", callId: id, inputSchema: null, tag: "destructive", risk: null }
});
const wait = (id: string): StudioInterrupt => ({
  ...approval(id), kind: "wait", reason: "Which amount?", decisions: ["answer"]
});

function mount(readOnly = false): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "support", graph: undefined, runId: "run-a",
    run: undefined, stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly, onRun: () => undefined, runNote: undefined,
    close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));

describe("Approve all on the DECISION panel", () => {
  it("two pending approvals offer Approve all 2 and send one POST /interrupts/resolve with both ids in order", async () => {
    pending = [approval("a1"), approval("a2")];
    mount();
    expect(html()).toMatch(/data-testid="decision-approve-all"[^>]*>Approve all 2<\/button>/);
    click(host!, "decision-approve-all");
    expect(sent).toEqual([{
      method: "POST", path: "/studio/v1/interrupts/resolve", headers: { prefer: "respond-async" },
      body: { resolutions: [{ interruptId: "a1", decision: "approve" }, { interruptId: "a2", decision: "approve" }] }
    }]);
    await host!.settle();
    expect(recorded.map((item) => [item.id, item.status, item.resolution?.decision, item.resolution?.receiptId]))
      .toEqual([["a1", "resolved", "approve", "rc-a1"], ["a2", "resolved", "approve", "rc-a2"]]);
  });

  it("asks first when one of them was changed and not sent, and sends nothing until it is answered", async () => {
    let type: (next: string) => void = () => undefined;
    const Refund = () => { const [, set] = useKept("a2", "edit-json", () => "300"); type = set; return null; };
    const refund = new ActionHost(() => createElement(Refund));
    type("100");
    refund.unmount();
    pending = [approval("a1"), approval("a2")];
    mount();
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(sent).toEqual([]);
    expect(html()).toContain("What you changed or typed for Step a2 is not sent.");
    click(host!, "approve-all-as-asked");
    await host!.settle();
    expect(sent).toHaveLength(1);
  });

  it("tool calls stay per item: two tool calls offer no Approve all, and approvals beside one batch only the approvals", () => {
    pending = [tool("t1"), tool("t2")];
    mount();
    expect(html()).not.toContain("decision-approve-all");
    host!.unmount(); host = undefined;
    pending = [approval("a1"), tool("t1"), approval("a2")];
    mount();
    expect(html()).toMatch(/>Approve all 2<\/button>/);
    click(host!, "decision-approve-all");
    expect((sent[0]!.body as { resolutions: { interruptId: string }[] }).resolutions.map((item) => item.interruptId)).toEqual(["a1", "a2"]);
  });

  it("Approve all shows for two approvals of one run whose page copies carry different checkpoint ids", () => {
    pending = [approval("a1"), { ...approval("a2"), checkpointId: "cp-later" }];
    mount();
    expect(html()).toMatch(/data-testid="decision-approve-all"[^>]*>Approve all 2<\/button>/);
    click(host!, "decision-approve-all");
    expect((sent[0]!.body as { resolutions: { interruptId: string }[] }).resolutions.map((item) => item.interruptId)).toEqual(["a1", "a2"]);
  });

  it("a batch the server refuses for mixed checkpoints shows the server's words and decides nothing", async () => {
    pending = [approval("a1"), { ...approval("a2"), checkpointId: "cp-later" }];
    answer = () => Promise.reject(new StudioClientError(409, "interrupt_checkpoint_mismatch", "These approvals wait at different checkpoints.", {}));
    mount();
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(html()).toMatch(/data-testid="decision-all-error"[^>]*>omega dev did not take the decision: These approvals wait at different checkpoints\.</);
    expect(recorded).toEqual([]);
    expect(html()).toContain("Approve all 2<");
  });

  it("records each interrupt from the receipt that names it, whatever order the receipts come in", async () => {
    pending = [approval("a1"), approval("a2")];
    answer = (body) => Promise.resolve({ receipts: [...body.resolutions].reverse().map((item) => receiptFor(item.interruptId)) });
    mount();
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(recorded.map((item) => [item.id, item.resolution?.receiptId])).toEqual([["a1", "rc-a1"], ["a2", "rc-a2"]]);
  });

  it("a single pending approval shows no Approve all", () => {
    pending = [approval("a1")];
    mount();
    expect(html()).not.toContain("decision-approve-all");
  });

  it("a wait in the batch is left out of Approve all", () => {
    pending = [wait("w1"), approval("a1"), approval("a2")];
    mount();
    expect(html()).toContain("Approve all 2<");
    click(host!, "decision-approve-all");
    expect((sent[0]!.body as { resolutions: { interruptId: string }[] }).resolutions.map((item) => item.interruptId)).toEqual(["a1", "a2"]);
  });

  it("one approval beside a wait shows no Approve all, and a read-only panel shows none", () => {
    pending = [wait("w1"), approval("a1")];
    mount();
    expect(html()).not.toContain("decision-approve-all");
    host!.unmount();
    pending = [approval("a1"), approval("a2")];
    mount(true);
    expect(html()).not.toContain("decision-approve-all");
  });

  it("a competing resolution says omega dev did not take the decision, in notTakenWords", async () => {
    pending = [approval("a1"), approval("a2")];
    answer = () => Promise.reject(new StudioClientError(409, "interrupt_already_resolved", "Already decided.",
      { decision: "reject", reason: "no", receiptId: "rc-w", actor: "ci-bot", resolvedAt: "2026-10-17T10:06:00.000Z" }));
    mount();
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(html()).toMatch(/data-testid="decision-all-error"[^>]*>omega dev did not take the decision: Already decided\.</);
    expect(html()).toContain("Approve all 2<");
  });
});
