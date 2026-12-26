// Answer all: when a run waits on two or more questions at one checkpoint, the DECISION panel opens a form with an editable
// answer for each and sends them as ONE request (POST /studio/v1/interrupts/resolve), or as one resume with a Command on a
// LangGraph entry. Real panel hooks on the Node lifecycle host; the interrupt list, the resolve and the resume are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioGraphDocument, type StudioInterrupt, type StudioResumeRequest } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { DecisionPanel } from "./DecisionPanel.js";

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
let pending: StudioInterrupt[], recorded: StudioInterrupt[], sent: Sent[], resumed: Array<{ runId: string; request: StudioResumeRequest; options: unknown }>;
let host: ActionHost | undefined;
let answer: (body: { resolutions: { interruptId: string }[] }) => Promise<unknown>;

const receiptFor = (interruptId: string) => ({ id: `rc-${interruptId}`, actor: "local", at: "2026-10-17T10:05:00.000Z", interruptId, runId: "run-a" });

beforeEach(() => {
  pending = []; recorded = []; sent = []; resumed = [];
  answer = (body) => Promise.resolve({ receipts: body.resolutions.map((item) => receiptFor(item.interruptId)) });
  const api = {
    send: (method: string, path: string, body: never, headers: unknown) => { sent.push({ method, path, body, headers }); return answer(body); },
    resume: (runId: string, request: StudioResumeRequest, options: unknown) => { resumed.push({ runId, request, options }); return Promise.resolve({}); }
  } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const wait = (id: string, extra: Partial<StudioInterrupt> = {}): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: id, label: `Question ${id}`, key: id,
  checkpointId: "cp", reason: "Which one?", input: { ask: id }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null, ...extra
});
const approval = (id: string): StudioInterrupt => wait(id, { kind: "approval", decisions: ["approve", "reject"], input: null });
const schema = { type: "object", required: ["reply"], properties: { reply: { type: "string", title: "Reply" } } };
const bridge: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("a", "node"), gnode("b", "node"), gnode("__end__", "output")],
    [gedge("__start__", "a"), gedge("a", "b"), gedge("b", "__end__")]),
  kind: "bridge"
};

function mount(readOnly = false, graph: StudioGraphDocument | undefined = undefined): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "graph", graph, runId: "run-a",
    run: { runId: "run-a", status: "waiting", nodes: {}, checkpoints: [], view: undefined } as never, stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly, onRun: () => undefined, runNote: undefined, close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));
const submit = () => {
  const form = controls(host!.tree, "answer-all-form")[0] as unknown as { props: { onSubmit: (event: { preventDefault(): void }) => void } };
  form.props.onSubmit({ preventDefault: () => undefined }); host!.render();
};
// The form loads the first time Answer all opens (DecisionPanel), so opening waits for its chunk.
const open = async () => { click(host!, "decision-answer-all"); await host!.settle(); };

describe("Answer all on the DECISION panel", () => {
  it("two waits at one checkpoint offer Answer all 2, and a single wait, approvals or a read-only panel offer none", () => {
    pending = [wait("w1"), wait("w2")];
    mount();
    expect(html()).toMatch(/data-testid="decision-answer-all"[^>]*>Answer all 2<\/button>/);
    host!.unmount();
    pending = [wait("w1")]; mount(); expect(html()).not.toContain("decision-answer-all"); host!.unmount();
    pending = [approval("a1"), approval("a2")]; mount(); expect(html()).not.toContain("decision-answer-all"); host!.unmount();
    pending = [wait("w1"), wait("w2")]; mount(true); expect(html()).not.toContain("decision-answer-all"); host!.unmount();
    pending = [wait("w1"), wait("w2", { checkpointId: "cp-other" })]; mount(); expect(html()).not.toContain("decision-answer-all");
  });

  it("lists each question with its own editable answer and sends ONE resolve with every edited payload, in order", async () => {
    pending = [wait("w1"), wait("w2"), wait("w3")];
    mount(); await open();
    const markup = html();
    expect(markup).toContain('data-testid="answer-all-form"');
    expect(markup.match(/data-testid="answer-all-row"/g)).toHaveLength(3);
    change(host!, "answer-all-raw:w1", '{"pick":"left"}');
    change(host!, "answer-all-raw:w2", '"right"');
    submit();
    expect(sent).toEqual([{
      method: "POST", path: "/studio/v1/interrupts/resolve", headers: { prefer: "respond-async" },
      body: { resolutions: [
        { interruptId: "w1", decision: "answer", answer: { pick: "left" } },
        { interruptId: "w2", decision: "answer", answer: "right" },
        { interruptId: "w3", decision: "answer", answer: {} }
      ] }
    }]);
    await host!.settle();
    expect(recorded.map((item) => [item.id, item.status, item.resolution?.decision, item.resolution?.answer, item.resolution?.receiptId]))
      .toEqual([["w1", "resolved", "answer", { pick: "left" }, "rc-w1"], ["w2", "resolved", "answer", "right", "rc-w2"], ["w3", "resolved", "answer", {}, "rc-w3"]]);
  });

  it("records each interrupt from the receipt that names it, whatever order the receipts come in", async () => {
    pending = [wait("w1"), wait("w2")];
    answer = (body) => Promise.resolve({ receipts: [...body.resolutions].reverse().map((item) => receiptFor(item.interruptId)) });
    mount(); await open(); submit();
    await host!.settle();
    expect(recorded.map((item) => [item.id, item.resolution?.receiptId])).toEqual([["w1", "rc-w1"], ["w2", "rc-w2"]]);
  });

  it("an answer that is not valid JSON blocks sending, says so on its row, and the other edits stay", async () => {
    pending = [wait("w1"), wait("w2")];
    mount(); await open();
    change(host!, "answer-all-raw:w1", "{oops");
    change(host!, "answer-all-raw:w2", '"keep me"');
    submit();
    expect(sent).toEqual([]);
    expect(html()).toContain("The answer is not valid JSON.");
    expect(html()).toContain("keep me");
  });

  it("an answer that breaks its schema blocks sending and names the field; a fixed answer sends", async () => {
    pending = [wait("w1", { answerSchema: schema as never }), wait("w2")];
    mount(); await open();
    expect(html()).toContain('data-testid="answer-all-mode:w1"');
    submit();
    expect(sent).toEqual([]);
    expect(html()).toContain("Fill in Reply.");
    click(host!, "answer-all-mode:w1");
    change(host!, "answer-all-raw:w1", '{"reply":1}');
    submit();
    expect(sent).toEqual([]);
    change(host!, "answer-all-raw:w1", '{"reply":"ok"}');
    submit();
    expect((sent[0]!.body as { resolutions: unknown[] }).resolutions[0]).toEqual({ interruptId: "w1", decision: "answer", answer: { reply: "ok" } });
  });

  it("a refusal says why in words, names the question, records nothing and keeps the edits", async () => {
    pending = [wait("w1"), wait("w2")];
    answer = () => Promise.reject(new StudioClientError(409, "invalid_interrupt_batch", "Question w2 is no longer open; nothing was decided", { interruptId: "w2" }));
    mount(); await open();
    change(host!, "answer-all-raw:w1", '"mine"');
    submit();
    await host!.settle();
    expect(html()).toMatch(/Question w2: omega dev did not take the decision: Question w2 is no longer open; nothing was decided/);
    expect(html()).toContain("mine");
    expect(recorded).toEqual([]);
    expect(html()).toContain('data-testid="answer-all-form"');
  });

  it("a schema refusal from the server is shown on the row it names", async () => {
    pending = [wait("w1"), wait("w2")];
    answer = () => Promise.reject(new StudioClientError(422, "invalid_answer", "The answer does not fit w2's schema: $.reply is missing", {
      interruptId: "w2", problems: [{ path: "$.reply", message: "is missing" }] }));
    mount(); await open(); submit();
    await host!.settle();
    expect(html()).toContain("$.reply is missing");
    expect(recorded).toEqual([]);
  });

  it("a decision another window won is said in words and nothing is recorded", async () => {
    pending = [wait("w1"), wait("w2")];
    answer = () => Promise.reject(new StudioClientError(409, "interrupt_already_resolved", "Already decided.",
      { interruptId: "w1", decision: "answer", reason: null, receiptId: "rc-x", actor: "local", resolvedAt: "2026-10-17T10:06:00.000Z" }));
    mount(); await open(); submit();
    await host!.settle();
    expect(html()).toMatch(/Question w1 was decided elsewhere\./);
    expect(recorded).toEqual([]);
  });

  it("on a LangGraph entry, a Command sends ONE resume whose command.resume maps each interrupt id to its answer", async () => {
    pending = [wait("w1", { key: "langgraph:id:q1" }), wait("w2", { key: "langgraph:id:q2" })];
    mount(false, bridge); await open();
    expect(html()).toContain('data-testid="command-editor"');
    click(host!, "command-goto-add");
    const goto = controls(host!.tree, "command-goto-node")[0]!; goto.props.onChange!({ target: { value: "b", checked: false } }); host!.render();
    change(host!, "answer-all-raw:w1", '"one"');
    change(host!, "answer-all-raw:w2", '{"two":2}');
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([{ runId: "run-a", options: { background: true },
      request: { checkpointId: "cp", command: { resume: { q1: "one", q2: { two: 2 } }, goto: ["b"] } } }]);
  });

  it("a Command beside questions without ids of their own is refused in words and sends nothing", async () => {
    pending = [wait("w1", { key: "langgraph:id:q1" }), wait("w2", { key: "plain" })];
    mount(false, bridge); await open();
    change(host!, "answer-all-raw:w1", "one");
    click(host!, "command-goto-add");
    const goto = controls(host!.tree, "command-goto-node")[0]!; goto.props.onChange!({ target: { value: "b", checked: false } }); host!.render();
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([]);
    expect(html()).toContain("every question has an id of its own");
  });
});
