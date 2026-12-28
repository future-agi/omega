// Approve all on the story page: a turn with two or more open approvals of one run offers one "Approve all N" beside
// the "Also waiting for you" lines, through POST /studio/v1/interrupts/resolve. Waits stay per item, a blocked entry file
// offers nothing, and a refused batch shows the server's words. Cards and the story's other parts are stubbed; the
// connection's transport is stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { clearAllDrafts, useKept } from "../interrupts/kept-drafts.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: (item: StudioInterrupt) => { recorded.push(item); } }) }));
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt }: { interrupt: StudioInterrupt }) => <section data-testid="decision" data-interrupt-id={interrupt.id} />
}));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

type Sent = { method: string; path: string; body: unknown; headers: unknown };
let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let recorded: StudioInterrupt[], sent: Sent[], decided: number;
let answer: (body: { resolutions: { interruptId: string }[] }) => Promise<unknown>;

const at = "2026-11-18T10:00:00.000Z";
const view: StudioRunView = { id: "run-a", workflowId: "review", traceId: "", status: "interrupted", createdAt: at, updatedAt: at, startedAt: at,
  endedAt: null, output: null, supersteps: 1, steps: [], checkpoints: [], threadId: "t", entryId: "review" };
const approval = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "review", workflowId: "review", kind: "approval", nodeId: id, label: `Step ${id}`, key: id,
  checkpointId: "cp", reason: "Check it.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
});
const wait = (id: string): StudioInterrupt => ({ ...approval(id), kind: "wait", reason: "Which amount?", decisions: ["answer"] });
const receiptFor = (interruptId: string) => ({ id: `rc-${interruptId}`, actor: "local", at, interruptId, runId: "run-a" });

let props: TurnViewProps;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
function render(decisions: StudioInterrupt[], blockedFile?: string): string {
  props = { ...props, record: { ...props.record, decisions }, activeDecision: decisions[0]!.id, blockedFile };
  host = new ActionHost(() => <TurnView {...props} />);
  return html();
}

beforeEach(() => {
  recorded = []; sent = []; decided = 0;
  answer = (body) => Promise.resolve({ receipts: body.resolutions.map((item) => receiptFor(item.interruptId)) });
  const api = { send: (method: string, path: string, body: never, headers: unknown) => { sent.push({ method, path, body, headers }); return answer(body); } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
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
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => { decided += 1; },
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; clearAllDrafts(); vi.unstubAllGlobals(); });

describe("Approve all on the story page", () => {
  it("a story turn with two open approvals of one run shows Approve all 2 and sends one POST /interrupts/resolve with both ids", async () => {
    expect(render([approval("a1"), approval("a2")])).toMatch(/data-testid="decision-approve-all"[^>]*>Approve all 2<\/button>/);
    click(host!, "decision-approve-all");
    expect(sent).toEqual([{
      method: "POST", path: "/studio/v1/interrupts/resolve", headers: { prefer: "respond-async" },
      body: { resolutions: [{ interruptId: "a1", decision: "approve" }, { interruptId: "a2", decision: "approve" }] }
    }]);
    await host!.settle();
    expect(recorded.map((item) => [item.id, item.status, item.resolution?.receiptId])).toEqual([["a1", "resolved", "rc-a1"], ["a2", "resolved", "rc-a2"]]);
    expect(decided).toBe(1);
  });

  it("asks first when one of them was changed and not sent, and sends nothing until it is answered", async () => {
    let type: (next: string) => void = () => undefined;
    const Refund = () => { const [, set] = useKept("a2", "edit-json", () => "300"); type = set; return null; };
    const refund = new ActionHost(() => createElement(Refund));
    type("100");
    refund.unmount();
    render([approval("a1"), approval("a2")]);
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(sent).toEqual([]);
    expect(html()).toContain("What you changed or typed for A2 is not sent. Approve all approves it as first asked, without that.");
    click(host!, "approve-all-keep");
    expect(html()).not.toContain("approve-all-unsent");
    click(host!, "decision-approve-all");
    click(host!, "approve-all-as-asked");
    await host!.settle();
    expect(sent.map((item) => item.body)).toEqual([{ resolutions: [{ interruptId: "a1", decision: "approve" }, { interruptId: "a2", decision: "approve" }] }]);
    expect(html()).not.toContain("approve-all-unsent");
  });

  it("one approval beside a wait shows no Approve all", () => {
    expect(render([approval("a1"), wait("w1")])).not.toContain("decision-approve-all");
  });

  it("a blocked entry file shows no Approve all", () => {
    expect(render([approval("a1"), approval("a2")], "agent.ts")).not.toContain("decision-approve-all");
  });

  it("a refused batch shows the server's words", async () => {
    answer = () => Promise.reject(new StudioClientError(409, "interrupt_checkpoint_mismatch", "These approvals wait at different checkpoints.", {}));
    render([approval("a1"), approval("a2")]);
    click(host!, "decision-approve-all");
    await host!.settle();
    expect(html()).toMatch(/role="alert"[^>]*data-testid="decision-all-error"[^>]*>omega dev did not take the decision: These approvals wait at different checkpoints\.</);
    expect(recorded).toEqual([]);
    expect(decided).toBe(0);
  });
});

describe("the other questions of a LangGraph run", () => {
  it("are named by what they ask, not by LangGraph's id of them", () => {
    const question = (id: string, input: unknown): StudioInterrupt => ({ ...wait(id), nodeId: "price", key: `langgraph:id:${id}`, label: `LangGraph · ${id}`, input: input as never });
    const page = render([question("5621d313", { question: "Is the price right?" }), question("9f00aa11", { question: "Which day?" }), question("77", { amount: 4 })]);
    expect(page).toContain("Price · “Which day?”");
    expect(page).not.toContain("9f00aa11<");
    expect(page).toContain("LangGraph · 77");
  });
});
